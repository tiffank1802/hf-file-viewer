package api

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"enise-docs/backend/internal/appwrite"
	"enise-docs/backend/internal/config"
)

func TestParseDavAuthorization(t *testing.T) {
	basic := "Basic " + base64.StdEncoding.EncodeToString([]byte("alice@enise.fr:deadbeef1234"))
	email, token := parseDavAuthorization(basic)
	if email != "alice@enise.fr" || token != "deadbeef1234" {
		t.Fatalf("unexpected basic parse: email=%q token=%q", email, token)
	}

	email, token = parseDavAuthorization("Bearer tok_xyz")
	if email != "" || token != "tok_xyz" {
		t.Fatalf("unexpected bearer parse: email=%q token=%q", email, token)
	}

	email, token = parseDavAuthorization("Basic not-valid-base64!")
	if email != "" || token != "" {
		t.Fatalf("expected empty on invalid base64, got %q %q", email, token)
	}
}

func TestDavTokenVerifyAndOverrideFlow(t *testing.T) {
	secret := strings.Repeat("a", 64)
	tokenHash := appwrite.HashDavToken(secret)
	uploaded := map[string]string{}

	mockAW := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && strings.Contains(r.URL.Path, "/tables/dav_tokens/rows"):
			if r.Header.Get("X-Appwrite-Key") != "test-key" {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			if strings.Contains(r.URL.RawQuery, tokenHash) {
				_ = json.NewEncoder(w).Encode(map[string]any{
					"rows": []map[string]any{{
						"$id":       "tokrow1",
						"userId":    "user123",
						"tokenHash": tokenHash,
						"label":     "Finder Mac",
					}},
				})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"rows": []any{}})
		case r.Method == http.MethodPatch && strings.Contains(r.URL.Path, "/tables/dav_tokens/rows/"):
			_ = json.NewEncoder(w).Encode(map[string]any{"$id": "tokrow1"})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/users/user123":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"$id":   "user123",
				"email": "alice@enise.fr",
				"name":  "Alice",
			})
		case r.Method == http.MethodGet && strings.Contains(r.URL.Path, "/tables/user_file_overrides/rows"):
			_ = json.NewEncoder(w).Encode(map[string]any{"rows": []any{}})
		case r.Method == http.MethodPost && strings.Contains(r.URL.Path, "/storage/buckets/user_files/files"):
			uploaded["last"] = "ok"
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(map[string]any{"$id": "file1"})
		case r.Method == http.MethodPost && strings.Contains(r.URL.Path, "/tables/user_file_overrides/rows"):
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"$id":      "ovr1",
				"userId":   "user123",
				"pathKey":  appwrite.PathKey("GM/cours.txt"),
				"filePath": "GM/cours.txt",
				"action":   "override",
				"size":     5,
			})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer mockAW.Close()

	srv := New(config.Config{
		AppwriteEnabled:                true,
		AppwriteEndpoint:               mockAW.URL + "/v1",
		AppwriteProjectID:              "proj123456",
		AppwriteDatabaseID:             "enise_docs",
		AppwriteProfileTable:           "profiles",
		AppwriteDavTokensTable:         "dav_tokens",
		AppwriteUserFileOverridesTable: "user_file_overrides",
		AppwriteUserFilesBucket:        "user_files",
		AppwriteAPIKey:                 "test-key",
		AppwriteFlavor:                 "tablesdb",
	})

	// Verify token endpoint
	req := httptest.NewRequest(http.MethodPost, "/api/auth/verify-dav-token", strings.NewReader(`{"email":"alice@enise.fr","token":"`+secret+`"}`))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	srv.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("verify-dav-token expected 200, got %d: %s", rec.Code, rec.Body.String())
	}

	// PUT override using Basic auth
	basic := "Basic " + base64.StdEncoding.EncodeToString([]byte("alice@enise.fr:"+secret))
	putReq := httptest.NewRequest(http.MethodPut, "/api/dav/override?path=GM/cours.txt", strings.NewReader("hello"))
	putReq.Header.Set("Authorization", basic)
	putReq.Header.Set("Content-Type", "text/plain")
	putRec := httptest.NewRecorder()
	srv.ServeHTTP(putRec, putReq)
	if putRec.Code != http.StatusCreated {
		t.Fatalf("PUT override expected 201, got %d: %s", putRec.Code, putRec.Body.String())
	}
	if uploaded["last"] != "ok" {
		t.Fatalf("expected file upload to Appwrite storage")
	}

	// Reject wrong email on verify
	badReq := httptest.NewRequest(http.MethodPost, "/api/auth/verify-dav-token", strings.NewReader(`{"email":"bob@enise.fr","token":"`+secret+`"}`))
	badReq.Header.Set("Content-Type", "application/json")
	badRec := httptest.NewRecorder()
	srv.ServeHTTP(badRec, badReq)
	if badRec.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 for mismatched email, got %d", badRec.Code)
	}
}

