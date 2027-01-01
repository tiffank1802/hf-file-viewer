package api

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"math"
	"net/http"
	"sort"
	"strings"
	"time"

	"enise-docs/backend/internal/catalog"
	"enise-docs/backend/internal/chat"
	"enise-docs/backend/internal/reader"
)

const (
	suggestionMaxTextRunes   = 180
	suggestionMaxReasonRunes = 160
	suggestionMaxItems       = 8
	suggestionModelWait      = 30 * time.Second
	suggestionModelTokens    = 700
)

// The model only ever sees passageId, page and text. It answers with a
// passageId, a score and a reason: every other field of a suggestion, most
// importantly the anchor, is rebuilt from server-side evidence before it
// leaves the API.
type suggestionRequest struct {
	Message string     `json:"message"`
	Surface string     `json:"surface,omitempty"`
	Scope   *chatScope `json:"scope,omitempty"`
}

func (body suggestionRequest) validate() error {
	switch body.Surface {
	case "", chatSurfaceReader:
	default:
		return &codedHTTPError{
			status:  http.StatusBadRequest,
			code:    "invalid_chat_surface",
			message: `The surface field must be "reader".`,
		}
	}
	if body.Scope == nil || strings.ToLower(strings.TrimSpace(body.Scope.Type)) != "document" {
		return catalog.Error(http.StatusBadRequest, "Le périmètre de suggestion doit être un document.")
	}
	message := strings.TrimSpace(body.Message)
	if message == "" || len([]rune(message)) > 2000 {
		return catalog.Error(http.StatusBadRequest, "La question est invalide ou trop longue (2000 caractères maximum).")
	}
	return nil
}

type suggestionAnchor struct {
	Kind           string              `json:"kind"` // "selection" (validated quads) or "page" (navigation only)
	SchemaVersion  string              `json:"schemaVersion,omitempty"`
	SourceRevision string              `json:"sourceRevision"`
	ArtifactID     string              `json:"artifactId,omitempty"`
	Page           int                 `json:"page"`
	BlockID        string              `json:"blockId,omitempty"`
	Segments       []reader.PDFSegment `json:"segments,omitempty"`
	Quote          string              `json:"quote,omitempty"`
}

type suggestedPassage struct {
	PassageID      string           `json:"passageId"`
	Page           int              `json:"page"`
	Text           string           `json:"text"`
	Score          float64          `json:"score"`
	Reason         string           `json:"reason"`
	SourceRevision string           `json:"sourceRevision"`
	ArtifactID     string           `json:"artifactId,omitempty"`
	Anchor         suggestionAnchor `json:"anchor"`
}

type suggestionCandidate struct {
	PassageID string
	Text      string
	Anchor    suggestionAnchor
}

// suggestionSelection is deliberately the only model-controlled shape. It has
// no geometry, no page and no text field: unknown JSON keys are ignored.
type suggestionSelection struct {
	PassageID string  `json:"passageId"`
	Score     float64 `json:"score"`
	Reason    string  `json:"reason"`
}

