package api

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/url"
	"path"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode"

	"enise-docs/backend/internal/appwrite"
	"enise-docs/backend/internal/cache"
	"enise-docs/backend/internal/catalog"
	"enise-docs/backend/internal/chat"
)

// Les modèles qui raisonnent écrivent d’abord leur réflexion, puis la
// réponse : le budget doit couvrir les deux, sinon il ne reste plus rien à
// afficher (finish_reason « length », contenu vide).
const (
	chatReadLimit      = 8 << 20
	chatReadableMax    = 25 << 20
	chatBodyLimit      = 384 << 10
	chatRateLimit      = 30
	chatExcerptWait    = 30 * time.Second
	chatAnswerWait     = 150 * time.Second
	chatAttemptWait    = 90 * time.Second
	chatExcerptRunes   = 9000
	chatCardRunes      = 280
	chatPromptRunes    = 3500
	chatSynthesisRunes = 2600
	chatPairRunes      = 1400
	chatAnswerRunes    = 9000
	chatFallbackTokens = 4096
	chatDeepTokens     = 8192
	chatMaxTokens      = 16384
	chatPlainTokens    = 4096
	chatMinimalTokens  = 2048
	defaultChatModel   = "meta/llama-3.1-8b-instruct"
	nvidiaMissingNote  = "L’analyse rédigée par l’IA n’est pas activée sur ce serveur. Tu peux déjà ouvrir les documents proposés."
)

const (
	chatSurfaceReader  = "reader"
	chatSurfaceLibrary = "library"
)

type chatRequest struct {
	Message        string               `json:"message"`
	Intent         string               `json:"intent"`
	Surface        string               `json:"surface,omitempty"`
	Persist        *bool                `json:"persist,omitempty"`
	Scope          *chatScope           `json:"scope,omitempty"`
	ContextPath    string               `json:"contextPath"`
	ConversationID string               `json:"conversationId"`
	Provider       string               `json:"provider"`
	Model          string               `json:"model"`
	History        []chatTurn           `json:"history"`
	Catalog        []catalog.BucketItem `json:"catalog"`
}

// validate checks the explicit chat contract at the HTTP boundary. Unknown
// surfaces are rejected instead of silently falling back to library behavior.
func (body chatRequest) validate() error {
	switch body.Surface {
	case "", chatSurfaceReader, chatSurfaceLibrary:
		return nil
	default:
		return &codedHTTPError{
			status:  http.StatusBadRequest,
			code:    "invalid_chat_surface",
			message: `The surface field must be "reader" or "library".`,
		}
	}
}

// chatPersists resolves the persistence flag. A PDF scope is private to the
// reader: the server never saves it, whatever the client declares in surface
// or persist. The source revision on the study is set only by the PDF path,
// so both checks are derived from server-side state. A nil Persist only keeps
// the legacy inference for older clients without an explicit surface: an
// explicit reader never saves, even when its Docling study is structured.
func chatPersists(body chatRequest, study *documentStudy) bool {
	if (study != nil && study.SourceRevision != "") || body.Scope.isPDFScope() {
		return false
	}
	if body.Persist != nil {
		return *body.Persist
	}
	switch body.Surface {
	case chatSurfaceReader:
		return false
	case chatSurfaceLibrary:
		return true
	default:
		return study == nil || study.SourceRevision == ""
	}
}

type chatTurn struct {
	Role    string `json:"role"`
	Content string `json:"content"`
}

type nvidiaMessage struct {
	Role    string `json:"role"`
	Content string `json:"content"`
}

type chatLimiter struct {
	mu   sync.Mutex
	hits map[string][]time.Time
}

func newChatLimiter() *chatLimiter {
	return &chatLimiter{hits: map[string][]time.Time{}}
}

func (l *chatLimiter) allow(key string) bool {
	if l == nil {
		return true
	}
	now := time.Now()
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.hits == nil {
		l.hits = map[string][]time.Time{}
	}
	recent := make([]time.Time, 0, len(l.hits[key])+1)
	for _, hit := range l.hits[key] {
		if now.Sub(hit) < time.Minute {
			recent = append(recent, hit)
		}
	}
	if len(recent) >= chatRateLimit {
		l.hits[key] = recent
		return false
	}
	l.hits[key] = append(recent, now)
	if len(l.hits) > 2000 {
		for id, values := range l.hits {
			if len(values) == 0 || now.Sub(values[len(values)-1]) >= time.Minute {
				delete(l.hits, id)
			}
		}
	}
	return true
}

func (s *Server) handleChatStatus(w http.ResponseWriter, r *http.Request) error {
	providers := s.chatProviders(r.Context())
	primary := "local"
	primaryModel := ""
	status := "not-configured"
	for _, provider := range providers {
		if provider["enabled"] == true {
			status = "ready"
			primary, _ = provider["id"].(string)
			primaryModel, _ = provider["model"].(string)
			break
		}
	}
	writeJSON(w, r, http.StatusOK, map[string]any{
		"ok":        true,
		"status":    status,
		"engine":    primary,
		"model":     primaryModel,
		"providers": providers,
		"index":     s.indexLabel(),
		"backend":   "go",
	}, "no-store", nil)
	return nil
}

// Le catalogue des modèles (repli statique + listes fournisseurs en
// direct, fusionnées et mises en cache) vit dans models.go.

func (s *Server) handleChat(w http.ResponseWriter, r *http.Request) error {
	if !s.chatHits.allow(s.chatClientKey(r)) {
		return catalog.Error(http.StatusTooManyRequests, "Trop de questions d’un coup. Réessaie dans une minute.")
	}
	body, err := readChatRequest(w, r)
	if err != nil {
		return err
	}
	if err := body.validate(); err != nil {
		return err
	}
	message := strings.TrimSpace(body.Message)
	switch {
	case message == "":
		return catalog.Error(http.StatusBadRequest, "Écris une question sur la bibliothèque.")
	case len([]rune(message)) > 2000:
		return catalog.Error(http.StatusBadRequest, "La question est trop longue (2000 caractères maximum).")
	}

	contextPath, err := catalog.NormalizePrefix(body.ContextPath)
	if err != nil {
		contextPath = ""
	}
	items, _ := s.chatCorpus(body)
	// Une question qui commence par le nom d’un document vise ce document :
	// « poly.pdf : résume-le ». Sans portée explicite, un nom unique devient
	// la portée d’étude ; un nom partagé par plusieurs fichiers est listé
	// avant de répondre, sans rien choisir à la place de l’utilisateur.
	var leadCandidates []catalog.BucketItem
	if len(items) > 0 && (body.Scope == nil || strings.TrimSpace(body.Scope.SourcePath) == "") {
		matchedItems, remaining, matched := leadingDocumentReference(message, items)
		switch {
		case matched == 1:
			if body.Scope == nil {
				body.Scope = &chatScope{}
			}
			body.Scope.Type = "document"
			body.Scope.SourcePath = matchedItems[0].Path
			message = remaining
			if message == "" {
				message = "Présente ce document."
			}
			recordChatDocumentLead("scoped")
		case matched > 1:
			leadCandidates = matchedItems
			recordChatDocumentLead("ambiguous")
		}
	}
	var study *documentStudy
	var scopedItem *catalog.BucketItem
	if body.Scope != nil {
		if strings.ToLower(strings.TrimSpace(body.Scope.Type)) != "document" {
			return catalog.Error(http.StatusBadRequest, "Le type de contexte d’étude est invalide.")
		}
		sourcePath, err := catalog.NormalizeFilePath(body.Scope.SourcePath)
		if err != nil {
			return err
		}
		body.Scope.SourcePath = sourcePath
		for index := range items {
			if items[index].Type == "file" && items[index].Path == sourcePath {
				copy := items[index]
				scopedItem = &copy
				break
			}
		}
		pdfScope := body.Scope.isPDFScope()
		if pdfScope {
			// Never authorize a client-supplied catalog hint as a PDF source.
			query := r.Clone(r.Context())
			params := query.URL.Query()
			params.Set("path", sourcePath)
			query.URL.RawQuery = params.Encode()
			if _, err := s.readerSourcePath(query); err != nil {
				return err
			}
			if scopedItem == nil {
				scopedItem = &catalog.BucketItem{Type: "file", Path: sourcePath}
			}
			if len(items) == 0 {
				items = []catalog.BucketItem{*scopedItem}
			}
		}
		if scopedItem == nil && len(items) > 0 {
			return catalog.Error(http.StatusNotFound, "Ce document n’existe pas dans la bibliothèque indexée.")
		}
		if scopedItem != nil {
			resolveCtx, cancel := context.WithTimeout(r.Context(), chatExcerptWait)
			study, err = s.prepareDocumentStudy(resolveCtx, *body.Scope, message, body.Intent)
			cancel()
			if err != nil {
				return err
			}
		}
	}

	header := w.Header()
	header.Set("Content-Type", "text/event-stream; charset=utf-8")
	header.Set("Cache-Control", "no-store, no-transform")
	header.Set("X-Accel-Buffering", "no")
	w.WriteHeader(http.StatusOK)

	// Nom de document ambigu en tête de question : la réponse commence par
	// les chemins candidats (triés, au plus cinq), sans porter la question
	// sur un document choisi au hasard.
	if len(leadCandidates) > 0 {
		hits := ambiguousLeadHits(leadCandidates)
		answer := ambiguousLeadAnswer(leadCandidates)
		_ = writeSSE(w, "sources", map[string]any{"documents": publicHits(hits)})
		_ = writeSSE(w, "delta", map[string]string{"text": answer})
		s.finishChat(w, r, body, message, chatDraft{answer: answer, engine: "local"}, contextPath, hits, nil)
		return nil
	}

	// Dans un document explicitement ciblé, une question générique comme
	// « Résume ce document » est suffisante : elle n'a pas besoin de mots-clés
	// de recherche dans le catalogue.
	if len(chat.Tokens(message)) == 0 && scopedItem == nil {
		answer := "Formule une question avec une matière, une année (3A, 4A, 5A) ou TOEIC."
		_ = writeSSE(w, "delta", map[string]string{"text": answer})
		s.finishChat(w, r, body, message, chatDraft{answer: answer, engine: "local"}, contextPath, nil, study)
		return nil
	}
	// Sans aucun document indexé, une question générale peut encore être
	// répondue par un moteur configuré : le repli local ne vaut que sans
	// moteur prêt.
	if len(items) == 0 && len(s.chatCandidates(body.Provider, body.Model)) == 0 {
		answer := "La bibliothèque n’est pas encore indexée. Réessaie dans un instant."
		_ = writeSSE(w, "delta", map[string]string{"text": answer})
		s.finishChat(w, r, body, message, chatDraft{answer: answer, engine: "local"}, contextPath, nil, study)
		return nil
	}

	profile := chat.QuestionProfile(message)
	if isStudySynthesis(body.Intent) {
		profile = chat.Profile{Synthesis: true, MaxDocs: 1, MaxRead: 1}
	}
	var hits []chat.Hit
	if scopedItem != nil {
		hit := chat.Hit{
			Path:   scopedItem.Path,
			Type:   "file",
			Name:   chatFileName(scopedItem.Path),
			Size:   scopedItem.Size,
			Mtime:  scopedItem.Mtime,
			Score:  1000,
			Reason: "Document explicitement sélectionné pour l’étude.",
		}
		if study != nil && study.ready() {
			hit.Read = true
			hit.Reason = "Structure Docling, sections et provenance vérifiées."
			if study.KnowledgeSource == "pdf-reader" {
				hit.Reason = "Texte transmis par le lecteur PDF, non vérifié côté serveur."
			}
			hit.Excerpt = readerExcerpt(study.Retrieval.Evidence[0].Text, chatCardRunes)
		}
		hits = []chat.Hit{hit}
		_ = writeSSE(w, "scope", study.publicScope())
		if study.ready() {
			_ = writeSSE(w, "citations", map[string]any{
				"citations": study.publicCitations(),
				"coverage":  study.Retrieval.Coverage,
			})
		}
	} else {
		rankLimit := 6
		if profile.Synthesis {
			rankLimit = profile.MaxDocs
		}
		hits = chat.ExpandForReading(items, chat.Rank(items, message, contextPath, rankLimit), rankLimit)
		// « comment se structure l’examen » demande plusieurs annales : on ajoute
		// les voisins du meilleur dossier avant de lire les extraits.
		if profile.Synthesis {
			if neighbours := chat.RelatedDocuments(items, hits, profile.MaxDocs-len(hits)); len(neighbours) > 0 {
				hits = append(hits, neighbours...)
			}
		}
	}
	if err := writeSSE(w, "sources", map[string]any{"documents": publicHits(hits)}); err != nil {
		return nil
	}
	if study == nil || !study.ready() {
		s.enrichHits(r.Context(), hits, profile.MaxRead)
		if anyRead(hits) {
			_ = writeSSE(w, "sources", map[string]any{"documents": publicHits(hits)})
		}
	}

	history := sanitizeHistory(body.History, message)
	if study != nil && study.SourceRevision != "" {
		history = nil // Earlier turns may reference pages outside the current scope.
	}
	draft := s.composeAnswer(r.Context(), w, message, contextPath, history, hits, body.Provider, body.Model, profile, study, body.Surface)
	s.finishChat(w, r, body, message, draft, contextPath, hits, study)
	return nil
}