func TestDavTwoAccountsIsolationAndRevocation(t *testing.T) {
	aliceSecret := strings.Repeat("a", 64)
	bobSecret := strings.Repeat("b", 64)
	tokens := map[string]struct {
		rowID      string
		userID     string
		email      string
		lastUsedAt string
	}{
		appwrite.HashDavToken(aliceSecret): {rowID: "tokA", userID: "userAlice", email: "alice@enise.fr", lastUsedAt: time.Now().UTC().Format(time.RFC3339)},
		appwrite.HashDavToken(bobSecret):   {rowID: "tokB", userID: "userBob", email: "bob@enise.fr"},
	}
	overrides := []map[string]any{
		{
			"$id":           "ovrA1",
			"userId":        "userAlice",
			"pathKey":       appwrite.PathKey("GM/secret-alice.html"),
			"filePath":      "GM/secret-alice.html",
			"action":        "created",
			"storageFileId": "fileA1",
			"contentType":   "text/html",
			"size":          25,
			"etag":          "etag-a1",
		},
	}
	patchCalls := 0

	mockAW := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && strings.Contains(r.URL.Path, "/tables/dav_tokens/rows"):
			for hash, info := range tokens {
				if strings.Contains(r.URL.RawQuery, hash) {
					_ = json.NewEncoder(w).Encode(map[string]any{
						"rows": []map[string]any{{
							"$id":        info.rowID,
							"userId":     info.userID,
							"tokenHash":  hash,
							"lastUsedAt": info.lastUsedAt,
						}},
					})
					return
				}
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"rows": []any{}})
		case r.Method == http.MethodPatch && strings.Contains(r.URL.Path, "/tables/dav_tokens/rows/"):
			patchCalls++
			id := r.URL.Path[strings.LastIndex(r.URL.Path, "/")+1:]
			for hash, info := range tokens {
				if info.rowID == id {
					info.lastUsedAt = time.Now().UTC().Format(time.RFC3339)
					tokens[hash] = info
				}
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": true})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/users/userAlice":
			_ = json.NewEncoder(w).Encode(map[string]any{"$id": "userAlice", "email": "alice@enise.fr"})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/users/userBob":
			_ = json.NewEncoder(w).Encode(map[string]any{"$id": "userBob", "email": "bob@enise.fr"})
		case r.Method == http.MethodGet && strings.Contains(r.URL.Path, "/tables/user_file_overrides/rows"):
			// Strictly filter by the userId query param just like Appwrite.
			var matched []map[string]any
			for _, ovr := range overrides {
				if strings.Contains(r.URL.RawQuery, ovr["userId"].(string)) {
					matched = append(matched, ovr)
				}
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"rows": matched})
		case r.Method == http.MethodGet && strings.Contains(r.URL.Path, "/storage/buckets/user_files/files/fileA1/view"):
			w.Header().Set("Content-Type", "text/html")
			_, _ = w.Write([]byte("<script>alert(1)</script>"))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer mockAW.Close()

	srv := New(config.Config{
		AppwriteEnabled:                true,
		AppwriteEndpoint:               mockAW.URL + "/v1",
		AppwriteProjectID:              "proj123456",
		AppwriteDatabaseID:             "enise_docs",
		AppwriteProfileTable:           "profiles",
		AppwriteDavTokensTable:         "dav_tokens",
		AppwriteUserFileOverridesTable: "user_file_overrides",
		AppwriteUserFilesBucket:        "user_files",
		AppwriteAPIKey:                 "test-key",
		AppwriteFlavor:                 "tablesdb",
	})

	aliceAuth := "Basic " + base64.StdEncoding.EncodeToString([]byte("alice@enise.fr:"+aliceSecret))
	bobAuth := "Basic " + base64.StdEncoding.EncodeToString([]byte("bob@enise.fr:"+bobSecret))

	// Bob cannot list or read Alice's override.
	bobList := httptest.NewRequest(http.MethodGet, "/api/dav/overrides", nil)
	bobList.Header.Set("Authorization", bobAuth)
	bobListRec := httptest.NewRecorder()
	srv.ServeHTTP(bobListRec, bobList)
	if bobListRec.Code != http.StatusOK || strings.Contains(bobListRec.Body.String(), "secret-alice") {
		t.Fatalf("bob should not see alice override: %d %s", bobListRec.Code, bobListRec.Body.String())
	}

	bobRead := httptest.NewRequest(http.MethodGet, "/api/dav/override/content?path=GM/secret-alice.html", nil)
	bobRead.Header.Set("Authorization", bobAuth)
	bobReadRec := httptest.NewRecorder()
	srv.ServeHTTP(bobReadRec, bobRead)
	if bobReadRec.Code != http.StatusNotFound {
		t.Fatalf("bob should get 404 on alice file, got %d", bobReadRec.Code)
	}

	// Alice HEAD gets Content-Length + XSS headers.
	aliceHead := httptest.NewRequest(http.MethodHead, "/api/dav/override/content?path=GM/secret-alice.html", nil)
	aliceHead.Header.Set("Authorization", aliceAuth)
	aliceHeadRec := httptest.NewRecorder()
	srv.ServeHTTP(aliceHeadRec, aliceHead)
	if aliceHeadRec.Code != http.StatusOK || aliceHeadRec.Header().Get("Content-Length") != "25" {
		t.Fatalf("expected HEAD 200 with Content-Length 25, got %d len=%q", aliceHeadRec.Code, aliceHeadRec.Header().Get("Content-Length"))
	}
	if aliceHeadRec.Header().Get("X-Content-Type-Options") != "nosniff" || aliceHeadRec.Header().Get("Content-Security-Policy") != "sandbox" {
		t.Fatalf("missing XSS headers on HEAD: %v", aliceHeadRec.Header())
	}
	if !strings.HasPrefix(aliceHeadRec.Header().Get("Content-Disposition"), "attachment;") {
		t.Fatalf("expected attachment disposition for HTML, got %q", aliceHeadRec.Header().Get("Content-Disposition"))
	}

	// Alice's recent lastUsedAt should NOT trigger PATCH.
	if patchCalls != 1 {
		t.Fatalf("expected exactly 1 lastUsedAt patch (bob only, alice throttled), got %d", patchCalls)
	}

	// Revoke Alice's token and verify 401.
	delete(tokens, appwrite.HashDavToken(aliceSecret))
	revokedReq := httptest.NewRequest(http.MethodGet, "/api/dav/overrides", nil)
	revokedReq.Header.Set("Authorization", aliceAuth)
	revokedRec := httptest.NewRecorder()
	srv.ServeHTTP(revokedRec, revokedReq)
	if revokedRec.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 after revocation, got %d", revokedRec.Code)
	}
}

