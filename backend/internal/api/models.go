package api

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"
)

// chatModel is one entry of a provider model picker. Reasoning marks the
// models that think before writing: they get a larger token budget and their
// thinking is framed so room remains for the visible answer.
type chatModel struct {
	ID        string
	Label     string
	Reasoning bool
}

// fallbackChatModelCatalog is the static safety net. The live provider lists
// are merged over it (see listChatModels), so the picker keeps working when a
// provider list is unreachable, and models stay selectable offline.
var fallbackChatModelCatalog = map[string][]chatModel{
	"cloudflare": {
		{ID: "@cf/meta/llama-3.3-70b-instruct-fp8-fast", Label: "Llama 3.3 70B (rapide)"},
		{ID: "@cf/meta/llama-4-scout-17b-16e-instruct", Label: "Llama 4 Scout"},
		{ID: "@cf/meta/llama-3.1-8b-instruct-fast", Label: "Llama 3.1 8B (économe)"},
		{ID: "@cf/nvidia/nemotron-3-120b-a12b", Label: "Nemotron 3 Super", Reasoning: true},
		{ID: "@cf/zai-org/glm-4.7-flash", Label: "GLM-4.7 Flash", Reasoning: true},
		{ID: "@cf/deepseek-ai/deepseek-r1-distill-qwen-32b", Label: "DeepSeek R1 32B", Reasoning: true},
	},
	"openrouter": {
		{ID: "openai/gpt-oss-120b:free", Label: "GPT-OSS 120B", Reasoning: true},
		{ID: "nvidia/nemotron-3-ultra-550b-a55b:free", Label: "Nemotron 3 Ultra", Reasoning: true},
		{ID: "nvidia/nemotron-3-super-120b-a12b:free", Label: "Nemotron 3 Super", Reasoning: true},
		{ID: "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free", Label: "Nemotron Nano Omni", Reasoning: true},
		{ID: "poolside/laguna-m.1:free", Label: "Laguna M.1", Reasoning: true},
		{ID: "cohere/north-mini-code:free", Label: "North Mini Code", Reasoning: true},
	},
	"nvidia": {
		{ID: "nvidia/nemotron-3-ultra-550b-a55b", Label: "Nemotron 3 Ultra", Reasoning: true},
		{ID: "nvidia/nemotron-3-super-120b-a12b", Label: "Nemotron 3 Super", Reasoning: true},
		{ID: "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning", Label: "Nemotron Nano Omni", Reasoning: true},
		{ID: "openai/gpt-oss-120b", Label: "GPT-OSS 120B", Reasoning: true},
		{ID: "deepseek-ai/deepseek-v4-pro", Label: "DeepSeek V4 Pro", Reasoning: true},
		{ID: "z-ai/glm-5.1", Label: "GLM-5.1", Reasoning: true},
	},
	"opencode": {
		{ID: "nemotron-3-ultra-free", Label: "Nemotron 3 Ultra", Reasoning: true},
		{ID: "nemotron-3.5-lightning-free", Label: "Nemotron 3.5 Lightning", Reasoning: true},
		{ID: "deepseek-v4-flash-free", Label: "DeepSeek V4 Flash", Reasoning: true},
		{ID: "mimo-v2.5-free", Label: "MiMo-V2.5", Reasoning: true},
		{ID: "minimax-m2.5-free", Label: "MiniMax M2.5", Reasoning: true},
		{ID: "big-pickle", Label: "Big Pickle", Reasoning: true},
	},
}

const (
	chatModelsFetchTimeout  = 8 * time.Second
	chatModelsCacheTTL      = 6 * time.Hour
	chatModelsLiveCap       = 40
	chatModelsResponseLimit = 8 << 20
	chatModelsLabelMaxRunes = 60
	cloudflareModelsPerPage = 50
)

// Live list endpoints. Package-level variables (not config) so tests can
// point them at an httptest upstream without touching a Server field.
var (
	openRouterModelsURL         = "https://openrouter.ai/api/v1/models"
	cloudflareModelsURLTemplate = "https://api.cloudflare.com/client/v4/accounts/%s/ai/models/search?per_page=50"
)