func (s *Server) finishChat(w http.ResponseWriter, r *http.Request, body chatRequest, question string, draft chatDraft, contextPath string, hits []chat.Hit, study *documentStudy) {
	hits = promoteMentioned(draft.answer, hits)
	saved := chatSave{}
	if chatPersists(body, study) {
		saved = s.rememberChat(r, body.ConversationID, question, draft.answer, contextPath, hits)
	}
	payload := map[string]any{
		"answer":         draft.answer,
		"engine":         draft.engine,
		"model":          draft.model,
		"notice":         draft.note,
		"degraded":       draft.degraded,
		"attempted":      draft.attempted,
		"documents":      publicHits(hits),
		"conversationId": saved.ID,
		"title":          saved.Title,
		"saved":          saved.ID != "",
		"saveError":      saved.Error,
	}
	if study != nil {
		payload["scope"] = study.publicScope()
		payload["knowledgeSource"] = study.KnowledgeSource
		payload["artifactId"] = study.ArtifactID
		payload["citations"] = study.publicCitations()
		payload["coverage"] = study.Retrieval.Coverage
	}
	_ = writeSSE(w, "done", payload)
}

type chatSave struct {
	ID    string
	Title string
	Error string
}

func (s *Server) rememberChat(r *http.Request, conversationID, question, answer, contextPath string, hits []chat.Hit) chatSave {
	secret := sessionFrom(r)
	if secret == "" || !s.authReady() {
		return chatSave{}
	}
	if !s.appwrite().HasChats() {
		return chatSave{Error: "Conversations non configurées."}
	}
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	user, err := s.appwrite().GetAccount(ctx, secret)
	if err != nil {
		log.Printf("chat mémoire: session illisible: %v", err)
		return chatSave{Error: "Session non reconnue : la conversation n’a pas été enregistrée."}
	}
	saved, err := s.appwrite().AppendChatTurn(ctx, secret, user.ID, conversationID, question, answer, contextPath, chatSources(hits))
	if err != nil {
		log.Printf("chat mémoire: %v", err)
		if appwrite.IsMissingTable(err) {
			return chatSave{Error: "Contacte l’administrateur pour vérifier le stockage des conversations."}
		}
		detail := appwrite.French(err)
		var apiErr *appwrite.APIError
		if errors.As(err, &apiErr) && apiErr != nil && apiErr.Detail != "" {
			detail = apiErr.Detail
		}
		if len(detail) > 180 {
			detail = detail[:180]
		}
		return chatSave{Error: "Conversation non enregistrée : " + detail}
	}
	return chatSave{ID: saved.ID, Title: saved.Title}
}

func chatSources(hits []chat.Hit) []appwrite.ChatSource {
	out := make([]appwrite.ChatSource, 0, len(hits))
	for _, hit := range hits {
		if hit.Path == "" {
			continue
		}
		out = append(out, appwrite.ChatSource{Path: hit.Path, Name: hit.Name, Type: hit.Type})
	}
	return out
}

func (s *Server) handleChatHistory(w http.ResponseWriter, r *http.Request) error {
	if !s.authReady() || !s.appwrite().HasChats() {
		writeJSON(w, r, http.StatusOK, map[string]any{
			"ok": true, "enabled": false, "items": []any{}, "messages": []any{},
		}, "no-store", nil)
		return nil
	}
	secret := sessionFrom(r)
	if secret == "" {
		return catalog.Error(http.StatusUnauthorized, "Connecte-toi pour retrouver tes conversations.")
	}
	ctx, cancel := context.WithTimeout(r.Context(), 12*time.Second)
	defer cancel()
	user, err := s.appwrite().GetAccount(ctx, secret)
	if err != nil {
		if authStatus(err) == http.StatusUnauthorized {
			return catalog.Error(http.StatusUnauthorized, "Session expirée. Reconnecte-toi.")
		}
		return s.authFail(err)
	}
	switch {
	case r.URL.Path == "/api/chat/conversations" && r.Method == http.MethodGet:
		items, err := s.appwrite().ListChatConversations(ctx, secret, user.ID)
		if err != nil {
			if appwrite.IsMissingTable(err) {
				writeJSON(w, r, http.StatusOK, map[string]any{
					"ok": true, "enabled": true, "unprovisioned": true, "items": []any{},
					"error": "Contacte l’administrateur pour vérifier le stockage des conversations.",
				}, "no-store", nil)
				return nil
			}
			return s.authFail(err)
		}
		if items == nil {
			items = []appwrite.ChatConversation{}
		}
		writeJSON(w, r, http.StatusOK, map[string]any{"ok": true, "enabled": true, "items": items}, "no-store", nil)
		return nil
	case strings.HasPrefix(r.URL.Path, "/api/chat/conversations/") && r.Method == http.MethodGet:
		id := strings.TrimPrefix(r.URL.Path, "/api/chat/conversations/")
		messages, err := s.appwrite().ListChatMessages(ctx, secret, user.ID, id)
		if err != nil {
			return s.authFail(err)
		}
		if messages == nil {
			messages = []appwrite.ChatMessage{}
		}
		writeJSON(w, r, http.StatusOK, map[string]any{
			"ok": true, "conversationId": id, "messages": messages,
		}, "no-store", nil)
		return nil
	default:
		w.Header().Set("Allow", "GET")
		return catalog.Error(http.StatusMethodNotAllowed, "Méthode "+r.Method+" non autorisée.")
	}
}

func readChatRequest(w http.ResponseWriter, r *http.Request) (chatRequest, error) {
	r.Body = http.MaxBytesReader(w, r.Body, chatBodyLimit)
	var body chatRequest
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		return chatRequest{}, catalog.Error(http.StatusBadRequest, "La question n’a pas pu être lue.")
	}
	return body, nil
}