func TestDavListOverridesPaginationOver500(t *testing.T) {
	const total = 540
	mockAW := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if !strings.Contains(r.URL.Path, "/tables/user_file_overrides/rows") {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		start := 0
		for _, q := range r.URL.Query()["queries[]"] {
			var parsed struct {
				Method string `json:"method"`
				Values []any  `json:"values"`
			}
			if json.Unmarshal([]byte(q), &parsed) == nil && parsed.Method == "cursorAfter" && len(parsed.Values) == 1 {
				id := parsed.Values[0].(string)
				_, _ = fmt.Sscanf(id, "row_%d", &start)
				start++
			}
		}
		end := start + 100
		if end > total {
			end = total
		}
		rows := make([]map[string]any, 0, end-start)
		for i := start; i < end; i++ {
			rows = append(rows, map[string]any{
				"$id":      fmt.Sprintf("row_%04d", i),
				"userId":   "user1",
				"pathKey":  appwrite.PathKey(fmt.Sprintf("f/%d.txt", i)),
				"filePath": fmt.Sprintf("f/%d.txt", i),
				"action":   "created",
				"size":     1,
			})
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"rows": rows})
	}))
	defer mockAW.Close()

	client := &appwrite.Client{
		Endpoint:               mockAW.URL + "/v1",
		ProjectID:              "proj123456",
		DatabaseID:             "enise_docs",
		ProfileTable:           "profiles",
		DavTokensTable:         "dav_tokens",
		UserFileOverridesTable: "user_file_overrides",
		APIKey:                 "test-key",
		Flavor:                 "tablesdb",
	}
	items, err := client.ListOverrides(context.Background(), "", "user1", true)
	if err != nil {
		t.Fatalf("ListOverrides failed: %v", err)
	}
	if len(items) != total {
		t.Fatalf("expected %d overrides across pages, got %d", total, len(items))
	}
}