// chatModelListCache keeps the merged catalog in memory. The key is the pair
// of live endpoints actually used, so overriding an endpoint (tests) or
// changing the Cloudflare account never serves another server's list. A
// fully failed refresh is not cached: the next status call retries instead
// of pinning the static fallback for six hours.
type chatModelListCache struct {
	mu        sync.Mutex
	key       string
	fetchedAt time.Time
	models    map[string][]chatModel
}

var liveChatModelsCache = &chatModelListCache{}

func resetLiveChatModelsCache() {
	liveChatModelsCache.mu.Lock()
	defer liveChatModelsCache.mu.Unlock()
	liveChatModelsCache.key = ""
	liveChatModelsCache.fetchedAt = time.Time{}
	liveChatModelsCache.models = nil
}

// listChatModels merges the live provider lists over the static fallback:
// static entries first (stable picker order), live extras appended, no
// duplicate IDs. OpenRouter's public list needs no key; Cloudflare's search
// is only queried when a token and an account ID are configured.
func (s *Server) listChatModels(ctx context.Context) map[string][]chatModel {
	if ctx == nil {
		ctx = context.Background()
	}
	var cloudflareURL string
	if s != nil {
		cloudflareURL = s.cloudflareModelsURL()
	}
	cacheKey := openRouterModelsURL + "\n" + cloudflareURL

	liveChatModelsCache.mu.Lock()
	if liveChatModelsCache.key == cacheKey && liveChatModelsCache.models != nil &&
		!liveChatModelsCache.fetchedAt.IsZero() &&
		time.Since(liveChatModelsCache.fetchedAt) < chatModelsCacheTTL {
		models := liveChatModelsCache.models
		liveChatModelsCache.mu.Unlock()
		return models
	}
	liveChatModelsCache.mu.Unlock()

	merged := make(map[string][]chatModel, len(fallbackChatModelCatalog))
	if s == nil {
		for providerID, staticModels := range fallbackChatModelCatalog {
			merged[providerID] = mergeChatModels(staticModels, nil)
		}
		return merged
	}

	var wg sync.WaitGroup
	var openRouterModels, cloudflareModels []chatModel
	var openRouterOK, cloudflareOK bool
	wg.Add(1)
	go func() {
		defer wg.Done()
		openRouterModels, openRouterOK = s.fetchOpenRouterFreeModels(ctx)
	}()
	if cloudflareURL != "" {
		wg.Add(1)
		go func() {
			defer wg.Done()
			cloudflareModels, cloudflareOK = s.fetchCloudflareModels(ctx, cloudflareURL)
		}()
	}
	wg.Wait()

	liveByProvider := map[string][]chatModel{
		"openrouter": openRouterModels,
		"cloudflare": cloudflareModels,
	}
	for providerID, staticModels := range fallbackChatModelCatalog {
		merged[providerID] = mergeChatModels(staticModels, liveByProvider[providerID])
	}

	if openRouterOK || cloudflareOK {
		liveChatModelsCache.mu.Lock()
		liveChatModelsCache.key = cacheKey
		liveChatModelsCache.fetchedAt = time.Now()
		liveChatModelsCache.models = merged
		liveChatModelsCache.mu.Unlock()
	}
	return merged
}

// mergeChatModels appends live entries after the static ones, deduplicated
// by model ID (the static label/reasoning wins for shared IDs).
func mergeChatModels(staticModels, liveModels []chatModel) []chatModel {
	merged := make([]chatModel, 0, len(staticModels)+len(liveModels))
	seen := make(map[string]struct{}, len(staticModels)+len(liveModels))
	for _, model := range staticModels {
		if model.ID == "" {
			continue
		}
		if _, dup := seen[model.ID]; dup {
			continue
		}
		seen[model.ID] = struct{}{}
		merged = append(merged, model)
	}
	for _, model := range liveModels {
		if model.ID == "" {
			continue
		}
		if _, dup := seen[model.ID]; dup {
			continue
		}
		seen[model.ID] = struct{}{}
		merged = append(merged, model)
	}
	return merged
}