// chatDocumentLeadOutcomes is the bounded allowlist for the document-lead
// metric: the outcome only, never a path or a question.
var chatDocumentLeadOutcomes = stringSet("scoped", "ambiguous", "none")

func recordChatDocumentLead(outcome string) {
	if _, ok := chatDocumentLeadOutcomes[outcome]; !ok {
		return
	}
	log.Printf("chat_document_lead outcome=%q", outcome)
}

// LeadingDocumentReference reports whether a chat question starts with a
// document reference: « poly.pdf : résume-le ». It returns the matching
// files (sorted), the question without the leading reference when exactly
// one file matches, and the match count. Several matches keep the message
// intact so the answer can list the candidates instead of guessing.
func LeadingDocumentReference(message string, items []catalog.BucketItem) ([]catalog.BucketItem, string, int) {
	return leadingDocumentReference(message, items)
}

func leadingDocumentReference(message string, items []catalog.BucketItem) ([]catalog.BucketItem, string, int) {
	trimmed := strings.TrimSpace(message)
	if trimmed == "" || len(items) == 0 {
		return nil, message, 0
	}
	token, consumed := leadingReferenceToken(trimmed)
	if token == "" || consumed <= 0 || consumed > len(trimmed) {
		return nil, message, 0
	}
	if hasDotDotSegment(token) {
		return nil, message, 0
	}
	normalizedToken, tokenErr := catalog.NormalizeFilePath(token)
	tokenIsPath := tokenErr == nil
	matches := make([]catalog.BucketItem, 0, 2)
	for _, item := range items {
		if strings.EqualFold(item.Type, "directory") {
			continue
		}
		itemPath, err := catalog.NormalizeFilePath(item.Path)
		if err != nil {
			continue
		}
		if !leadingTokenMatches(token, normalizedToken, tokenIsPath, itemPath) {
			continue
		}
		match := item
		match.Path = itemPath
		matches = append(matches, match)
	}
	if len(matches) == 0 {
		return nil, message, 0
	}
	sort.Slice(matches, func(i, j int) bool { return matches[i].Path < matches[j].Path })
	if len(matches) > 1 {
		return matches, message, len(matches)
	}
	remaining := strings.TrimSpace(trimmed[consumed:])
	remaining = strings.TrimLeft(remaining, " \t\r\n:,-?»\"'`")
	remaining = strings.TrimSpace(remaining)
	return matches, remaining, 1
}

// leadingReferenceToken extracts the first token of a question and how many
// bytes it occupies. A quoted reference (« … ») may contain spaces; an
// unquoted one ends at the first whitespace, with trailing ':' ',' '-' '?'
// stripped for the comparison (they stay part of the consumed prefix).
func leadingReferenceToken(message string) (string, int) {
	if strings.HasPrefix(message, "«") {
		if end := strings.Index(message, "»"); end >= 0 {
			return strings.TrimSpace(message[len("«"):end]), end + len("»")
		}
	}
	if message[0] == '"' || message[0] == '`' {
		if end := strings.IndexByte(message[1:], message[0]); end >= 0 {
			return strings.TrimSpace(message[1 : 1+end]), end + 2
		}
	}
	end := len(message)
	for index, r := range message {
		if unicode.IsSpace(r) {
			end = index
			break
		}
	}
	raw := message[:end]
	token := strings.TrimLeft(raw, "«\"'`(")
	token = strings.TrimRight(token, ":,-?\"'»`)")
	return strings.TrimSpace(token), end
}

// leadingTokenMatches compares the leading token with one file: exact
// basename (extension included), full normalized path, unique path suffix,
// or basename without its extension. The extensionless form requires at
// least three runes so a short word (« le », « a ») never scopes a document.
func leadingTokenMatches(token, normalizedToken string, tokenIsPath bool, itemPath string) bool {
	base := path.Base(itemPath)
	if strings.EqualFold(token, base) {
		return true
	}
	if tokenIsPath {
		if strings.EqualFold(normalizedToken, itemPath) {
			return true
		}
		if strings.HasSuffix(strings.ToLower(itemPath), "/"+strings.ToLower(normalizedToken)) {
			return true
		}
	}
	tokenBase := token
	if tokenIsPath {
		tokenBase = path.Base(normalizedToken)
	}
	if dot := strings.LastIndex(base, "."); dot > 0 {
		if len([]rune(tokenBase)) >= 3 && strings.EqualFold(tokenBase, base[:dot]) {
			return true
		}
	}
	return false
}

func hasDotDotSegment(token string) bool {
	for _, segment := range strings.FieldsFunc(token, func(r rune) bool { return r == '/' || r == '\\' }) {
		if strings.TrimSpace(segment) == ".." {
			return true
		}
	}
	return false
}

func sortedLeadCandidates(candidates []catalog.BucketItem) []catalog.BucketItem {
	sorted := append([]catalog.BucketItem(nil), candidates...)
	sort.Slice(sorted, func(i, j int) bool { return sorted[i].Path < sorted[j].Path })
	if len(sorted) > 5 {
		sorted = sorted[:5]
	}
	return sorted
}

func ambiguousLeadHits(candidates []catalog.BucketItem) []chat.Hit {
	sorted := sortedLeadCandidates(candidates)
	hits := make([]chat.Hit, 0, len(sorted))
	for _, candidate := range sorted {
		hits = append(hits, chat.Hit{
			Path:   candidate.Path,
			Type:   "file",
			Name:   chatFileName(candidate.Path),
			Size:   candidate.Size,
			Mtime:  candidate.Mtime,
			Reason: "Plusieurs documents portent ce nom : précise le chemin.",
		})
	}
	return hits
}

func ambiguousLeadAnswer(candidates []catalog.BucketItem) string {
	sorted := sortedLeadCandidates(candidates)
	var b strings.Builder
	b.WriteString("Plusieurs documents portent ce nom — précise lequel tu veux ouvrir :\n\n")
	for _, candidate := range sorted {
		fmt.Fprintf(&b, "- `%s`\n", candidate.Path)
	}
	if extra := len(candidates) - len(sorted); extra > 0 {
		fmt.Fprintf(&b, "\n…et %d autre(s) document(s) portent aussi ce nom.\n", extra)
	}
	return strings.TrimSpace(b.String())
}

func (s *Server) chatCorpus(body chatRequest) ([]catalog.BucketItem, string) {
	doc, _, state := s.cache.Index()
	if state != "fresh" {
		// L’index n’est plus à jour : la réponse part tout de suite avec ce
		// qui est en cache, et le bucket est relu en arrière-plan pour la
		// question suivante.
		s.refreshIndexAsync()
	}
	if doc != nil && len(doc.Items) > 0 && state != "" {
		return doc.Items, state
	}
	if len(body.Catalog) == 0 || len(body.Catalog) > 400 {
		return nil, "cold"
	}
	items := make([]catalog.BucketItem, 0, len(body.Catalog))
	for _, item := range body.Catalog {
		path, err := catalog.NormalizeFilePath(item.Path)
		if err != nil {
			continue
		}
		if item.Type != "directory" {
			item.Type = "file"
		}
		item.Path = path
		items = append(items, item)
	}
	return items, "client"
}

// enrichHits lit les extraits de plusieurs documents. Une question de
// synthèse en lit cinq : un seul extrait ne permet pas de comparer des
// annales entre elles.
func (s *Server) enrichHits(ctx context.Context, hits []chat.Hit, maxRead int) {
	if maxRead <= 0 {
		maxRead = 2
	}
	ctx, cancel := context.WithTimeout(ctx, chatExcerptWait)
	defer cancel()
	var wg sync.WaitGroup
	sem := make(chan struct{}, 3)
	reading := 0
	for i := range hits {
		if reading >= maxRead {
			break
		}
		if !chat.Readable(hits[i].Path, hits[i].Type, hits[i].Size, chatReadableMax) {
			continue
		}
		reading++
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			select {
			case sem <- struct{}{}:
				defer func() { <-sem }()
			case <-ctx.Done():
				return
			}
			text := s.excerpt(ctx, catalog.BucketItem{
				Type:  hits[i].Type,
				Path:  hits[i].Path,
				Size:  hits[i].Size,
				Mtime: hits[i].Mtime,
			})
			if text == "" {
				return
			}
			hits[i].Excerpt = text
			hits[i].Read = true
		}(i)
	}
	wg.Wait()
}

func (s *Server) excerpt(ctx context.Context, item catalog.BucketItem) string {
	key := excerptKey(item)
	if entry, state := s.cache.GetBlob(key); state != "" && len(entry.Body) > 0 {
		return string(entry.Body)
	}
	value, err := s.cache.Do(key, func() (any, error) {
		if entry, state := s.cache.GetBlob(key); state != "" && len(entry.Body) > 0 {
			return string(entry.Body), nil
		}
		payload, err := s.downloadChatPrefix(ctx, item.Path, chatReadLimit)
		if err != nil {
			log.Printf("chat lecture %s: %v", item.Path, err)
			return "", nil
		}
		text := chat.Extract(item.Path, payload, chatExcerptRunes)
		if text == "" {
			return "", nil
		}
		now := time.Now()
		s.cache.PutBlob(key, cache.Entry{
			Body:        []byte(text),
			ContentType: "text/plain; charset=utf-8",
			FreshUntil:  now.Add(6 * time.Hour),
			StaleUntil:  now.Add(24 * time.Hour),
		})
		return text, nil
	})
	if err != nil || value == nil {
		return ""
	}
	text, _ := value.(string)
	return text
}