func TestDavPutQuotaExceededReturns507(t *testing.T) {
	secret := strings.Repeat("c", 64)
	tokenHash := appwrite.HashDavToken(secret)
	deleted := false

	mockAW := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && strings.Contains(r.URL.Path, "/tables/dav_tokens/rows"):
			_ = json.NewEncoder(w).Encode(map[string]any{
				"rows": []map[string]any{{"$id": "t1", "userId": "u1", "tokenHash": tokenHash, "lastUsedAt": time.Now().UTC().Format(time.RFC3339)}},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/users/u1":
			_ = json.NewEncoder(w).Encode(map[string]any{"$id": "u1", "email": "u1@enise.fr"})
		case r.Method == http.MethodGet && strings.Contains(r.URL.Path, "/tables/user_file_overrides/rows"):
			_ = json.NewEncoder(w).Encode(map[string]any{
				"rows": []map[string]any{
					{"$id": "o1", "userId": "u1", "filePath": "GM/old.bin", "action": "created", "size": 90},
				},
			})
		case r.Method == http.MethodPost && strings.Contains(r.URL.Path, "/storage/buckets/user_files/files"):
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(map[string]any{"$id": "newfile"})
		case r.Method == http.MethodDelete && strings.Contains(r.URL.Path, "/storage/buckets/user_files/files/"):
			deleted = true
			w.WriteHeader(http.StatusNoContent)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer mockAW.Close()

	srv := New(config.Config{
		AppwriteEnabled:                true,
		AppwriteEndpoint:               mockAW.URL + "/v1",
		AppwriteProjectID:              "proj123456",
		AppwriteDatabaseID:             "enise_docs",
		AppwriteProfileTable:           "profiles",
		AppwriteDavTokensTable:         "dav_tokens",
		AppwriteUserFileOverridesTable: "user_file_overrides",
		AppwriteUserFilesBucket:        "user_files",
		AppwriteAPIKey:                 "test-key",
		AppwriteFlavor:                 "tablesdb",
		MaxUserStorageBytes:            100,
	})
	auth := "Basic " + base64.StdEncoding.EncodeToString([]byte("u1@enise.fr:"+secret))
	req := httptest.NewRequest(http.MethodPut, "/api/dav/override?path=GM/new.bin", strings.NewReader("0123456789abcdef"))
	req.Header.Set("Authorization", auth)
	rec := httptest.NewRecorder()
	srv.ServeHTTP(rec, req)
	if rec.Code != http.StatusInsufficientStorage {
		t.Fatalf("expected 507 Insufficient Storage, got %d: %s", rec.Code, rec.Body.String())
	}
	if !deleted {
		t.Fatalf("expected freshly uploaded file to be cleaned up on quota failure")
	}
}
