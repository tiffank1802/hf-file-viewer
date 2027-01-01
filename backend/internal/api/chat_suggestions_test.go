package api

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"enise-docs/backend/internal/reader"
)

func suggestionPDFBody(revision string) map[string]any {
	return map[string]any{
		"message": "Que dit le passage sur la vitesse ?",
		"surface": chatSurfaceReader,
		"persist": true,
		"scope": chatScope{
			Type: "document", SourcePath: "GM/cours.pdf", SourceRevision: revision,
			PDFContext: &pdfChatContext{
				IndexedPages: 1, TotalPages: 1, Complete: true,
				Passages: []pdfChatPassage{
					{Page: 1, Text: "La vitesse intervient au carre.", Origin: "pdf-text"},
					{Page: 1, Text: "La masse reste constante dans cet exercice.", Origin: "pdf-text"},
				},
			},
		},
	}
}

func postSuggestions(t *testing.T, server *Server, body any) *httptest.ResponseRecorder {
	t.Helper()
	return pdfTestRequest(server, http.MethodPost, "/api/chat/suggestions", body, "")
}

func decodeSuggestions(t *testing.T, response *httptest.ResponseRecorder) (map[string]any, []map[string]any) {
	t.Helper()
	if response.Code != http.StatusOK {
		t.Fatalf("status %d: %s", response.Code, response.Body.String())
	}
	var payload map[string]any
	if err := json.Unmarshal(response.Body.Bytes(), &payload); err != nil {
		t.Fatalf("invalid JSON %q: %v", response.Body.String(), err)
	}
	raw, ok := payload["suggestions"].([]any)
	if !ok {
		t.Fatalf("suggestions missing: %#v", payload)
	}
	items := make([]map[string]any, 0, len(raw))
	for _, value := range raw {
		item, ok := value.(map[string]any)
		if !ok {
			t.Fatalf("suggestion is not an object: %#v", value)
		}
		items = append(items, item)
	}
	return payload, items
}

func testSuggestionLLM(t *testing.T, server *Server, prompt *strings.Builder, answer func(ids []string) string) {
	t.Helper()
	llm := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var payload struct {
			Messages []nvidiaMessage `json:"messages"`
		}
		if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
			t.Error(err)
			return
		}
		if len(payload.Messages) == 2 {
			prompt.WriteString(payload.Messages[1].Content)
		}
		ids := []string{}
		for _, id := range suggestionIDsForTest(prompt.String()) {
			ids = append(ids, id)
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = fmt.Fprintf(w, `{"choices":[{"message":{"content":%s}}]}`, mustJSONString(answer(ids)))
	}))
	t.Cleanup(llm.Close)
	server.cfg.NvidiaAPIKey = "test-key"
	server.cfg.NvidiaAPIBase = llm.URL + "/v1"
	server.cfg.NvidiaModel = "meta/llama-3.1-8b-instruct"
}

// The prompt is the only place where passage ids are given to the model.
func suggestionIDsForTest(prompt string) []string {
	ids := []string{}
	for _, line := range strings.Split(prompt, "\n") {
		if !strings.HasPrefix(line, "- passageId=") {
			continue
		}
		field := strings.TrimPrefix(line, "- passageId=")
		if i := strings.IndexByte(field, ' '); i > 0 {
			ids = append(ids, field[:i])
		}
	}
	return ids
}

func TestSuggestionContractKeepsGeometryServerSide(t *testing.T) {
	server, _ := newPDFReaderTestServer(t)
	revision := strongETagRevision(`"revision-a"`)
	body := suggestionPDFBody(revision)
	var prompt strings.Builder
	testSuggestionLLM(t, server, &prompt, func(ids []string) string {
		if len(ids) < 2 {
			return `{"selections":[]}`
		}
		return fmt.Sprintf(`{"selections":[{"passageId":%q,"score":0.9,"reason":"Passage utile sur la vitesse."},`+
			`{"passageId":%q,"score":0.2,"reason":"Rappel de la masse."}]}`, ids[0], ids[1])
	})

	payload, items := decodeSuggestions(t, postSuggestions(t, server, body))
	if engine, _ := payload["engine"].(string); engine != "nvidia" {
		t.Fatalf("engine = %q, want nvidia", engine)
	}
	if payload["sourceRevision"] != revision {
		t.Fatalf("sourceRevision = %#v, want %q", payload["sourceRevision"], revision)
	}
	if len(items) != 2 {
		t.Fatalf("got %d suggestions, want 2: %#v", len(items), items)
	}
	first, second := items[0], items[1]
	if first["score"] != float64(0.9) || second["score"] != float64(0.2) {
		t.Fatalf("suggestions are not sorted by score: %#v", items)
	}
	for _, item := range items {
		id, _ := item["passageId"].(string)
		if !strings.HasPrefix(id, "p-") || strings.Contains(id, "[S") {
			t.Fatalf("invalid passageId %q", id)
		}
		if len([]rune(item["text"].(string))) > suggestionMaxTextRunes {
			t.Fatalf("text too long: %#v", item["text"])
		}
		if item["sourceRevision"] != revision {
			t.Fatalf("suggestion revision = %#v", item["sourceRevision"])
		}
		anchor, ok := item["anchor"].(map[string]any)
		if !ok || anchor["kind"] != "page" || anchor["page"] != float64(1) || anchor["sourceRevision"] != revision {
			t.Fatalf("invalid resolved anchor: %#v", item["anchor"])
		}
		for _, forbidden := range []string{"segments", "quads", "geometry", "pageView", "bbox"} {
			if _, present := anchor[forbidden]; present {
				t.Fatalf("raw geometry %s leaked in anchor: %#v", forbidden, anchor)
			}
		}
	}
	if len([]rune(second["reason"].(string))) > suggestionMaxReasonRunes {
		t.Fatalf("reason too long: %#v", second["reason"])
	}

	modelPrompt := prompt.String()
	for _, secret := range []string{`"segments"`, `"quads"`, `"pageView"`, `"bbox"`, `"geometry"`, "pageView:"} {
		if strings.Contains(modelPrompt, secret) {
			t.Fatalf("model prompt leaked geometry or private context (%s): %s", secret, modelPrompt)
		}
	}
	if !strings.Contains(modelPrompt, "passageId=") || !strings.Contains(modelPrompt, "page=1") {
		t.Fatalf("model prompt omits the allowlisted fields: %s", modelPrompt)
	}
}