func excerptKey(item catalog.BucketItem) string {
	size := "0"
	if item.Size != nil {
		size = fmt.Sprintf("%d", *item.Size)
	}
	return "chat-excerpt:" + item.Path + ":" + size + ":" + item.Mtime
}

// chatDraft est la réponse rédigée par un moteur, ou le repli local quand
// aucun moteur n’aboutit.
type chatDraft struct {
	answer    string
	engine    string
	model     string
	attempted string // moteur essayé quand la rédaction est retombée en local
	note      string
	degraded  bool // vrai quand un moteur a échoué : relancer peut réussir
}

func (s *Server) composeAnswer(ctx context.Context, w http.ResponseWriter, message, contextPath string, history []chatTurn, hits []chat.Hit, providerID, modelOverride string, profile chat.Profile, study *documentStudy, surface string) chatDraft {
	providers := s.chatCandidates(providerID, modelOverride)
	if len(providers) == 0 {
		if len(hits) == 0 {
			answer := "Je n’ai pas trouvé de document qui corresponde. Essaie avec le nom d’un cours, une année (3A, 4A, 5A) ou TOEIC."
			_ = writeSSE(w, "delta", map[string]string{"text": answer})
			return chatDraft{answer: answer, engine: "local"}
		}
		answer := localAnswer(hits, nvidiaMissingNote)
		if study != nil && study.ready() {
			answer = localStudyAnswer(study, nvidiaMissingNote)
		}
		_ = writeSSE(w, "delta", map[string]string{"text": answer})
		return chatDraft{answer: answer, engine: "local", note: nvidiaMissingNote}
	}
	// Aucun document trouvé ne ferme pas la question : une question de
	// culture générale (ou hors index) doit atteindre le modèle quand un
	// moteur est prêt. Le prompt liste alors « Aucun document vérifié ».
	// Même sans texte lisible, le modèle rédige : il sait s’appuyer sur les
	// noms et chemins des documents, et le prompt lui dit ce qui manque.

	deadline := time.Now().Add(s.chatAnswerBudget())
	var lastErr error
	var failures []error
	attemptedID := ""
	attemptedModel := ""
	for _, provider := range providers {
		remaining := time.Until(deadline)
		if remaining < 20*time.Second {
			if lastErr == nil {
				lastErr = &chatCompletionError{kind: "timeout", provider: "Le modèle"}
			}
			break
		}
		attemptedID = provider.id
		attemptedModel = provider.model
		draft, err := s.draftWithProvider(ctx, w, message, contextPath, history, hits, provider, profile, remaining, study, surface)
		if err == nil {
			return draft
		}
		log.Printf("chat %s/%s: %v", provider.id, provider.model, err)
		lastErr = err
		failures = append(failures, err)
	}
	note := chatFailureNote(lastErr)
	if len(failures) > 1 {
		note = chatFailuresNote(failures)
	}
	answer := localAnswer(hits, note)
	if study != nil && study.ready() {
		answer = localStudyAnswer(study, note)
	}
	_ = writeSSE(w, "delta", map[string]string{"text": answer})
	return chatDraft{
		answer:    answer,
		engine:    "local",
		model:     attemptedModel,
		attempted: attemptedID,
		note:      note,
		degraded:  true,
	}
}

// draftWithProvider interroge un moteur. Si le modèle a épuisé son budget de
// jetons en réfléchissant, une seconde tentative lui en laisse davantage
// avant de passer au moteur suivant.
func (s *Server) draftWithProvider(ctx context.Context, w http.ResponseWriter, message, contextPath string, history []chatTurn, hits []chat.Hit, provider *chatProvider, profile chat.Profile, budget time.Duration, study *documentStudy, surface string) (chatDraft, error) {
	var lastErr error
	started := time.Now()
	truncated := false
	minimal := false
	for attempt := 0; attempt < 3; attempt++ {
		remaining := budget - time.Since(started)
		if remaining < 10*time.Second {
			break
		}
		reasoning := modelIsReasoning(provider.id, provider.model)
		tokens := s.chatTokens(profile)
		if !reasoning && tokens > chatPlainTokens {
			// Un modèle qui ne réfléchit pas n’a pas besoin de 8 000 jetons pour
			// une réponse structurée, et certains fournisseurs refusent (400)
			// un max_tokens plus grand que leur limite.
			tokens = chatPlainTokens
		}
		if truncated {
			// Le modèle a réfléchi au lieu d’écrire : on double la place.
			tokens *= 2
		}
		if minimal {
			tokens = chatMinimalTokens
		}
		// « reasoning » est un paramètre OpenRouter : ailleurs, un fournisseur
		// qui ne le connaît pas pourrait répondre 400.
		effort := ""
		if (reasoning || truncated) && provider.id == "openrouter" && !minimal {
			switch {
			case truncated:
				effort = "low"
			case profile.Synthesis:
				effort = "medium"
			default:
				effort = "low"
			}
		}
		if tokens > chatMaxTokens {
			tokens = chatMaxTokens
		}
		attemptBudget := remaining
		if attemptBudget > chatAttemptWait {
			attemptBudget = chatAttemptWait
		}
		attemptCtx, cancel := context.WithTimeout(ctx, attemptBudget)
		var streamed strings.Builder
		stats := &completionStats{}
		announced := false
		err := s.streamChatCompletion(attemptCtx, provider, s.nvidiaMessages(message, contextPath, history, hits, profile, study, surface), completionOptions{
			maxTokens: tokens,
			effort:    effort,
		}, func(delta string) error {
			streamed.WriteString(delta)
			return writeSSE(w, "delta", map[string]string{"text": delta})
		}, func() {
			if announced {
				return
			}
			announced = true
			_ = writeSSE(w, "thinking", map[string]string{"text": "Le modèle réfléchit…"})
		}, stats)
		cancel()
		log.Printf("chat %s/%s tentative %d: %d caractères, %d segments de réflexion, finish=%q, err=%v",
			provider.id, provider.model, attempt+1, streamed.Len(), stats.thinking, stats.finish, err)
		if err == nil && strings.TrimSpace(streamed.String()) == "" {
			err = &chatCompletionError{kind: "empty", provider: provider.label, finish: stats.finish}
		}
		if err == nil {
			answer := ensureStructure(streamed.String(), hits)
			if study != nil && study.ready() {
				answer = sanitizeStudyCitations(answer, study)
			}
			return chatDraft{answer: answer, engine: provider.id, model: provider.model}, nil
		}
		lastErr = err
		if streamed.Len() > 0 {
			// Du texte est déjà parti vers le navigateur : une nouvelle tentative
			// le dupliquerait.
			break
		}
		var completionErr *chatCompletionError
		if !errors.As(err, &completionErr) || completionErr == nil {
			break
		}
		if completionErr.kind == "truncated" && !truncated {
			truncated = true
			continue
		}
		switch completionErr.status {
		case http.StatusNotFound, http.StatusBadRequest, http.StatusUnprocessableEntity:
			// Modèle inconnu ou paramètre refusé : d’abord le modèle par défaut
			// du fournisseur, puis une requête réduite au strict minimum.
			if provider.fallbackModel != "" && provider.fallbackModel != provider.model {
				log.Printf("chat %s: modèle %s refusé (%d), repli sur %s", provider.id, provider.model, completionErr.status, provider.fallbackModel)
				provider.model = provider.fallbackModel
				continue
			}
			if completionErr.status != http.StatusNotFound && !minimal {
				minimal = true
				continue
			}
		}
		break
	}
	return chatDraft{}, lastErr
}

func (s *Server) chatAnswerBudget() time.Duration {
	if s.cfg.ChatAnswerTimeout > 0 {
		return s.cfg.ChatAnswerTimeout
	}
	return chatAnswerWait
}

func (s *Server) chatTokens(profile chat.Profile) int {
	if profile.Synthesis {
		if s.cfg.ChatDeepTokens > 0 {
			return s.cfg.ChatDeepTokens
		}
		return chatDeepTokens
	}
	if s.cfg.ChatMaxTokens > 0 {
		return s.cfg.ChatMaxTokens
	}
	return chatFallbackTokens
}

type chatProvider struct {
	id            string
	label         string
	baseURL       string
	apiKey        string
	model         string
	fallbackModel string // modèle du .dev.vars, utilisé si le modèle choisi est introuvable
}