func (s *Server) cloudflareModelsURL() string {
	if strings.TrimSpace(s.cfg.CloudflareAIToken) == "" || strings.TrimSpace(s.cfg.CloudflareAccountID) == "" {
		return ""
	}
	return fmt.Sprintf(cloudflareModelsURLTemplate, url.PathEscape(strings.TrimSpace(s.cfg.CloudflareAccountID)))
}

// fetchOpenRouterFreeModels reads OpenRouter's public model list and keeps
// only the models priced at exactly zero for prompt and completion. Any
// failure returns ok=false so the caller falls back to the static list.
func (s *Server) fetchOpenRouterFreeModels(ctx context.Context) ([]chatModel, bool) {
	payload, ok := s.getChatModelList(ctx, openRouterModelsURL, "")
	if !ok {
		return nil, false
	}
	var decoded struct {
		Data []struct {
			ID      string `json:"id"`
			Name    string `json:"name"`
			Pricing struct {
				Prompt     json.RawMessage `json:"prompt"`
				Completion json.RawMessage `json:"completion"`
			} `json:"pricing"`
		} `json:"data"`
	}
	if err := json.Unmarshal(payload, &decoded); err != nil {
		return nil, false
	}
	models := make([]chatModel, 0, chatModelsLiveCap)
	for _, entry := range decoded.Data {
		id := strings.TrimSpace(entry.ID)
		if id == "" || !priceIsZero(entry.Pricing.Prompt) || !priceIsZero(entry.Pricing.Completion) {
			continue
		}
		label := trimModelLabel(entry.Name)
		if label == "" {
			label = trimModelLabel(id)
		}
		lowerID := strings.ToLower(id)
		lowerName := strings.ToLower(entry.Name)
		models = append(models, chatModel{
			ID:        id,
			Label:     label,
			Reasoning: strings.Contains(lowerID, "reasoning") || strings.Contains(lowerName, "reasoning"),
		})
		if len(models) >= chatModelsLiveCap {
			break
		}
	}
	return models, true
}

var cloudflareExcludedModelHints = []string{"embed", "bge", "stable-diffusion", "whisper", "llama-guard"}

// fetchCloudflareModels reads the Workers AI model search and keeps the
// text-generation models: names under @cf/ without embedding, image, audio
// or guard models, which cannot answer a chat prompt.
func (s *Server) fetchCloudflareModels(ctx context.Context, target string) ([]chatModel, bool) {
	payload, ok := s.getChatModelList(ctx, target, strings.TrimSpace(s.cfg.CloudflareAIToken))
	if !ok {
		return nil, false
	}
	var decoded struct {
		Success bool `json:"success"`
		Result  []struct {
			Name  string `json:"name"`
			Label string `json:"label"`
		} `json:"result"`
	}
	if err := json.Unmarshal(payload, &decoded); err != nil || !decoded.Success {
		return nil, false
	}
	models := make([]chatModel, 0, chatModelsLiveCap)
	for _, entry := range decoded.Result {
		id := strings.TrimSpace(entry.Name)
		if !strings.Contains(id, "@cf/") {
			continue
		}
		lowerID := strings.ToLower(id)
		excluded := false
		for _, hint := range cloudflareExcludedModelHints {
			if strings.Contains(lowerID, hint) {
				excluded = true
				break
			}
		}
		if excluded {
			continue
		}
		label := trimModelLabel(entry.Label)
		if label == "" {
			label = trimModelLabel(id[strings.Index(id, "@cf/")+len("@cf/"):])
		}
		models = append(models, chatModel{
			ID:        id,
			Label:     label,
			Reasoning: strings.Contains(lowerID, "reasoning") || strings.Contains(lowerID, "r1"),
		})
		if len(models) >= chatModelsLiveCap {
			break
		}
	}
	return models, true
}