func TestSuggestionValidationRejectsUntrustedSelections(t *testing.T) {
	revision := strongETagRevision(`"revision-a"`)
	candidates := map[string]suggestionCandidate{
		"p-known": {PassageID: "p-known", Text: "Un passage.", Anchor: suggestionAnchor{Kind: "page", Page: 1, SourceRevision: revision}},
	}
	tests := []struct {
		name      string
		selection suggestionSelection
	}{
		{"unknown marker", suggestionSelection{PassageID: "[S9]", Score: 0.8, Reason: "Pas calculé."}},
		{"score above one", suggestionSelection{PassageID: "p-known", Score: 1.2, Reason: "Confiance."}},
		{"negative score", suggestionSelection{PassageID: "p-known", Score: -0.1, Reason: "Confiance."}},
		{"empty reason", suggestionSelection{PassageID: "p-known", Score: 0.5, Reason: " "}},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if _, _, _, err := validateSuggestionSelection(tt.selection, candidates); err == nil {
				t.Fatalf("invalid selection was accepted: %#v", tt.selection)
			}
		})
	}
	valid := suggestionSelection{PassageID: "p-known", Score: 0.5, Reason: "Confiance."}
	if _, score, reason, err := validateSuggestionSelection(valid, candidates); err != nil || score != 0.5 || reason != valid.Reason {
		t.Fatalf("valid selection rejected: score=%v reason=%q err=%v", score, reason, err)
	}
}

func TestSuggestionModelGeometryFallsBackToLocalRanking(t *testing.T) {
	server, _ := newPDFReaderTestServer(t)
	revision := strongETagRevision(`"revision-a"`)
	body := suggestionPDFBody(revision)
	body["message"] = "vitesse"
	testSuggestionLLM(t, server, &strings.Builder{}, func(ids []string) string {
		return fmt.Sprintf(`{"selections":[{"passageId":%q,"score":0.99,"reason":"Trop beau pour etre vrai.","quads":[[1,2,3,4,5,6,7,8]]}]}`, ids[0])
	})

	payload, items := decodeSuggestions(t, postSuggestions(t, server, body))
	if engine, _ := payload["engine"].(string); engine != "local" {
		t.Fatalf("geometry-bearing model output was trusted: engine=%q, items=%#v", engine, items)
	}
	if len(items) != 1 || items[0]["text"] != "La vitesse intervient au carre." {
		t.Fatalf("local fallback lost the evidence-backed passage: %#v", items)
	}
	if rejected, _ := payload["rejected"].(float64); rejected != 0 {
		t.Fatalf("unexpected rejected count: %#v", payload["rejected"])
	}
}

func TestSuggestionAnchorRejectsStaleOrOutOfPageGeometry(t *testing.T) {
	revision := strongETagRevision(`"revision-a"`)
	valid := testPDFAnchor(revision)
	study := &documentStudy{SourceRevision: revision, KnowledgeSource: "pdf-reader", Status: "pdf-ready"}
	evidence := reader.Evidence{SourceRevision: revision, Page: 1, Text: "La vitesse intervient au carre.", Segments: valid.Segments}
	if _, ok := resolveSuggestionAnchor(evidence, study); !ok {
		t.Fatal("valid server-known quads were rejected")
	}

	stale := evidence
	stale.SourceRevision = strongETagRevision(`"revision-b"`)
	if _, ok := resolveSuggestionAnchor(stale, study); ok {
		t.Fatal("a quad from another PDF revision was accepted")
	}
	forged := evidence
	forged.Segments = []reader.PDFSegment{{Page: 1, PageView: []float64{0, 0, 100, 100}, Quads: [][]float64{{900, 900, 920, 900, 920, 920, 900, 920}}}}
	if _, ok := resolveSuggestionAnchor(forged, study); ok {
		t.Fatal("a quad outside the page view was accepted")
	}
}