// chatCandidates renvoie les moteurs prêts, le moteur demandé d’abord. Si le
// premier échoue (clé refusée, quota, modèle injoignable), le suivant prend
// le relais au lieu d’abandonner la question.
func (s *Server) chatCandidates(providerID, modelOverride string) []*chatProvider {
	providerID = strings.ToLower(strings.TrimSpace(providerID))
	modelOverride = sanitizeModel(modelOverride)
	// Le modèle choisi dans le menu ne vaut que pour SON moteur : envoyer
	// « @cf/meta/… » à OpenRouter ou « x/y:free » à Cloudflare fait échouer
	// tous les moteurs de secours, l’un après l’autre.
	override := func(id string) string {
		if providerID == id {
			return modelOverride
		}
		return ""
	}
	all := []*chatProvider{
		{
			id: "cloudflare", label: "Cloudflare",
			baseURL: s.cfg.CloudflareAIBase, apiKey: s.cfg.CloudflareAIToken,
			model:         firstNonEmpty(override("cloudflare"), s.cfg.CloudflareAIModel),
			fallbackModel: s.cfg.CloudflareAIModel,
		},
		{
			id: "openrouter", label: "OpenRouter",
			baseURL: s.cfg.OpenRouterAPIBase, apiKey: s.cfg.OpenRouterAPIKey,
			model:         firstNonEmpty(override("openrouter"), s.cfg.OpenRouterModel),
			fallbackModel: s.cfg.OpenRouterModel,
		},
		{
			id: "nvidia", label: "NVIDIA",
			baseURL: s.cfg.NvidiaAPIBase, apiKey: s.cfg.NvidiaAPIKey,
			model:         firstNonEmpty(override("nvidia"), s.cfg.NvidiaModel),
			fallbackModel: s.cfg.NvidiaModel,
		},
		{
			id: "opencode", label: "OpenCode",
			baseURL: s.cfg.OpenCodeAPIBase, apiKey: s.cfg.OpenCodeAPIKey,
			model:         firstNonEmpty(override("opencode"), s.cfg.OpenCodeModel),
			fallbackModel: s.cfg.OpenCodeModel,
		},
	}
	ready := make([]*chatProvider, 0, len(all))
	var requested *chatProvider
	for _, candidate := range all {
		if strings.TrimSpace(candidate.apiKey) == "" || candidate.model == "" {
			continue
		}
		if candidate.id == "cloudflare" && strings.TrimSpace(s.cfg.CloudflareAccountID) == "" {
			continue
		}
		if providerID != "" && providerID == candidate.id {
			requested = candidate
			continue
		}
		ready = append(ready, candidate)
	}
	if requested != nil {
		return append([]*chatProvider{requested}, ready...)
	}
	return ready
}

// usesStudyPrompt is the single predicate for the study prompt contract.
// studySystemPrompt instructs the model to answer from <PREUVES> only, so the
// user message must use studyDocumentPrompt whenever that persona is active,
// including a cold start or a scanned PDF with no evidence. Requests without
// a surface keep the legacy ready() rule so old clients are unaffected.
func usesStudyPrompt(study *documentStudy, surface string) bool {
	return study != nil && (surface == chatSurfaceReader || (surface != chatSurfaceLibrary && study.ready()))
}

// nvidiaMessages chooses the persona from the explicit surface, not from
// Docling availability. Requests without a surface keep the legacy rule so
// old clients are unaffected during the transition.
func (s *Server) nvidiaMessages(message, contextPath string, history []chatTurn, hits []chat.Hit, profile chat.Profile, study *documentStudy, surface string) []nvidiaMessage {
	messages := make([]nvidiaMessage, 0, len(history)+2)
	studyPrompt := usesStudyPrompt(study, surface)
	switch {
	case studyPrompt:
		messages = append(messages, nvidiaMessage{Role: "system", Content: studySystemPrompt})
	case profile.Synthesis:
		messages = append(messages, nvidiaMessage{Role: "system", Content: chatSynthesisPrompt})
	default:
		messages = append(messages, nvidiaMessage{Role: "system", Content: chatSystemPrompt})
	}
	for _, turn := range history {
		messages = append(messages, nvidiaMessage{Role: turn.Role, Content: turn.Content})
	}
	prompt := documentPrompt(message, contextPath, hits, profile)
	if studyPrompt {
		prompt = studyDocumentPrompt(message, study)
	}
	messages = append(messages, nvidiaMessage{Role: "user", Content: prompt})
	return messages
}

const chatSystemPrompt = `Tu es l’assistant de la bibliothèque ENISE Docs (Centrale Lyon ENISE). Tu aides des étudiants ingénieurs à trouver et comprendre leurs cours, TD et annales.

Réponds à la question posée, en français, de façon claire et utile.
- Appuie-toi d’abord sur les extraits fournis et cite les documents par leur nom.
- Les extraits viennent d’une lecture automatique : mots coupés, lettres manquantes ou noms de polices sont des défauts de lecture, pas du contenu. Reconstitue le sens et ignore le bruit.
- Tu peux compléter avec tes connaissances générales sur le sujet, en le signalant (« en général… »).
- Réponds normalement et complètement aux questions générales (culture générale, notions, définitions, calculs…) même si aucun document fourni ne couvre le sujet. Dis alors franchement qu’aucun document de la bibliothèque ne semble couvrir la question, puis réponds avec tes connaissances générales, sans inventer ni citation, ni document, ni chemin.
- Cite [S1], [S2]… UNIQUEMENT pour les passages fournis comme preuves ou extraits dans cette conversation. N’utilise jamais ces identifiants pour tes connaissances générales.
- Si la question commence par le nom d’un document ou par un chemin, ce document est la cible : appuie-toi d’abord sur ses extraits. S’il n’y a aucun extrait utile pour ce document, dis-le et réponds de façon générale.
- N’invente jamais un chemin de fichier, une date, un barème ou un chiffre propre à l’ENISE qui n’apparaît pas dans les extraits.

Mise en forme markdown : des titres « ## » adaptés à la question (par exemple Réponse, Détails, Documents à ouvrir). Réponds en Markdown concis : paragraphes courts, listes à puces quand c’est approprié, termes clés en gras, jamais de pavés.
- Pour comparer des chiffres ou illustrer une tendance, produis un bloc « artefact » : un bloc de code fermé (fence) avec l’info string « chart », contenant uniquement du JSON valide {"type":"bar|line|pie","title":"…","data":[{"label":"…","value":0}]} — au plus 12 points, valeurs numériques.
- Pour un schéma simple, utilise un bloc de code fermé (fence) avec l’info string « svg », contenant un SVG statique, sans script ni gestionnaire d’événement.
- N’utilise un artefact « html » que si l’utilisateur demande explicitement une mise en page interactive : contenu autonome isolé en sandbox, sans scripts.
- Référence chaque fichier de la bibliothèque par son chemin complet via [[file:chemin/du/fichier.pdf]] ; jamais d’URL nue ni de lien markdown vers un visionneur externe. Un chemin nu n’est acceptable que si tu ne connais pas le chemin exact.
- Quand tu utilises des documents, place les références [S1], [S2]… une seule fois, en fin de phrase, jamais de citation inventée.
Termine par [[file:chemin/du/fichier.pdf]] pour chaque document utile dont le chemin exact est fourni.`

const chatSynthesisPrompt = `Tu es l’assistant de la bibliothèque ENISE Docs (Centrale Lyon ENISE). Tu aides des étudiants ingénieurs à préparer leurs examens.

La question demande une synthèse (structure d’un examen, déroulement, organisation d’un cours) : croise les documents fournis pour y répondre directement.
- Commence par la réponse : ce que l’étudiant doit savoir, en quelques phrases.
- Puis détaille ce que montrent les documents : parties, types d’exercices, notions qui reviennent, différences d’une année à l’autre. Cite le document qui illustre chaque point.
- Les extraits viennent d’une lecture automatique : mots coupés, lettres manquantes ou noms de polices sont des défauts de lecture. Reconstitue le sens et ignore le bruit.
- Si un document n’a pas de texte lisible, sers-toi de son nom et de son chemin (année, semestre, type : cours, TD, partiel, annale) et dis-le.
- Tu peux compléter avec tes connaissances générales sur la matière, en le signalant ; n’invente pas de durée, de barème ni de coefficient propre à l’ENISE.
- Cite [Sn] uniquement pour les passages fournis ; pour tes connaissances générales, signale-le sans inventer de citation ni de chemin.

Mise en forme markdown : des titres « ## » adaptés (par exemple Réponse, Structure de l’examen, Notions à réviser, Documents à ouvrir), des listes numérotées ou à puces, en paragraphes courts, sans pavés.
- Pour comparer des chiffres, utilise le même artefact « chart » en fence (JSON {"type":"bar|line|pie","title":"…","data":[{"label":"…","value":0}]}, 12 points maximum) ; pour un schéma, un artefact « svg » statique sans script ; « html » seulement si demandé explicitement, sans scripts.
- Place [Sn] une seule fois, en fin de phrase, pour les passages fournis uniquement, et termine par [[file:chemin/du/fichier.pdf]] pour chaque document au chemin exact connu ; jamais d’URL nue ni de lien externe, et un chemin nu seulement si le chemin exact t’est inconnu.`

func documentPrompt(question, contextPath string, hits []chat.Hit, profile chat.Profile) string {
	var b strings.Builder
	if contextPath == "" {
		b.WriteString("Dossier ouvert : bibliothèque entière\n")
	} else {
		b.WriteString("Dossier ouvert : ")
		b.WriteString(contextPath)
		b.WriteByte('\n')
	}
	if profile.Synthesis {
		b.WriteString("Consigne : question de synthèse. Compare les documents entre eux avant de répondre.\n")
	}
	if len(hits) == 0 {
		b.WriteString("Aucun document vérifié.\n")
	} else {
		b.WriteString("Documents vérifiés :\n")
	}
	budget := chatPromptRunes
	if profile.Synthesis && len(hits) > 2 {
		budget = chatSynthesisRunes
	}
	for i, hit := range hits {
		fmt.Fprintf(&b, "%d. %s\n   chemin : `%s`\n   pourquoi : %s\n", i+1, hit.Name, hit.Path, hit.Reason)
		limit := budget
		if !profile.Synthesis && i > 0 {
			limit = chatPairRunes
		}
		if hit.Excerpt != "" {
			b.WriteString("   extrait : ")
			b.WriteString(chat.Clip(hit.Excerpt, limit))
			b.WriteByte('\n')
			continue
		}
		b.WriteString("   extrait : aucun texte lisible (image, PDF scanné ou format fermé) : appuie-toi sur le nom et le chemin, sans inventer son contenu.\n")
	}
	b.WriteString("Question : ")
	b.WriteString(question)
	return b.String()
}