func (s *Server) handleChatSuggestions(w http.ResponseWriter, r *http.Request) error {
	if !s.chatHits.allow(s.chatClientKey(r)) {
		return catalog.Error(http.StatusTooManyRequests, "Trop de questions d’un coup. Réessaie dans une minute.")
	}
	r.Body = http.MaxBytesReader(w, r.Body, chatBodyLimit)
	var body suggestionRequest
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		return catalog.Error(http.StatusBadRequest, "La demande de suggestion n’a pas pu être lue.")
	}
	if err := body.validate(); err != nil {
		return err
	}
	message := strings.TrimSpace(body.Message)
	scope := *body.Scope
	sourcePath, err := catalog.NormalizeFilePath(scope.SourcePath)
	if err != nil {
		return err
	}
	scope.SourcePath = sourcePath
	if scope.isPDFScope() {
		// Never authorize a client-supplied catalog hint as a PDF source.
		query := r.Clone(r.Context())
		params := query.URL.Query()
		params.Set("path", sourcePath)
		query.URL.RawQuery = params.Encode()
		if _, err := s.readerSourcePath(query); err != nil {
			return err
		}
	}

	ctx, cancel := context.WithTimeout(r.Context(), chatExcerptWait)
	defer cancel()
	study, err := s.prepareDocumentStudy(ctx, scope, message, "")
	if err != nil {
		return err
	}
	candidates := buildSuggestionCandidates(study, scope)
	if len(candidates) == 0 {
		writeSuggestionResponse(w, r, study, []suggestedPassage{}, "local", 0)
		return nil
	}

	selections, engine := s.rankSuggestions(ctx, message, candidates)
	byID := make(map[string]suggestionCandidate, len(candidates))
	for _, candidate := range candidates {
		byID[candidate.PassageID] = candidate
	}
	suggestions := make([]suggestedPassage, 0, len(selections))
	rejected := 0
	for _, selection := range selections {
		candidate, score, reason, err := validateSuggestionSelection(selection, byID)
		if err != nil {
			rejected++
			continue
		}
		suggestions = append(suggestions, suggestedPassage{
			PassageID:      candidate.PassageID,
			Page:           candidate.Anchor.Page,
			Text:           candidate.Text,
			Score:          score,
			Reason:         reason,
			SourceRevision: candidate.Anchor.SourceRevision,
			ArtifactID:     candidate.Anchor.ArtifactID,
			Anchor:         candidate.Anchor,
		})
	}
	sort.SliceStable(suggestions, func(i, j int) bool {
		if suggestions[i].Score != suggestions[j].Score {
			return suggestions[i].Score > suggestions[j].Score
		}
		return suggestions[i].PassageID < suggestions[j].PassageID
	})
	if len(suggestions) > suggestionMaxItems {
		suggestions = suggestions[:suggestionMaxItems]
	}
	writeSuggestionResponse(w, r, study, suggestions, engine, rejected)
	return nil
}

func writeSuggestionResponse(w http.ResponseWriter, r *http.Request, study *documentStudy, suggestions []suggestedPassage, engine string, rejected int) {
	writeJSON(w, r, http.StatusOK, map[string]any{
		"ok":             true,
		"surface":        chatSurfaceReader,
		"suggestions":    suggestions,
		"sourceRevision": study.SourceRevision,
		"artifactId":     study.ArtifactID,
		"engine":         engine,
		"rejected":       rejected,
	}, "no-store", nil)
}

// buildSuggestionCandidates is the allowlist of passages the model may choose
// from. Nothing here is derived from model output: text and anchors both come
// from the study prepared for this exact question and revision.
func buildSuggestionCandidates(study *documentStudy, scope chatScope) []suggestionCandidate {
	if study == nil || !study.ready() {
		return nil
	}
	out := make([]suggestionCandidate, 0, len(study.Retrieval.Evidence))
	seen := map[string]struct{}{}
	for _, evidence := range study.Retrieval.Evidence {
		if evidence.SourceRevision != "" && evidence.SourceRevision != study.SourceRevision {
			continue
		}
		if scope.Page > 0 && evidence.Page != 0 && evidence.Page != scope.Page {
			continue
		}
		anchor, ok := resolveSuggestionAnchor(evidence, study)
		if !ok {
			continue
		}
		text := suggestionText(evidence.Text)
		if text == "" {
			continue
		}
		id := suggestionID(study.SourceRevision, study.ArtifactID, anchor, text)
		if _, duplicate := seen[id]; duplicate {
			continue
		}
		seen[id] = struct{}{}
		out = append(out, suggestionCandidate{PassageID: id, Text: text, Anchor: anchor})
	}
	return out
}

// resolveSuggestionAnchor maps already computed evidence to a navigable
// target. PDF quads are copied from a validated reader anchor; the server
// never projects a bbox into invented PDF geometry.
func resolveSuggestionAnchor(evidence reader.Evidence, study *documentStudy) (suggestionAnchor, bool) {
	// Evidence from another revision must not be relabelled as current just
	// because its geometry has a valid shape. A stale target is dropped.
	if evidence.SourceRevision != "" && evidence.SourceRevision != study.SourceRevision {
		return suggestionAnchor{}, false
	}
	anchor := suggestionAnchor{
		SourceRevision: study.SourceRevision,
		ArtifactID:     study.ArtifactID,
		Page:           evidence.Page,
		BlockID:        firstEvidenceBlock(evidence),
		Quote:          suggestionText(evidence.Text),
	}
	if len(evidence.Segments) > 0 {
		if !validSuggestionSegments(evidence.Segments, evidence.Page, evidence.SourceRevision) {
			return suggestionAnchor{}, false
		}
		anchor.Kind = "selection"
		anchor.SchemaVersion = pdfAnchorSchema
		anchor.Segments = clonePDFSegments(evidence.Segments)
		return anchor, true
	}
	// A passage without a navigable page cannot become a reader target.
	if anchor.Page < 1 {
		return suggestionAnchor{}, false
	}
	anchor.Kind = "page"
	return anchor, true
}

