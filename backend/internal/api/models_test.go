package api

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"enise-docs/backend/internal/config"
)

// useLiveModelUpstreams points the live catalog endpoints at a test upstream
// and clears the shared cache, so each test starts from an empty cache and
// leaves no trace behind for the rest of the suite.
func useLiveModelUpstreams(t *testing.T, openRouterURL, cloudflareTemplate string) {
	t.Helper()
	oldOpenRouter, oldCloudflare := openRouterModelsURL, cloudflareModelsURLTemplate
	openRouterModelsURL, cloudflareModelsURLTemplate = openRouterURL, cloudflareTemplate
	resetLiveChatModelsCache()
	t.Cleanup(func() {
		openRouterModelsURL, cloudflareModelsURLTemplate = oldOpenRouter, oldCloudflare
		resetLiveChatModelsCache()
	})
}

func openRouterPayload(entries []map[string]any) []byte {
	payload, _ := json.Marshal(map[string]any{"data": entries})
	return payload
}

func freeEntry(id, name string) map[string]any {
	return map[string]any{"id": id, "name": name, "pricing": map[string]any{"prompt": "0", "completion": "0"}}
}

func assertStaticCatalog(t *testing.T, models map[string][]chatModel) {
	t.Helper()
	for providerID, staticModels := range fallbackChatModelCatalog {
		live := models[providerID]
		if len(live) != len(staticModels) {
			t.Fatalf("%s: %d modèles, repli statique = %d", providerID, len(live), len(staticModels))
		}
		for i, model := range live {
			if model.ID != staticModels[i].ID || model.Label != staticModels[i].Label {
				t.Errorf("%s[%d] = %+v, statique = %+v", providerID, i, model, staticModels[i])
			}
		}
	}
}

func TestListChatModelsFallsBackToStaticOnNetworkError(t *testing.T) {
	useLiveModelUpstreams(t, "http://127.0.0.1:1/api/v1/models", cloudflareModelsURLTemplate)
	server := New(config.Config{BucketID: "ktongue/ENISE-SITE", HFOrigin: "http://127.0.0.1:1"})

	models := server.listChatModels(context.Background())
	assertStaticCatalog(t, models)
}

func TestListChatModelsMergesLiveOpenRouterFreeModels(t *testing.T) {
	entries := []map[string]any{
		// Already in the static list: must be deduplicated, static label wins.
		freeEntry("openai/gpt-oss-120b:free", "GPT-OSS live doublon"),
		// Paid on one side: excluded.
		{"id": "vendor/paid", "name": "Paid Model", "pricing": map[string]any{"prompt": "0.0001", "completion": "0"}},
		freeEntry("vendor/thinker", "Thinker Reasoning XL"),
		freeEntry("vendor/x-reasoning-y", "Plain Name"),
		freeEntry("vendor/long", strings.Repeat("L", 80)),
	}
	for i := 0; i < 50; i++ {
		entries = append(entries, freeEntry(fmt.Sprintf("vendor/filler-%02d", i), fmt.Sprintf("Filler %02d", i)))
	}
	payload := openRouterPayload(entries)
	var hits atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		if r.URL.Path != "/api/v1/models" {
			t.Errorf("chemin OpenRouter = %q", r.URL.Path)
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write(payload)
	}))
	t.Cleanup(upstream.Close)
	useLiveModelUpstreams(t, upstream.URL+"/api/v1/models", cloudflareModelsURLTemplate)

	server := New(config.Config{BucketID: "ktongue/ENISE-SITE", HFOrigin: "http://127.0.0.1:1"})
	models := server.listChatModels(context.Background())["openrouter"]

	static := fallbackChatModelCatalog["openrouter"]
	// The live list is capped at chatModelsLiveCap entries, duplicate of a
	// static entry included; merging deduplicates it, hence cap-1 appended.
	if len(models) != len(static)+chatModelsLiveCap-1 {
		t.Fatalf("openrouter: %d modèles, attendu statiques %d + %d directs uniques", len(models), len(static), chatModelsLiveCap-1)
	}
	for i, model := range static {
		if models[i].ID != model.ID || models[i].Label != model.Label {
			t.Errorf("statique[%d] = %+v, attendu %+v", i, models[i], model)
		}
	}
	extra := models[len(static):]
	if len(extra) != chatModelsLiveCap-1 {
		t.Fatalf("directs uniques ajoutés = %d, attendu %d (plafond %d moins le doublon)", len(extra), chatModelsLiveCap-1, chatModelsLiveCap)
	}
	if extra[0].ID != "vendor/thinker" || !extra[0].Reasoning {
		t.Errorf("raisonnement par le nom = %+v", extra[0])
	}
	if extra[1].ID != "vendor/x-reasoning-y" || !extra[1].Reasoning {
		t.Errorf("raisonnement par l’id = %+v", extra[1])
	}
	if extra[2].ID != "vendor/long" || len([]rune(extra[2].Label)) != 60 {
		t.Errorf("libellé tronqué à 60 runes = %+v (%d runes)", extra[2], len([]rune(extra[2].Label)))
	}
	seen := map[string]struct{}{}
	for _, model := range models {
		if model.ID == "vendor/paid" {
			t.Errorf("modèle payant conservé: %+v", model)
		}
		if _, dup := seen[model.ID]; dup {
			t.Errorf("id en double: %q", model.ID)
		}
		seen[model.ID] = struct{}{}
	}
	if hits.Load() != 1 {
		t.Errorf("requêtes OpenRouter = %d, attendu 1", hits.Load())
	}
}