type completionOptions struct {
	maxTokens int
	effort    string
}

// completionStats garde de quoi diagnostiquer un silence : combien de
// segments de réflexion, quelle raison d’arrêt, combien de caractères utiles.
type completionStats struct {
	thinking int
	chunks   int
	finish   string
}

type completionChunkData struct {
	content  string
	thinking string
	finish   string
}

func (s *Server) streamChatCompletion(ctx context.Context, provider *chatProvider, messages []nvidiaMessage, options completionOptions, onDelta func(string) error, onThinking func(), stats *completionStats) error {
	if provider == nil {
		return &chatCompletionError{kind: "empty", provider: "aucun moteur"}
	}
	if stats == nil {
		stats = &completionStats{}
	}
	endpoint, err := s.completionEndpoint(provider)
	if err != nil {
		return &chatCompletionError{kind: "network", provider: provider.label, message: err.Error()}
	}
	payload := map[string]any{
		"messages":    messages,
		"temperature": 0.2,
		"stream":      true,
	}
	if options.maxTokens > 0 {
		payload["max_tokens"] = options.maxTokens
	}
	if provider.id == "cloudflare" {
		// Workers AI porte le modèle dans l’URL et encadre la réflexion avec
		// « reasoning_effort » (pas l’objet « reasoning » d’OpenRouter).
		if options.effort != "" {
			payload["reasoning_effort"] = options.effort
		}
	} else {
		payload["model"] = provider.model
		// Encadrer la réflexion : sans ça, un modèle qui raisonne peut consommer
		// tout le budget en jetons de réflexion et ne renvoyer aucun contenu.
		if options.effort != "" {
			payload["reasoning"] = map[string]any{"effort": options.effort}
		}
	}
	body, err := json.Marshal(payload)
	if err != nil {
		return &chatCompletionError{kind: "network", provider: provider.label, message: err.Error()}
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(body))
	if err != nil {
		return &chatCompletionError{kind: "network", provider: provider.label, message: err.Error()}
	}
	request.Header.Set("Authorization", "Bearer "+provider.apiKey)
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("Accept", "text/event-stream, application/json")
	request.Header.Set("User-Agent", "enise-docs-go")
	if provider.id == "openrouter" {
		request.Header.Set("HTTP-Referer", "https://enise-docs.local")
		request.Header.Set("X-Title", "ENISE Docs")
	}
	response, err := s.llmClient.Do(request)
	if err != nil {
		if ctx.Err() != nil {
			return &chatCompletionError{kind: "timeout", provider: provider.label, message: ctx.Err().Error()}
		}
		log.Printf("%s chat injoignable: %v", provider.id, err)
		return &chatCompletionError{kind: "network", provider: provider.label, message: err.Error()}
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		detail := readLLMError(response.Body)
		log.Printf("%s chat status %d %s", provider.id, response.StatusCode, detail)
		return &chatCompletionError{kind: "status", provider: provider.label, status: response.StatusCode, message: detail}
	}
	contentType := response.Header.Get("Content-Type")
	if strings.Contains(contentType, "application/json") && !strings.Contains(contentType, "text/event-stream") {
		return readCompletionJSON(response.Body, onDelta, stats)
	}
	return readCompletionStream(response.Body, onDelta, onThinking, stats)
}

// chatCompletionError décrit un échec de rédaction. Le message affiché en
// dépend : budget épuisé, délai dépassé, clé refusée ou panne réseau ne se
// réparent pas de la même façon.
type chatCompletionError struct {
	kind     string // "timeout", "truncated", "status", "network", "upstream", "empty"
	provider string
	status   int
	message  string
	finish   string
}

func (e *chatCompletionError) Error() string {
	if e == nil {
		return ""
	}
	var b strings.Builder
	b.WriteString("llm ")
	b.WriteString(e.kind)
	if e.provider != "" {
		b.WriteByte(' ')
		b.WriteString(e.provider)
	}
	if e.status != 0 {
		fmt.Fprintf(&b, " status %d", e.status)
	}
	if e.finish != "" {
		b.WriteString(" finish ")
		b.WriteString(e.finish)
	}
	if e.message != "" {
		b.WriteString(": ")
		b.WriteString(e.message)
	}
	return b.String()
}

func chatFailureNote(err error) string {
	var completionErr *chatCompletionError
	if errors.As(err, &completionErr) && completionErr != nil {
		label := completionErr.provider
		if label == "" {
			label = "Le modèle"
		}
		switch {
		case completionErr.kind == "truncated":
			return label + " a réfléchi jusqu’à épuiser son budget de jetons, sans écrire la moindre réponse. Essaie un autre modèle du menu, ou une question plus courte. Les documents ci-dessus viennent quand même de la bibliothèque."
		case completionErr.kind == "timeout":
			return label + " n’a pas répondu à temps : la rédaction a été interrompue. Réessaie, ou choisis un modèle plus rapide. Les documents ci-dessus viennent quand même de la bibliothèque."
		case completionErr.status == http.StatusUnauthorized, completionErr.status == http.StatusForbidden:
			return "La clé " + label + " a été refusée. Les documents ci-dessus viennent quand même de la bibliothèque."
		case completionErr.status == http.StatusTooManyRequests:
			return label + " limite le débit pour le moment. Réessaie dans un instant. Les documents ci-dessus viennent quand même de la bibliothèque."
		case completionErr.status == http.StatusNotFound:
			return "Ce modèle est introuvable chez " + label + ". Choisis-en un autre dans le menu. Les documents ci-dessus viennent quand même de la bibliothèque."
		case completionErr.kind == "upstream" && completionErr.message != "":
			return label + " a renvoyé une erreur : " + completionErr.message + " Les documents ci-dessus viennent quand même de la bibliothèque."
		}
	}
	return "La rédaction automatique n’a pas abouti. Les documents ci-dessus viennent quand même de la bibliothèque."
}

// chatFailuresNote résume l’échec de CHAQUE moteur essayé. Ne montrer que le
// dernier (« La clé OpenCode a été refusée ») cachait la vraie cause quand
// Cloudflare ou OpenRouter avaient échoué avant, pour une autre raison.
func chatFailuresNote(failures []error) string {
	parts := make([]string, 0, len(failures))
	for _, err := range failures {
		parts = append(parts, chatFailureReason(err))
	}
	return "Aucun moteur n’a pu rédiger la réponse — " + strings.Join(parts, " ; ") + ". Les documents ci-dessus viennent quand même de la bibliothèque."
}

func chatFailureReason(err error) string {
	var completionErr *chatCompletionError
	if !errors.As(err, &completionErr) || completionErr == nil {
		return "erreur inattendue"
	}
	label := completionErr.provider
	if label == "" {
		label = "moteur"
	}
	reason := ""
	switch {
	case completionErr.kind == "truncated":
		reason = "budget de jetons épuisé en réflexion"
	case completionErr.kind == "timeout":
		reason = "délai dépassé"
	case completionErr.kind == "empty":
		reason = "réponse vide"
	case completionErr.kind == "network":
		reason = "injoignable"
	case completionErr.status == http.StatusUnauthorized, completionErr.status == http.StatusForbidden:
		reason = fmt.Sprintf("clé refusée (%d)", completionErr.status)
	case completionErr.status == http.StatusTooManyRequests:
		reason = "quota ou débit dépassé (429)"
	case completionErr.status == http.StatusNotFound:
		reason = "modèle introuvable (404)"
	case completionErr.status != 0:
		reason = fmt.Sprintf("erreur %d", completionErr.status)
	default:
		reason = "erreur du fournisseur"
	}
	if detail := strings.TrimSpace(completionErr.message); detail != "" && completionErr.kind != "timeout" {
		reason += " : " + chat.Clip(detail, 120)
	}
	return label + " : " + reason
}

func readLLMError(body io.Reader) string {
	payload, err := io.ReadAll(io.LimitReader(body, 4<<10))
	if err != nil {
		return ""
	}
	var decoded struct {
		Error struct {
			Message string `json:"message"`
		} `json:"error"`
		Message string `json:"message"`
		// Cloudflare : {"success":false,"errors":[{"code":…,"message":…}]}
		Errors []struct {
			Message string `json:"message"`
		} `json:"errors"`
	}
	if err := json.Unmarshal(payload, &decoded); err != nil {
		return chat.Clip(strings.TrimSpace(string(payload)), 160)
	}
	if decoded.Error.Message != "" {
		return chat.Clip(decoded.Error.Message, 200)
	}
	if len(decoded.Errors) > 0 && decoded.Errors[0].Message != "" {
		return chat.Clip(decoded.Errors[0].Message, 200)
	}
	if decoded.Message != "" {
		return chat.Clip(decoded.Message, 200)
	}
	return chat.Clip(strings.TrimSpace(string(payload)), 160)
}

func readCompletionJSON(body io.Reader, onDelta func(string) error, stats *completionStats) error {
	payload, err := io.ReadAll(io.LimitReader(body, 1<<20))
	if err != nil {
		return &chatCompletionError{kind: "network", message: err.Error()}
	}
	chunk := completionChunk(payload)
	stats.finish = chunk.finish
	stats.chunks++
	if chunk.thinking != "" {
		stats.thinking++
	}
	if chunk.content == "" {
		return &chatCompletionError{kind: "empty", finish: chunk.finish}
	}
	return onDelta(chat.Clip(chunk.content, chatAnswerRunes))
}