func TestSuggestionEndpointValidation(t *testing.T) {
	server, _ := newPDFReaderTestServer(t)
	revision := strongETagRevision(`"revision-a"`)
	tests := []struct {
		name   string
		method string
		body   any
		status int
	}{
		{"GET rejected", http.MethodGet, nil, http.StatusMethodNotAllowed},
		{"unknown surface", http.MethodPost, map[string]any{"message": "vitesse", "surface": "library", "scope": chatScope{Type: "document", SourcePath: "GM/cours.pdf"}}, http.StatusBadRequest},
		{"missing scope", http.MethodPost, map[string]any{"message": "vitesse"}, http.StatusBadRequest},
		{"empty question", http.MethodPost, map[string]any{"message": " ", "scope": chatScope{Type: "document", SourcePath: "GM/cours.pdf"}}, http.StatusBadRequest},
		{"unauthorized source", http.MethodPost, map[string]any{"message": "vitesse", "scope": chatScope{Type: "document", SourcePath: "GM/secret.pdf", SourceRevision: revision}}, http.StatusNotFound},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			response := pdfTestRequest(server, tt.method, "/api/chat/suggestions", tt.body, "")
			if response.Code != tt.status {
				t.Fatalf("status %d, want %d: %s", response.Code, tt.status, response.Body.String())
			}
		})
	}
}

func TestSuggestionCandidatesDropStaleAndUnnavigableEvidence(t *testing.T) {
	revision := strongETagRevision(`"revision-a"`)
	study := &documentStudy{
		SourceRevision: revision, KnowledgeSource: "pdf-reader", Status: "pdf-ready",
		Retrieval: reader.Retrieval{Evidence: []reader.Evidence{
			{SourceRevision: revision, Page: 1, Text: "Passage courant."},
			{SourceRevision: strongETagRevision(`"revision-b"`), Page: 2, Text: "Passage périmé."},
			{SourceRevision: revision, Page: 0, Text: "Sans page navigable."},
		}},
	}
	candidates := buildSuggestionCandidates(study, chatScope{})
	if len(candidates) != 1 || candidates[0].Text != "Passage courant." || candidates[0].Anchor.Page != 1 {
		t.Fatalf("stale or unnavigable evidence leaked into candidates: %#v", candidates)
	}
}

func TestSuggestionTextFitsClientLimit(t *testing.T) {
	long := strings.Repeat("mot ", 100)
	text := suggestionText(long)
	if runes := len([]rune(text)); runes > suggestionMaxTextRunes {
		t.Fatalf("truncated text has %d runes, limit is %d", runes, suggestionMaxTextRunes)
	}
	if !strings.HasSuffix(text, "…") {
		t.Fatalf("long passage was not marked as truncated: %q", text)
	}
	if short := suggestionText("  Passage   court. "); short != "Passage court." {
		t.Fatalf("short passage was altered: %q", short)
	}
}

func TestSuggestionPromptNeverCarriesGeometry(t *testing.T) {
	revision := strongETagRevision(`"revision-a"`)
	selection := testPDFAnchor(revision)
	candidates := []suggestionCandidate{{
		PassageID: "p-0123456789ab",
		Text:      "Passage court.",
		Anchor: suggestionAnchor{
			Kind: "selection", SchemaVersion: pdfAnchorSchema, SourceRevision: revision,
			Page: 1, Segments: selection.Segments,
		},
	}}
	prompt := suggestionPrompt("Question simple", candidates)
	for _, forbidden := range []string{"segments", "quads", "pageView", "geometry", "bbox", "points"} {
		if strings.Contains(strings.ToLower(prompt), forbidden) {
			t.Fatalf("model prompt leaked geometry (%s): %s", forbidden, prompt)
		}
	}
	if !strings.Contains(prompt, "passageId=p-0123456789ab") || !strings.Contains(prompt, "page=1") {
		t.Fatalf("model prompt omits allowlisted fields: %s", prompt)
	}
	for _, forbidden := range []string{"segments", "quads", "pageView", "bbox"} {
		if strings.Contains(strings.ToLower(suggestionSystemPrompt), forbidden) {
			t.Fatalf("system prompt mentions raw geometry (%s)", forbidden)
		}
	}
}

func TestSuggestionCandidatesHonorPageScope(t *testing.T) {
	revision := strongETagRevision(`"revision-a"`)
	study := &documentStudy{
		SourceRevision: revision, KnowledgeSource: "pdf-reader", Status: "pdf-ready",
		Retrieval: reader.Retrieval{Evidence: []reader.Evidence{
			{Page: 1, Text: "Premiere page.", SourceRevision: revision},
			{Page: 2, Text: "Deuxieme page.", SourceRevision: revision},
		}},
	}
	candidates := buildSuggestionCandidates(study, chatScope{Page: 2})
	if len(candidates) != 1 || candidates[0].Anchor.Page != 2 {
		t.Fatalf("page scope leaked other pages: %#v", candidates)
	}
	if !strings.HasPrefix(candidates[0].PassageID, "p-") {
		t.Fatalf("invalid passage id: %q", candidates[0].PassageID)
	}
}