func firstEvidenceBlock(evidence reader.Evidence) string {
	for _, id := range evidence.BlockIDs {
		if trimmed := strings.TrimSpace(id); trimmed != "" {
			return trimmed
		}
	}
	return ""
}

// validSuggestionSegments applies the same numeric bounds as the PDF anchor
// boundary check, without depending on a selection quote being present.
func validSuggestionSegments(segments []reader.PDFSegment, page int, revision string) bool {
	if revision == "" || !validPDFRevision(revision) || page < 1 || page > 100000 || len(segments) == 0 || len(segments) > 8 {
		return false
	}
	zones := 0
	previousPage := 0
	for _, segment := range segments {
		if segment.Page < 1 || segment.Page > 100000 || segment.Page <= previousPage || len(segment.PageView) != 4 || len(segment.Quads) == 0 {
			return false
		}
		previousPage = segment.Page
		x0, y0, x1, y1 := segment.PageView[0], segment.PageView[1], segment.PageView[2], segment.PageView[3]
		for _, value := range segment.PageView {
			if math.IsNaN(value) || math.IsInf(value, 0) || math.Abs(value) > 1_000_000 {
				return false
			}
		}
		if x1 <= x0 || y1 <= y0 {
			return false
		}
		zones += len(segment.Quads)
		for _, quad := range segment.Quads {
			if len(quad) != 8 {
				return false
			}
			minX, minY, maxX, maxY := math.Inf(1), math.Inf(1), math.Inf(-1), math.Inf(-1)
			for i := 0; i < 8; i += 2 {
				x, y := quad[i], quad[i+1]
				if math.IsNaN(x) || math.IsNaN(y) || math.IsInf(x, 0) || math.IsInf(y, 0) ||
					x < x0-0.1 || x > x1+0.1 || y < y0-0.1 || y > y1+0.1 {
					return false
				}
				minX, minY = math.Min(minX, x), math.Min(minY, y)
				maxX, maxY = math.Max(maxX, x), math.Max(maxY, y)
			}
			if maxX-minX < 0.01 || maxY-minY < 0.01 {
				return false
			}
		}
	}
	return zones > 0 && zones <= 32
}

func clonePDFSegments(segments []reader.PDFSegment) []reader.PDFSegment {
	out := make([]reader.PDFSegment, 0, len(segments))
	for _, segment := range segments {
		copy := reader.PDFSegment{Page: segment.Page, PageView: append([]float64(nil), segment.PageView...)}
		for _, quad := range segment.Quads {
			copy.Quads = append(copy.Quads, append([]float64(nil), quad...))
		}
		out = append(out, copy)
	}
	return out
}

func suggestionText(value string) string {
	value = strings.Join(strings.Fields(value), " ")
	// readerExcerpt adds an ellipsis; keep the final rune count within the
	// client contract so a truncated passage is not silently discarded.
	return readerExcerpt(value, suggestionMaxTextRunes-1)
}

func suggestionID(revision, artifactID string, anchor suggestionAnchor, text string) string {
	sum := sha256.Sum256([]byte(revision + "\x00" + artifactID + "\x00" + anchor.Kind + "\x00" +
		fmt.Sprint(anchor.Page) + "\x00" + anchor.BlockID + "\x00" + text))
	return "p-" + hex.EncodeToString(sum[:])[:12]
}

// validateSuggestionSelection rejects an unknown passage, an out-of-range
// score or an unusable reason. It never reads geometry from the model output.
func validateSuggestionSelection(selection suggestionSelection, candidates map[string]suggestionCandidate) (suggestionCandidate, float64, string, error) {
	candidate, ok := candidates[selection.PassageID]
	if !ok {
		return suggestionCandidate{}, 0, "", catalog.Error(http.StatusBadRequest, "Passage proposé inconnu.")
	}
	if math.IsNaN(selection.Score) || math.IsInf(selection.Score, 0) || selection.Score < 0 || selection.Score > 1 {
		return suggestionCandidate{}, 0, "", catalog.Error(http.StatusBadRequest, "Score de suggestion hors plage.")
	}
	reason := strings.Join(strings.Fields(selection.Reason), " ")
	runes := []rune(reason)
	if len(runes) < 2 {
		return suggestionCandidate{}, 0, "", catalog.Error(http.StatusBadRequest, "Raison de suggestion vide.")
	}
	if len(runes) > suggestionMaxReasonRunes {
		reason = string(runes[:suggestionMaxReasonRunes])
	}
	return candidate, selection.Score, reason, nil
}