func readCompletionStream(body io.Reader, onDelta func(string) error, onThinking func(), stats *completionStats) error {
	if stats == nil {
		stats = &completionStats{}
	}
	scanner := bufio.NewScanner(body)
	scanner.Buffer(make([]byte, 0, 64*1024), 1<<20)
	written := 0
	announced := false
	for scanner.Scan() {
		line := strings.TrimRight(scanner.Text(), "\r")
		if line == "" || strings.HasPrefix(line, ":") || !strings.HasPrefix(line, "data:") {
			continue
		}
		data := strings.TrimSpace(strings.TrimPrefix(line, "data:"))
		if data == "" {
			continue
		}
		if data == "[DONE]" {
			return finishStream(stats, written)
		}
		if strings.HasPrefix(data, "{") && strings.Contains(data, "\"error\"") && !strings.Contains(data, "\"choices\"") {
			return &chatCompletionError{kind: "upstream", message: readLLMError(strings.NewReader(data))}
		}
		chunk := completionChunk([]byte(data))
		stats.chunks++
		if chunk.finish != "" {
			stats.finish = chunk.finish
		}
		if chunk.thinking != "" {
			stats.thinking++
			if !announced && onThinking != nil {
				announced = true
				onThinking()
			}
		}
		text := chunk.content
		if text == "" {
			continue
		}
		if written+len([]rune(text)) > chatAnswerRunes {
			text = chat.Clip(text, chatAnswerRunes-written)
		}
		if text == "" {
			return finishStream(stats, written)
		}
		if err := onDelta(text); err != nil {
			return err
		}
		written += len([]rune(text))
		if written >= chatAnswerRunes {
			return finishStream(stats, written)
		}
	}
	if err := scanner.Err(); err != nil {
		return &chatCompletionError{kind: "network", message: err.Error()}
	}
	return finishStream(stats, written)
}

// finishStream transforme un silence en erreur exploitable : un flux qui
// s’arrête sur « length » sans contenu a été tronqué par le budget de jetons,
// il ne s’agit pas d’une réponse vide.
func finishStream(stats *completionStats, written int) error {
	if written > 0 {
		return nil
	}
	finish := ""
	if stats != nil {
		finish = stats.finish
	}
	if finish == "length" {
		return &chatCompletionError{kind: "truncated", finish: finish}
	}
	return &chatCompletionError{kind: "empty", finish: finish}
}

// chunkChoice est un choix de complétion au format OpenAI. Workers AI
// l’utilise aussi, parfois enveloppé dans « result ».
type chunkChoice struct {
	Delta struct {
		Content          json.RawMessage `json:"content"`
		ReasoningContent json.RawMessage `json:"reasoning_content"`
		Reasoning        json.RawMessage `json:"reasoning"`
	} `json:"delta"`
	Message struct {
		Content          json.RawMessage `json:"content"`
		ReasoningContent json.RawMessage `json:"reasoning_content"`
		Reasoning        json.RawMessage `json:"reasoning"`
	} `json:"message"`
	Text   string `json:"text"`
	Finish string `json:"finish_reason"`
}

// completionChunk lit un morceau de réponse, quel que soit le moteur :
// format OpenAI, Workers AI enrobé dans « result », ou flux SSE Workers AI
// (« response »). Les modèles qui raisonnent écrivent leur réflexion dans
// « reasoning_content » ou « reasoning » : ne pas les lire faisait croire à
// un flux vide alors que le modèle travaillait.
func completionChunk(payload []byte) completionChunkData {
	var chunk struct {
		Choices []chunkChoice `json:"choices"`
		Result  struct {
			Response string        `json:"response"`
			Choices  []chunkChoice `json:"choices"`
		} `json:"result"`
		Response string `json:"response"`
	}
	if err := json.Unmarshal(payload, &chunk); err != nil {
		return completionChunkData{}
	}
	out := completionChunkData{}
	if len(chunk.Choices) > 0 {
		out = choiceChunk(chunk.Choices[0])
	}
	if out.content == "" && len(chunk.Result.Choices) > 0 {
		merged := choiceChunk(chunk.Result.Choices[0])
		if out.finish == "" {
			out.finish = merged.finish
		}
		if out.thinking == "" {
			out.thinking = merged.thinking
		}
		out.content = merged.content
	}
	if out.content == "" {
		switch {
		case chunk.Result.Response != "":
			out.content = chunk.Result.Response
		case chunk.Response != "":
			out.content = chunk.Response
		}
	}
	return out
}

func choiceChunk(choice chunkChoice) completionChunkData {
	out := completionChunkData{finish: choice.Finish, content: choice.Text}
	if value := decodeContent(choice.Delta.Content); value != "" {
		out.content = value
	}
	if value := decodeContent(choice.Message.Content); value != "" {
		out.content = value
	}
	for _, raw := range []json.RawMessage{choice.Delta.ReasoningContent, choice.Delta.Reasoning, choice.Message.ReasoningContent, choice.Message.Reasoning} {
		if value := decodeContent(raw); value != "" {
			out.thinking = value
			break
		}
	}
	return out
}

// decodeContent accepte une chaîne simple, ou une liste de blocs : certains
// fournisseurs renvoient « content » sous forme de tableau.
func decodeContent(raw json.RawMessage) string {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return ""
	}
	var text string
	if err := json.Unmarshal(trimmed, &text); err == nil {
		return text
	}
	var blocks []struct {
		Type string `json:"type"`
		Text string `json:"text"`
	}
	if err := json.Unmarshal(trimmed, &blocks); err != nil {
		return ""
	}
	var b strings.Builder
	for _, block := range blocks {
		if block.Text != "" {
			b.WriteString(block.Text)
		}
	}
	return b.String()
}
func firstNonEmpty(values ...string) string {
	for _, value := range values {
		if strings.TrimSpace(value) != "" {
			return strings.TrimSpace(value)
		}
	}
	return ""
}

func sanitizeModel(value string) string {
	value = strings.TrimSpace(value)
	if value == "" || len(value) > 120 {
		return ""
	}
	for _, r := range value {
		switch {
		case r >= 'a' && r <= 'z', r >= 'A' && r <= 'Z', r >= '0' && r <= '9':
		case r == '/' || r == '.' || r == '_' || r == '-' || r == ':' || r == '@':
		default:
			return ""
		}
	}
	return value
}

func (s *Server) nvidiaReady() bool {
	if strings.TrimSpace(s.cfg.NvidiaAPIKey) == "" {
		return false
	}
	_, err := s.nvidiaEndpoint()
	return err == nil
}

func (s *Server) nvidiaModel() string {
	model := strings.TrimSpace(s.cfg.NvidiaModel)
	if model == "" || len(model) > 120 {
		return defaultChatModel
	}
	for _, r := range model {
		switch {
		case r >= 'a' && r <= 'z', r >= 'A' && r <= 'Z', r >= '0' && r <= '9':
		case r == '/' || r == '.' || r == '_' || r == '-' || r == ':' || r == '@':
		default:
			return defaultChatModel
		}
	}
	return model
}

func (s *Server) nvidiaEndpoint() (string, error) {
	return chatEndpoint(s.cfg.NvidiaAPIBase, "NVIDIA")
}

// completionEndpoint choisit l’URL selon le moteur : Workers AI expose
// /accounts/<compte>/ai/run/<modèle>, les autres suivent l’API OpenAI.
func (s *Server) completionEndpoint(provider *chatProvider) (string, error) {
	if provider.id == "cloudflare" {
		return workersAIEndpoint(s.cfg.CloudflareAIBase, s.cfg.CloudflareAccountID, provider.model)
	}
	return chatEndpoint(provider.baseURL, provider.label)
}

// workersAIEndpoint construit l’URL de l’API REST Workers AI. Le modèle
// contient des barres obliques (« @cf/meta/llama… ») : chaque segment est
// échappé séparément pour rester un chemin valide.
func workersAIEndpoint(rawBase, accountID, model string) (string, error) {
	if strings.TrimSpace(accountID) == "" {
		return "", fmt.Errorf("CLOUDFLARE_ACCOUNT_ID manquant")
	}
	model = strings.Trim(strings.TrimSpace(model), "/")
	if model == "" {
		return "", fmt.Errorf("modèle Cloudflare manquant")
	}
	base := strings.TrimRight(strings.TrimSpace(rawBase), "/")
	if base == "" {
		base = "https://api.cloudflare.com/client/v4"
	}
	segments := strings.Split(model, "/")
	for i, segment := range segments {
		segments[i] = url.PathEscape(strings.TrimSpace(segment))
	}
	target := base + "/accounts/" + url.PathEscape(strings.TrimSpace(accountID)) + "/ai/run/" + strings.Join(segments, "/")
	request, err := http.NewRequest(http.MethodGet, target, nil)
	if err != nil || request.URL == nil || request.URL.Host == "" {
		return "", fmt.Errorf("origine Cloudflare invalide")
	}
	// Même règle que les autres moteurs : HTTPS, sauf en boucle locale
	// (serveur de test, proxy sur la machine).
	switch request.URL.Scheme {
	case "https":
	case "http":
		host := request.URL.Hostname()
		if host != "localhost" && !strings.HasPrefix(host, "127.") {
			return "", fmt.Errorf("CLOUDFLARE_API_BASE doit être en HTTPS")
		}
	default:
		return "", fmt.Errorf("origine Cloudflare invalide")
	}
	return request.URL.String(), nil
}