func TestListChatModelsMergesLiveCloudflareModels(t *testing.T) {
	var auth, path string
	cfPayload, _ := json.Marshal(map[string]any{
		"success": true,
		"result": []map[string]any{
			{"name": "@cf/meta/llama-3.3-70b-instruct-fp8-fast", "label": "Doublon en direct"},
			{"name": "@cf/vendor/new-r1-model"},
			{"name": "@cf/meta/new-model", "label": "Nouveau Modèle"},
			{"name": "@cf/baai/bge-small-en-v1.5"},
			{"name": "@cf/vendor/embedder"},
			{"name": "@cf/openai/whisper"},
			{"name": "@cf/stabilityai/stable-diffusion-xl"},
			{"name": "@cf/meta/llama-guard-3-8b"},
			{"name": "other/model"},
		},
	})
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if strings.Contains(r.URL.Path, "/ai/models/search") {
			auth = r.Header.Get("Authorization")
			path = r.URL.Path
			_, _ = w.Write(cfPayload)
			return
		}
		_, _ = w.Write([]byte(`{"data":[]}`))
	}))
	t.Cleanup(upstream.Close)
	useLiveModelUpstreams(t, upstream.URL+"/api/v1/models", upstream.URL+"/accounts/%s/ai/models/search?per_page=50")

	server := New(config.Config{
		BucketID:            "ktongue/ENISE-SITE",
		HFOrigin:            "http://127.0.0.1:1",
		CloudflareAccountID: "acc_123",
		CloudflareAIToken:   "cf-test-token",
		CloudflareAIModel:   "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
	})
	models := server.listChatModels(context.Background())["cloudflare"]

	if auth != "Bearer cf-test-token" {
		t.Errorf("en-tête Cloudflare = %q", auth)
	}
	if path != "/accounts/acc_123/ai/models/search" {
		t.Errorf("chemin Cloudflare = %q", path)
	}
	static := fallbackChatModelCatalog["cloudflare"]
	if len(models) != len(static)+2 {
		t.Fatalf("cloudflare: %d modèles, attendu statiques %d + 2 directs: %+v", len(models), len(static), models)
	}
	extra := models[len(static):]
	if extra[0].ID != "@cf/vendor/new-r1-model" || extra[0].Label != "vendor/new-r1-model" || !extra[0].Reasoning {
		t.Errorf("modèle r1 en direct = %+v", extra[0])
	}
	if extra[1].ID != "@cf/meta/new-model" || extra[1].Label != "Nouveau Modèle" || extra[1].Reasoning {
		t.Errorf("modèle avec libellé fourni = %+v", extra[1])
	}
	for _, model := range models {
		for _, hint := range []string{"bge", "embed", "whisper", "stable-diffusion", "llama-guard", "other/model"} {
			if strings.Contains(model.ID, hint) {
				t.Errorf("modèle non textuel conservé: %q", model.ID)
			}
		}
	}
}