// getChatModelList performs one bounded GET for a live model list. bearer is
// empty for public endpoints (OpenRouter).
func (s *Server) getChatModelList(ctx context.Context, target, bearer string) ([]byte, bool) {
	ctx, cancel := context.WithTimeout(ctx, chatModelsFetchTimeout)
	defer cancel()
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, target, nil)
	if err != nil {
		return nil, false
	}
	request.Header.Set("Accept", "application/json")
	request.Header.Set("User-Agent", "enise-docs-go")
	if bearer != "" {
		request.Header.Set("Authorization", "Bearer "+bearer)
	}
	var response *http.Response
	if s.client != nil {
		response, err = s.do(request)
	} else {
		response, err = http.DefaultClient.Do(request)
	}
	if err != nil {
		return nil, false
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return nil, false
	}
	payload, err := io.ReadAll(io.LimitReader(response.Body, chatModelsResponseLimit))
	if err != nil {
		return nil, false
	}
	return payload, true
}

// priceIsZero accepts the string form OpenRouter returns ("0") and, out of
// tolerance, a numeric zero.
func priceIsZero(raw json.RawMessage) bool {
	value := strings.TrimSpace(string(raw))
	if len(value) == 0 {
		return false
	}
	if value[0] == '"' {
		var text string
		if err := json.Unmarshal(raw, &text); err != nil {
			return false
		}
		value = strings.TrimSpace(text)
	}
	if value == "" {
		return false
	}
	number, err := strconv.ParseFloat(value, 64)
	return err == nil && number == 0
}

func trimModelLabel(value string) string {
	value = strings.TrimSpace(value)
	runes := []rune(value)
	if len(runes) > chatModelsLabelMaxRunes {
		runes = runes[:chatModelsLabelMaxRunes]
	}
	return strings.TrimSpace(string(runes))
}

func (s *Server) chatProviders(ctx context.Context) []map[string]any {
	catalog := s.listChatModels(ctx)
	ready := func(values ...string) bool {
		for _, value := range values {
			if strings.TrimSpace(value) == "" {
				return false
			}
		}
		return true
	}
	definitions := []struct {
		id      string
		label   string
		model   string
		enabled bool
	}{
		// Workers AI exige le jeton ET l’identifiant de compte.
		{"cloudflare", "Cloudflare", s.cfg.CloudflareAIModel, ready(s.cfg.CloudflareAIToken, s.cfg.CloudflareAccountID)},
		{"openrouter", "OpenRouter", s.cfg.OpenRouterModel, ready(s.cfg.OpenRouterAPIKey)},
		{"nvidia", "NVIDIA", s.cfg.NvidiaModel, ready(s.cfg.NvidiaAPIKey)},
		{"opencode", "OpenCode", s.cfg.OpenCodeModel, ready(s.cfg.OpenCodeAPIKey)},
	}
	out := make([]map[string]any, 0, len(definitions))
	for _, definition := range definitions {
		models := make([]map[string]any, 0, len(catalog[definition.id]))
		for _, model := range catalog[definition.id] {
			models = append(models, map[string]any{
				"id":        model.ID,
				"label":     model.Label,
				"free":      true,
				"reasoning": model.Reasoning,
			})
		}
		out = append(out, map[string]any{
			"id":      definition.id,
			"label":   definition.label,
			"model":   definition.model,
			"enabled": definition.enabled,
			"models":  models,
		})
	}
	return out
}

// modelIsReasoning dit si le modèle choisi réfléchit avant de répondre. La
// liste statique tranche pour les entrées connues ; pour un modèle découvert
// en direct, le nom suffit (« reasoning », « r1 ») à ouvrir le budget large.
func modelIsReasoning(providerID, model string) bool {
	for _, entry := range fallbackChatModelCatalog[providerID] {
		if entry.ID == model {
			return entry.Reasoning
		}
	}
	lower := strings.ToLower(model)
	return strings.Contains(lower, "reasoning") || strings.Contains(lower, "r1")
}