func chatEndpoint(rawBase, label string) (string, error) {
	base := strings.TrimRight(strings.TrimSpace(rawBase), "/")
	if base == "" {
		base = "https://integrate.api.nvidia.com/v1"
	}
	if strings.HasSuffix(base, "/chat/completions") {
		base = strings.TrimSuffix(base, "/chat/completions")
	}
	parsed, err := http.NewRequest(http.MethodGet, base, nil)
	if err != nil || parsed.URL == nil || parsed.URL.Host == "" {
		return "", fmt.Errorf("origine %s invalide", label)
	}
	switch parsed.URL.Scheme {
	case "https":
	case "http":
		host := parsed.URL.Hostname()
		if host != "localhost" && host != "127.0.0.1" && !strings.HasPrefix(host, "127.") {
			return "", fmt.Errorf("%s_API_BASE doit être en HTTPS", strings.ToUpper(label))
		}
	default:
		return "", fmt.Errorf("origine %s invalide", label)
	}
	return strings.TrimRight(parsed.URL.String(), "/") + "/chat/completions", nil
}

func (s *Server) indexLabel() string {
	_, _, state := s.cache.Index()
	switch state {
	case "fresh":
		return "ready"
	case "stale":
		return "stale"
	default:
		return "cold"
	}
}

func (s *Server) chatClientKey(r *http.Request) string {
	remote := remoteHost(r.RemoteAddr)
	if s.cfg.ChatTrustProxy || remoteIsPrivate(remote) {
		for _, header := range []string{"X-Enise-Client", "CF-Connecting-IP"} {
			if ip := net.ParseIP(strings.TrimSpace(r.Header.Get(header))); ip != nil {
				return ip.String()
			}
		}
	}
	if remote == "" {
		return "unknown"
	}
	return remote
}

func remoteHost(remote string) string {
	host, _, err := net.SplitHostPort(remote)
	if err != nil {
		return remote
	}
	return host
}

func remoteIsPrivate(host string) bool {
	if host == "localhost" {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && (ip.IsLoopback() || ip.IsPrivate())
}

func sanitizeHistory(turns []chatTurn, message string) []chatTurn {
	if len(turns) > 8 {
		turns = turns[len(turns)-8:]
	}
	out := make([]chatTurn, 0, len(turns))
	for _, turn := range turns {
		if turn.Role != "user" && turn.Role != "assistant" {
			continue
		}
		content := strings.TrimSpace(turn.Content)
		if content == "" {
			continue
		}
		out = append(out, chatTurn{Role: turn.Role, Content: chat.Clip(content, 1000)})
	}
	message = strings.TrimSpace(message)
	if len(out) > 0 && out[len(out)-1].Role == "user" && out[len(out)-1].Content == message {
		out = out[:len(out)-1]
	}
	return out
}

func localAnswer(hits []chat.Hit, note string) string {
	if len(hits) == 0 {
		return "Je n’ai pas trouvé de document qui corresponde. Essaie avec le nom d’un cours, une année (3A, 4A, 5A) ou TOEIC."
	}
	top := hits[0]
	var b strings.Builder
	fmt.Fprintf(&b, "## Recommandation\nOuvre **%s** (`%s`). %s\n\n", top.Name, top.Path, top.Reason)
	b.WriteString("## Résumé\n")
	if top.Excerpt != "" {
		b.WriteString(excerptSentences(top.Excerpt, 4, 700))
	} else if top.Type == "directory" {
		b.WriteString("C’est un dossier, sans texte à résumer. Ouvre-le pour parcourir les fichiers.")
	} else {
		b.WriteString("Le texte de ce fichier n’a pas pu être extrait (PDF scanné, format fermé ou fichier trop lourd). Ouvre-le pour le lire : je n’invente pas son contenu.")
	}
	b.WriteString("\n\n## Points clés\n")
	points := keyPoints(top.Excerpt, 5)
	if len(points) == 0 {
		b.WriteString("- Lecture automatique indisponible pour ce fichier\n")
	} else {
		for _, point := range points {
			b.WriteString("- ")
			b.WriteString(point)
			b.WriteByte('\n')
		}
	}
	b.WriteString("\n## À ouvrir\n`")
	b.WriteString(top.Path)
	b.WriteString("`\n")
	if note != "" {
		b.WriteString("\n")
		b.WriteString(note)
		b.WriteByte('\n')
	}
	return b.String()
}

var boldHeading = regexp.MustCompile(`^\s*\*\*([^*]{2,48})\*\*\s*:?\s*$`)

// normalizeHeadings transforme les titres en gras (« **Résumé** ») en titres
// markdown. Beaucoup de modèles n’écrivent jamais les dièses : sans ça, la
// réponse arrive d’un seul bloc, sans structure exploitable.
func normalizeHeadings(answer string) string {
	lines := strings.Split(answer, "\n")
	for i, line := range lines {
		match := boldHeading.FindStringSubmatch(line)
		if match == nil {
			continue
		}
		title := strings.TrimSpace(match[1])
		if title == "" {
			continue
		}
		lines[i] = "## " + title
	}
	return strings.Join(lines, "\n")
}

func ensureStructure(answer string, hits []chat.Hit) string {
	answer = normalizeHeadings(strings.TrimSpace(answer))
	if answer == "" {
		return localAnswer(hits, "")
	}
	if strings.Contains(answer, "## ") {
		return answer
	}
	var b strings.Builder
	b.WriteString("## Réponse\n")
	b.WriteString(answer)
	if len(hits) > 0 {
		b.WriteString("\n\n## À ouvrir\n`")
		b.WriteString(hits[0].Path)
		b.WriteString("`\n")
	}
	return b.String()
}

func excerptSentences(excerpt string, count, limit int) string {
	parts := splitSentences(excerpt)
	if len(parts) == 0 {
		return chat.Clip(excerpt, limit)
	}
	if len(parts) > count {
		parts = parts[:count]
	}
	return chat.Clip(strings.Join(parts, " "), limit)
}

func keyPoints(excerpt string, count int) []string {
	parts := splitSentences(excerpt)
	points := make([]string, 0, count)
	for _, part := range parts {
		if len([]rune(part)) < 40 {
			continue
		}
		points = append(points, chat.Clip(part, 180))
		if len(points) == count {
			break
		}
	}
	if len(points) == 0 && strings.TrimSpace(excerpt) != "" {
		return []string{chat.Clip(strings.TrimSpace(excerpt), 180)}
	}
	return points
}

func splitSentences(excerpt string) []string {
	excerpt = strings.TrimSpace(excerpt)
	if excerpt == "" {
		return nil
	}
	var parts []string
	var current strings.Builder
	for _, r := range excerpt {
		current.WriteRune(r)
		if r == '.' || r == '!' || r == '?' || r == '…' {
			if text := strings.TrimSpace(current.String()); text != "" {
				parts = append(parts, text)
			}
			current.Reset()
		}
	}
	if text := strings.TrimSpace(current.String()); text != "" {
		parts = append(parts, text)
	}
	return parts
}

func (s *Server) downloadChatPrefix(ctx context.Context, filePath string, maxBytes int64) ([]byte, error) {
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, catalog.BuildHfFileURL(s.cfg.HFOrigin, s.cfg.BucketID, filePath), nil)
	if err != nil {
		return nil, err
	}
	request.Header = s.hfHeaders("*/*")
	response, err := s.do(request)
	if err != nil {
		return nil, err
	}
	defer response.Body.Close()
	if response.StatusCode == http.StatusNotFound {
		return nil, catalog.Error(http.StatusNotFound, "Document introuvable.")
	}
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		return nil, catalog.Error(http.StatusBadGateway, "Lecture du document impossible.")
	}
	payload, err := io.ReadAll(io.LimitReader(response.Body, maxBytes))
	if err != nil {
		return nil, err
	}
	if len(payload) == 0 {
		return nil, catalog.Error(http.StatusUnprocessableEntity, "Document vide.")
	}
	return payload, nil
}

func promoteMentioned(answer string, hits []chat.Hit) []chat.Hit {
	if len(hits) < 2 || answer == "" {
		return hits
	}
	folded := strings.ToLower(answer)
	best := -1
	pos := len(folded) + 1
	for i, hit := range hits {
		for _, needle := range []string{strings.ToLower(hit.Path), strings.ToLower(hit.Name)} {
			if needle == "" {
				continue
			}
			at := strings.Index(folded, needle)
			if at >= 0 && at < pos {
				pos = at
				best = i
			}
		}
	}
	if best <= 0 {
		return hits
	}
	promoted := make([]chat.Hit, 0, len(hits))
	promoted = append(promoted, hits[best])
	promoted = append(promoted, hits[:best]...)
	return append(promoted, hits[best+1:]...)
}

func publicHits(hits []chat.Hit) []chat.Hit {
	if hits == nil {
		return []chat.Hit{}
	}
	out := make([]chat.Hit, len(hits))
	for i, hit := range hits {
		hit.Excerpt = chat.Clip(hit.Excerpt, chatCardRunes)
		out[i] = hit
	}
	return out
}

func anyRead(hits []chat.Hit) bool {
	for _, hit := range hits {
		if hit.Read {
			return true
		}
	}
	return false
}

func writeSSE(w http.ResponseWriter, event string, payload any) error {
	body, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	if _, err := fmt.Fprintf(w, "event: %s\ndata: %s\n\n", event, body); err != nil {
		return err
	}
	if flusher, ok := w.(http.Flusher); ok {
		flusher.Flush()
	}
	return nil
}