var suggestionGeometryKeys = []string{`"segments"`, `"quads"`, `"pageview"`, `"geometry"`, `"bbox"`, `"points"`}

// containsSuggestionGeometry treats a model response that tries to emit raw
// geometry as unusable. The fallback ranker still proposes evidence-backed
// passages, so refusing the whole output costs no availability.
func containsSuggestionGeometry(raw string) bool {
	lower := strings.ToLower(raw)
	for _, key := range suggestionGeometryKeys {
		if strings.Contains(lower, key) {
			return true
		}
	}
	return false
}

func (s *Server) rankSuggestions(ctx context.Context, question string, candidates []suggestionCandidate) ([]suggestionSelection, string) {
	providers := s.chatCandidates("", "")
	if len(providers) > 0 {
		modelCtx, cancel := context.WithTimeout(ctx, suggestionModelWait)
		defer cancel()
		for _, provider := range providers {
			var output strings.Builder
			err := s.streamChatCompletion(modelCtx, provider, []nvidiaMessage{
				{Role: "system", Content: suggestionSystemPrompt},
				{Role: "user", Content: suggestionPrompt(question, candidates)},
			}, completionOptions{maxTokens: suggestionModelTokens}, func(delta string) error {
				output.WriteString(delta)
				return nil
			}, nil, nil)
			if err != nil {
				continue
			}
			raw := output.String()
			if containsSuggestionGeometry(raw) {
				// Some models echo the schema words in prose; a geometry key is
				// never a valid field of the selection contract.
				continue
			}
			selections, err := parseSuggestionOutput(raw)
			if err != nil || len(selections) == 0 {
				continue
			}
			return selections, provider.id
		}
	}
	return localSuggestionSelections(question, candidates), "local"
}

func parseSuggestionOutput(raw string) ([]suggestionSelection, error) {
	start := strings.IndexByte(raw, '{')
	end := strings.LastIndexByte(raw, '}')
	if start < 0 || end <= start {
		return nil, catalog.Error(http.StatusBadRequest, "Réponse de suggestion illisible.")
	}
	var output struct {
		Selections []suggestionSelection `json:"selections"`
	}
	if err := json.Unmarshal([]byte(raw[start:end+1]), &output); err != nil {
		return nil, err
	}
	return output.Selections, nil
}

const suggestionSystemPrompt = `Tu proposes au lecteur des passages déjà extraits d'un document. Réponds uniquement avec un objet JSON au format {"selections":[{"passageId":"p-...","score":0.8,"reason":"Pourquoi lire ce passage"}]}.
Choisis seulement parmi les passageId fournis, au maximum 8. score est un nombre entre 0 et 1. reason est une phrase courte (160 caractères maximum) qui n'a pas besoin de recopier le passage.
Ne renvoie ni coordonnées, ni géométrie, ni texte de passage, ni identifiant inventé.`

func suggestionPrompt(question string, candidates []suggestionCandidate) string {
	var b strings.Builder
	b.WriteString("PASSAGES DISPONIBLES\n")
	for _, candidate := range candidates {
		fmt.Fprintf(&b, "- passageId=%s page=%d texte=%s\n", candidate.PassageID, candidate.Anchor.Page, candidate.Text)
	}
	b.WriteString("\nQUESTION\n")
	b.WriteString(question)
	return b.String()
}

// localSuggestionSelections keeps the feature useful with no provider
// configured. Scores come from the same question tokens as document ranking.
func localSuggestionSelections(question string, candidates []suggestionCandidate) []suggestionSelection {
	tokens := chat.Tokens(question)
	if len(tokens) == 0 {
		return nil
	}
	out := make([]suggestionSelection, 0, len(candidates))
	for _, candidate := range candidates {
		body := canonicalSelection(candidate.Text)
		matched := 0
		for _, token := range tokens {
			if strings.Contains(body, token) {
				matched++
			}
		}
		if matched == 0 {
			continue
		}
		out = append(out, suggestionSelection{
			PassageID: candidate.PassageID,
			Score:     float64(matched) / float64(len(tokens)),
			Reason:    "Correspondance avec la question.",
		})
	}
	return out
}