func TestListChatModelsCachesLiveLists(t *testing.T) {
	var openRouterHits, cloudflareHits atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.Contains(r.URL.Path, "/ai/models/search") {
			cloudflareHits.Add(1)
		} else {
			openRouterHits.Add(1)
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write(openRouterPayload([]map[string]any{freeEntry("vendor/cached", "Cached")}))
	}))
	t.Cleanup(upstream.Close)
	useLiveModelUpstreams(t, upstream.URL+"/api/v1/models", upstream.URL+"/accounts/%s/ai/models/search?per_page=50")

	// Sans jeton Cloudflare configuré, aucun appel Cloudflare n’est fait.
	server := New(config.Config{BucketID: "ktongue/ENISE-SITE", HFOrigin: "http://127.0.0.1:1"})
	first := server.listChatModels(context.Background())
	second := server.listChatModels(context.Background())

	if openRouterHits.Load() != 1 {
		t.Errorf("requêtes OpenRouter = %d après deux appels, attendu 1 (cache)", openRouterHits.Load())
	}
	if cloudflareHits.Load() != 0 {
		t.Errorf("requêtes Cloudflare = %d sans jeton configuré", cloudflareHits.Load())
	}
	found := false
	for _, model := range second["openrouter"] {
		if model.ID == "vendor/cached" {
			found = true
		}
	}
	if !found || len(first["openrouter"]) != len(second["openrouter"]) {
		t.Errorf("second appel sans le modèle en cache: %v", second["openrouter"])
	}
}

func TestListChatModelsDoesNotCacheFailures(t *testing.T) {
	var hits atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		w.WriteHeader(http.StatusInternalServerError)
	}))
	t.Cleanup(upstream.Close)
	useLiveModelUpstreams(t, upstream.URL+"/api/v1/models", cloudflareModelsURLTemplate)

	server := New(config.Config{BucketID: "ktongue/ENISE-SITE", HFOrigin: "http://127.0.0.1:1"})
	assertStaticCatalog(t, server.listChatModels(context.Background()))
	assertStaticCatalog(t, server.listChatModels(context.Background()))
	if hits.Load() != 2 {
		t.Errorf("requêtes après échec = %d, attendu 2 (échec non mis en cache)", hits.Load())
	}
}

func TestChatStatusListsLiveModels(t *testing.T) {
	payload := openRouterPayload([]map[string]any{freeEntry("vendor/status-free", "Status Free")})
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write(payload)
	}))
	t.Cleanup(upstream.Close)
	useLiveModelUpstreams(t, upstream.URL+"/api/v1/models", cloudflareModelsURLTemplate)

	server := New(config.Config{BucketID: "ktongue/ENISE-SITE", HFOrigin: "http://127.0.0.1:1"})
	response := httptest.NewRecorder()
	server.ServeHTTP(response, httptest.NewRequest(http.MethodGet, "/api/chat/status", nil))
	if response.Code != http.StatusOK {
		t.Fatalf("statut = %d: %s", response.Code, response.Body.String())
	}
	var decoded struct {
		Providers []struct {
			ID     string `json:"id"`
			Models []struct {
				ID    string `json:"id"`
				Label string `json:"label"`
			} `json:"models"`
		} `json:"providers"`
	}
	if err := json.Unmarshal(response.Body.Bytes(), &decoded); err != nil {
		t.Fatal(err)
	}
	for _, provider := range decoded.Providers {
		if provider.ID != "openrouter" {
			continue
		}
		for _, model := range provider.Models {
			if model.ID == "vendor/status-free" {
				return
			}
		}
		t.Fatalf("modèle en direct absent du statut: %+v", provider.Models)
	}
	t.Fatalf("fournisseur openrouter absent: %+v", decoded.Providers)
}
