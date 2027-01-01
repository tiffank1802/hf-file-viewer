package appwrite

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"net/textproto"
	"net/url"
	"path"
	"strings"
	"time"
)

const (
	// MaxUserFileBytes matches the Appwrite column limit and Cloudflare Workers PUT limit (100 MiB).
	MaxUserFileBytes = 100 * 1024 * 1024
)

// DavToken représente un token d'application révocable (sans jamais exposer le secret stocké hashé).
type DavToken struct {
	RowID      string `json:"id"`
	UserID     string `json:"userId,omitempty"`
	Label      string `json:"label"`
	CreatedAt  string `json:"createdAt,omitempty"`
	LastUsedAt string `json:"lastUsedAt,omitempty"`
}

// FileOverride représente une modification personnelle (overlay) par rapport au bucket HF commun.
type FileOverride struct {
	RowID         string `json:"id,omitempty"`
	UserID        string `json:"userId,omitempty"`
	PathKey       string `json:"pathKey"`
	Path          string `json:"path"`
	Action        string `json:"action"` // "override" | "created" | "deleted"
	StorageFileID string `json:"storageFileId,omitempty"`
	ContentType   string `json:"contentType"`
	Size          int64  `json:"size"`
	ETag          string `json:"etag"`
	UpdatedAt     string `json:"updatedAt,omitempty"`
}

// HashDavToken retourne l'empreinte SHA-256 hexadécimale d'un token WebDAV.
func HashDavToken(token string) string {
	sum := sha256.Sum256([]byte(strings.TrimSpace(token)))
	return hex.EncodeToString(sum[:])
}

// NewDavTokenSecret génère un secret aléatoire de 32 octets (64 caractères hex).
func NewDavTokenSecret() (string, error) {
	buf := make([]byte, 32)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	return hex.EncodeToString(buf), nil
}

// HasDav dit si les tables WebDAV et le bucket de fichiers personnels sont configurés.
func (c *Client) HasDav() bool {
	return c.HasDatabase() &&
		ValidID(firstNonEmpty(c.DavTokensTable, "dav_tokens")) &&
		ValidID(firstNonEmpty(c.UserFileOverridesTable, "user_file_overrides"))
}

// HasDavAdmin dit si le lookup serveur par clé API est disponible.
func (c *Client) HasDavAdmin() bool {
	return c.HasDav() && strings.TrimSpace(c.APIKey) != ""
}

func (c *Client) userFilesBucketID() string {
	return firstNonEmpty(c.UserFilesBucket, "user_files")
}

func (c *Client) doAdmin(ctx context.Context, method, reqPath string, body any) (*callResult, error) {
	if !c.ready() || strings.TrimSpace(c.APIKey) == "" {
		return nil, &APIError{Status: http.StatusServiceUnavailable, Type: "not_configured"}
	}
	var reader io.Reader
	if body != nil {
		payload, err := json.Marshal(body)
		if err != nil {
			return nil, err
		}
		reader = bytes.NewReader(payload)
	}
	endpoint := strings.TrimRight(c.Endpoint, "/")
	if !strings.HasPrefix(reqPath, "/") {
		reqPath = "/" + reqPath
	}
	req, err := http.NewRequestWithContext(ctx, method, endpoint+reqPath, reader)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Accept", "application/json")
	req.Header.Set("User-Agent", userAgent)
	req.Header.Set("X-Appwrite-Project", c.ProjectID)
	req.Header.Set("X-Appwrite-Key", c.APIKey)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := c.httpClient().Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, maxResponseBytes+1))
	if err != nil {
		return nil, err
	}
	if len(raw) > maxResponseBytes {
		return nil, &APIError{Status: http.StatusBadGateway, Type: "response_too_large"}
	}
	result := &callResult{Status: resp.StatusCode, Body: raw, Cookies: resp.Cookies()}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return result, parseAPIError(resp.StatusCode, raw)
	}
	return result, nil
}

// CreateDavToken crée un token WebDAV pour un compte et retourne (meta, secretEnClair).
func (c *Client) CreateDavToken(ctx context.Context, session, userID, label string) (DavToken, string, error) {
	if !c.HasDav() || !ValidID(userID) {
		return DavToken{}, "", &APIError{Status: http.StatusServiceUnavailable, Type: "not_configured"}
	}
	secret, err := NewDavTokenSecret()
	if err != nil {
		return DavToken{}, "", err
	}
	rowID, err := newRowID()
	if err != nil {
		return DavToken{}, "", err
	}
	cleanLabel := clip(strings.TrimSpace(label), 80)
	if cleanLabel == "" {
		cleanLabel = "Explorateur de fichiers"
	}
	data := map[string]any{
		"userId":    userID,
		"tokenHash": HashDavToken(secret),
		"label":     cleanLabel,
	}
	permissions := ownerPermissions(userID)
	apis := c.tableAPIs(firstNonEmpty(c.DavTokensTable, "dav_tokens"))
	var last error
	for i, api := range apis {
		res, callErr := c.do(ctx, http.MethodPost, api.create, session, map[string]any{
			api.idKey:     rowID,
			"data":        data,
			"permissions": permissions,
		})
		if callErr == nil {
			created := davTokenFromMap(decodeMap(res.Body))
			if created.RowID == "" {
				created.RowID = rowID
			}
			if created.Label == "" {
				created.Label = cleanLabel
			}
			created.UserID = userID
			return created, secret, nil
		}
		last = callErr
		if IsMissingTable(callErr) || !isRouteMissing(callErr) || i == len(apis)-1 {
			return DavToken{}, "", callErr
		}
	}
	return DavToken{}, "", last
}

// ListDavTokens liste les tokens WebDAV appartenant au compte.
func (c *Client) ListDavTokens(ctx context.Context, session, userID string) ([]DavToken, error) {
	if !c.HasDav() || !ValidID(userID) {
		return nil, &APIError{Status: http.StatusServiceUnavailable, Type: "not_configured"}
	}
	apis := c.tableAPIs(firstNonEmpty(c.DavTokensTable, "dav_tokens"))
	var last error
	for i, api := range apis {
		reqPath := queryListPath(api.create, []appwriteQuery{
			{Method: "equal", Attribute: "userId", Values: []any{userID}},
			{Method: "limit", Values: []any{100}},
		})
		res, err := c.do(ctx, http.MethodGet, reqPath, session, nil)
		if err == nil {
			return davTokensFrom(res.Body, userID), nil
		}
		last = err
		if IsMissingTable(err) || !isRouteMissing(err) || i == len(apis)-1 {
			return nil, err
		}
	}
	return nil, last
}

// DeleteDavToken révoque un token WebDAV appartenant au compte.
func (c *Client) DeleteDavToken(ctx context.Context, session, userID, rowID string) error {
	if !c.HasDav() || !ValidID(userID) {
		return &APIError{Status: http.StatusServiceUnavailable, Type: "not_configured"}
	}
	if !ValidID(rowID) {
		return &APIError{Status: http.StatusBadRequest, Type: "general_argument_invalid"}
	}
	apis := c.tableAPIs(firstNonEmpty(c.DavTokensTable, "dav_tokens"))
	var last error
	for i, api := range apis {
		_, err := c.do(ctx, http.MethodDelete, fmt.Sprintf(api.get, url.PathEscape(rowID)), session, nil)
		if err == nil || isMissingRow(err) {
			return nil
		}
		last = err
		if IsMissingTable(err) || !isRouteMissing(err) || i == len(apis)-1 {
			return err
		}
	}
	return last
}

// VerifyDavToken recherche un token par son empreinte SHA-256 via la clé API serveur.
func (c *Client) VerifyDavToken(ctx context.Context, token string) (User, DavToken, error) {
	if !c.HasDavAdmin() {
		return User{}, DavToken{}, &APIError{Status: http.StatusServiceUnavailable, Type: "not_configured"}
	}
	token = strings.TrimSpace(token)
	if len(token) < 32 || len(token) > 128 {
		return User{}, DavToken{}, &APIError{Status: http.StatusUnauthorized, Type: "user_unauthorized"}
	}
	tokenHash := HashDavToken(token)
	apis := c.tableAPIs(firstNonEmpty(c.DavTokensTable, "dav_tokens"))
	var matched DavToken
	var last error
	for i, api := range apis {
		reqPath := queryListPath(api.create, []appwriteQuery{
			{Method: "equal", Attribute: "tokenHash", Values: []any{tokenHash}},
			{Method: "limit", Values: []any{1}},
		})
		res, err := c.doAdmin(ctx, http.MethodGet, reqPath, nil)
		if err == nil {
			items := davTokensFrom(res.Body, "")
			if len(items) == 0 || !ValidID(items[0].UserID) {
				return User{}, DavToken{}, &APIError{Status: http.StatusUnauthorized, Type: "user_unauthorized"}
			}
			matched = items[0]
			// Best-effort lastUsedAt update, throttled to once every 15 minutes.
			shouldTouch := matched.LastUsedAt == ""
			if !shouldTouch {
				if parsed, parseErr := time.Parse(time.RFC3339, matched.LastUsedAt); parseErr != nil || time.Since(parsed) >= 15*time.Minute {
					shouldTouch = true
				}
			}
			if shouldTouch {
				_, _ = c.doAdmin(ctx, http.MethodPatch, fmt.Sprintf(api.update, url.PathEscape(matched.RowID)), map[string]any{
					"data": map[string]any{"lastUsedAt": time.Now().UTC().Format(time.RFC3339)},
				})
			}
			break
		}
		last = err
		if IsMissingTable(err) || !isRouteMissing(err) || i == len(apis)-1 {
			return User{}, DavToken{}, err
		}
	}
	if matched.UserID == "" {
		if last != nil {
			return User{}, DavToken{}, last
		}
		return User{}, DavToken{}, &APIError{Status: http.StatusUnauthorized, Type: "user_unauthorized"}
	}
	userRes, err := c.doAdmin(ctx, http.MethodGet, "/users/"+url.PathEscape(matched.UserID), nil)
	if err != nil {
		return User{}, DavToken{}, err
	}
	user, err := userFrom(userRes.Body)
	if err != nil {
		return User{}, DavToken{}, err
	}
	return user, matched, nil
}

// ListOverrides retourne tous les overrides personnels d'un utilisateur avec pagination cursorAfter.
func (c *Client) ListOverrides(ctx context.Context, session, userID string, useAdmin bool) ([]FileOverride, error) {
	if !c.HasDav() || !ValidID(userID) {
		return nil, &APIError{Status: http.StatusServiceUnavailable, Type: "not_configured"}
	}
	const (
		pageSize = 100
		maxPages = 100
	)
	apis := c.tableAPIs(firstNonEmpty(c.UserFileOverridesTable, "user_file_overrides"))
	var last error
	for i, api := range apis {
		var (
			all    []FileOverride
			cursor string
			failed error
		)
		for page := 0; page < maxPages; page++ {
			queries := []appwriteQuery{
				{Method: "equal", Attribute: "userId", Values: []any{userID}},
				{Method: "limit", Values: []any{pageSize}},
			}
			if cursor != "" {
				queries = append(queries, appwriteQuery{Method: "cursorAfter", Values: []any{cursor}})
			}
			reqPath := queryListPath(api.create, queries)
			var (
				res *callResult
				err error
			)
			if useAdmin {
				res, err = c.doAdmin(ctx, http.MethodGet, reqPath, nil)
			} else {
				res, err = c.do(ctx, http.MethodGet, reqPath, session, nil)
			}
			if err != nil {
				failed = err
				break
			}
			batch := overridesFrom(res.Body, userID)
			all = append(all, batch...)
			if len(batch) < pageSize {
				return all, nil
			}
			lastID := batch[len(batch)-1].RowID
			if lastID == "" || lastID == cursor {
				return all, nil
			}
			cursor = lastID
		}
		if failed == nil {
			return all, nil
		}
		last = failed
		if IsMissingTable(failed) || !isRouteMissing(failed) || i == len(apis)-1 {
			return nil, failed
		}
	}
	return nil, last
}

// FindOverride cherche un override par (userID, path).
func (c *Client) FindOverride(ctx context.Context, session, userID, filePath string, useAdmin bool) (*FileOverride, error) {
	normalized, ok := NormalizeFavoritePath(filePath)
	if !ok {
		return nil, &APIError{Status: http.StatusBadRequest, Type: "general_argument_invalid"}
	}
	pathKey := PathKey(normalized)
	apis := c.tableAPIs(firstNonEmpty(c.UserFileOverridesTable, "user_file_overrides"))
	for i, api := range apis {
		reqPath := queryListPath(api.create, []appwriteQuery{
			{Method: "equal", Attribute: "userId", Values: []any{userID}},
			{Method: "equal", Attribute: "pathKey", Values: []any{pathKey}},
			{Method: "limit", Values: []any{1}},
		})
		var (
			res *callResult
			err error
		)
		if useAdmin {
			res, err = c.doAdmin(ctx, http.MethodGet, reqPath, nil)
		} else {
			res, err = c.do(ctx, http.MethodGet, reqPath, session, nil)
		}
		if err == nil {
			items := overridesFrom(res.Body, userID)
			if len(items) == 0 {
				return nil, nil
			}
			return &items[0], nil
		}
		if IsMissingTable(err) || !isRouteMissing(err) || i == len(apis)-1 {
			return nil, err
		}
	}
	return nil, nil
}

// UpsertOverride crée ou met à jour la ligne user_file_overrides d'un utilisateur.
func (c *Client) UpsertOverride(ctx context.Context, session, userID string, useAdmin bool, item FileOverride) (FileOverride, error) {
	if !c.HasDav() || !ValidID(userID) {
		return FileOverride{}, &APIError{Status: http.StatusServiceUnavailable, Type: "not_configured"}
	}
	normalized, ok := NormalizeFavoritePath(item.Path)
	if !ok {
		return FileOverride{}, &APIError{Status: http.StatusBadRequest, Type: "general_argument_invalid"}
	}
	action := item.Action
	switch action {
	case "override", "created", "deleted":
	default:
		action = "override"
	}
	pathKey := PathKey(normalized)
	contentType := clip(strings.TrimSpace(item.ContentType), 160)
	if contentType == "" {
		contentType = "application/octet-stream"
	}
	data := map[string]any{
		"userId":        userID,
		"pathKey":       pathKey,
		"filePath":      normalized,
		"action":        action,
		"storageFileId": clip(strings.TrimSpace(item.StorageFileID), 64),
		"contentType":   contentType,
		"size":          item.Size,
		"etag":          clip(strings.TrimSpace(item.ETag), 64),
	}

	existing, err := c.FindOverride(ctx, session, userID, normalized, useAdmin)
	if err != nil {
		return FileOverride{}, err
	}
	apis := c.tableAPIs(firstNonEmpty(c.UserFileOverridesTable, "user_file_overrides"))
	var last error
	for i, api := range apis {
		var res *callResult
		if existing != nil && existing.RowID != "" {
			body := map[string]any{"data": data}
			if useAdmin {
				res, err = c.doAdmin(ctx, http.MethodPatch, fmt.Sprintf(api.update, url.PathEscape(existing.RowID)), body)
			} else {
				res, err = c.do(ctx, http.MethodPatch, fmt.Sprintf(api.update, url.PathEscape(existing.RowID)), session, body)
			}
		} else {
			rowID, idErr := newRowID()
			if idErr != nil {
				return FileOverride{}, idErr
			}
			body := map[string]any{
				api.idKey:     rowID,
				"data":        data,
				"permissions": ownerPermissions(userID),
			}
			if useAdmin {
				res, err = c.doAdmin(ctx, http.MethodPost, api.create, body)
			} else {
				res, err = c.do(ctx, http.MethodPost, api.create, session, body)
			}
		}
		if err == nil {
			saved := overrideFromMap(decodeMap(res.Body))
			if saved.Path == "" {
				saved = FileOverride{
					UserID:        userID,
					PathKey:       pathKey,
					Path:          normalized,
					Action:        action,
					StorageFileID: asString(data["storageFileId"]),
					ContentType:   contentType,
					Size:          item.Size,
					ETag:          asString(data["etag"]),
				}
			}
			return saved, nil
		}
		last = err
		if IsMissingTable(err) || !isRouteMissing(err) || i == len(apis)-1 {
			return FileOverride{}, err
		}
	}
	return FileOverride{}, last
}

// DeleteOverrideRow supprime une ligne user_file_overrides existante.
func (c *Client) DeleteOverrideRow(ctx context.Context, session, userID, rowID string, useAdmin bool) error {
	if !c.HasDav() || !ValidID(userID) || !ValidID(rowID) {
		return &APIError{Status: http.StatusBadRequest, Type: "general_argument_invalid"}
	}
	apis := c.tableAPIs(firstNonEmpty(c.UserFileOverridesTable, "user_file_overrides"))
	var last error
	for i, api := range apis {
		var err error
		reqPath := fmt.Sprintf(api.get, url.PathEscape(rowID))
		if useAdmin {
			_, err = c.doAdmin(ctx, http.MethodDelete, reqPath, nil)
		} else {
			_, err = c.do(ctx, http.MethodDelete, reqPath, session, nil)
		}
		if err == nil || isMissingRow(err) {
			return nil
		}
		last = err
		if IsMissingTable(err) || !isRouteMissing(err) || i == len(apis)-1 {
			return err
		}
	}
	return last
}

// UploadUserFile téléverse un fichier personnel dans le bucket Appwrite Storage.
func (c *Client) UploadUserFile(ctx context.Context, session, userID, fileName, contentType string, body io.Reader, useAdmin bool) (string, int64, string, error) {
	if !c.ready() || !ValidID(userID) {
		return "", 0, "", &APIError{Status: http.StatusServiceUnavailable, Type: "not_configured"}
	}
	if useAdmin && strings.TrimSpace(c.APIKey) == "" {
		return "", 0, "", &APIError{Status: http.StatusServiceUnavailable, Type: "not_configured"}
	}
	fileID, err := newRowID()
	if err != nil {
		return "", 0, "", err
	}
	safeName := path.Base(strings.ReplaceAll(fileName, "\\", "/"))
	if safeName == "." || safeName == "/" || safeName == "" {
		safeName = "file"
	}
	if contentType == "" {
		contentType = "application/octet-stream"
	}

	hasher := sha256.New()
	var buf bytes.Buffer
	pr, pw := io.Pipe()
	mw := multipart.NewWriter(pw)
	writeErrCh := make(chan error, 1)
	var written int64

	go func() {
		defer pw.Close()
		defer mw.Close()
		_ = mw.WriteField("fileId", fileID)
		for _, perm := range ownerPermissions(userID) {
			_ = mw.WriteField("permissions[]", perm)
		}
		h := make(textproto.MIMEHeader)
		h.Set("Content-Disposition", fmt.Sprintf(`form-data; name="file"; filename="%s"`, strings.ReplaceAll(safeName, `"`, "_")))
		h.Set("Content-Type", contentType)
		part, partErr := mw.CreatePart(h)
		if partErr != nil {
			writeErrCh <- partErr
			return
		}
		limited := io.LimitReader(body, MaxUserFileBytes+1)
		n, copyErr := io.Copy(io.MultiWriter(part, hasher), limited)
		if copyErr != nil {
			writeErrCh <- copyErr
			return
		}
		if n > MaxUserFileBytes {
			writeErrCh <- &APIError{Status: http.StatusRequestEntityTooLarge, Type: "storage_file_too_large"}
			return
		}
		written = n
		writeErrCh <- nil
	}()
	_ = buf

	endpoint := strings.TrimRight(c.Endpoint, "/")
	reqURL := endpoint + "/storage/buckets/" + url.PathEscape(c.userFilesBucketID()) + "/files"
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, reqURL, pr)
	if err != nil {
		return "", 0, "", err
	}
	req.Header.Set("Content-Type", mw.FormDataContentType())
	req.Header.Set("Accept", "application/json")
	req.Header.Set("User-Agent", userAgent)
	req.Header.Set("X-Appwrite-Project", c.ProjectID)
	if useAdmin {
		req.Header.Set("X-Appwrite-Key", c.APIKey)
	} else if session != "" {
		req.Header.Set("X-Appwrite-Session", session)
		req.AddCookie(&http.Cookie{Name: "a_session_" + c.ProjectID, Value: session})
	}

	httpClient := c.httpClient()
	if httpClient.Timeout > 0 && httpClient.Timeout < 2*time.Minute {
		cloned := *httpClient
		cloned.Timeout = 2 * time.Minute
		httpClient = &cloned
	}
	resp, err := httpClient.Do(req)
	pipeErr := <-writeErrCh
	if pipeErr != nil {
		if resp != nil {
			resp.Body.Close()
		}
		return "", 0, "", pipeErr
	}
	if err != nil {
		return "", 0, "", err
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, maxResponseBytes))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return "", 0, "", parseAPIError(resp.StatusCode, raw)
	}
	etag := hex.EncodeToString(hasher.Sum(nil)[:16])
	return fileID, written, etag, nil
}

// DownloadUserFile ouvre le flux de lecture d'un fichier personnel dans Appwrite Storage.
func (c *Client) DownloadUserFile(ctx context.Context, session, storageFileID string, useAdmin bool, rangeHeader string) (*http.Response, error) {
	if !c.ready() || !ValidID(storageFileID) {
		return nil, &APIError{Status: http.StatusBadRequest, Type: "general_argument_invalid"}
	}
	endpoint := strings.TrimRight(c.Endpoint, "/")
	reqURL := endpoint + "/storage/buckets/" + url.PathEscape(c.userFilesBucketID()) + "/files/" + url.PathEscape(storageFileID) + "/view"
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, reqURL, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", userAgent)
	req.Header.Set("X-Appwrite-Project", c.ProjectID)
	if rangeHeader != "" {
		req.Header.Set("Range", rangeHeader)
	}
	if useAdmin {
		req.Header.Set("X-Appwrite-Key", c.APIKey)
	} else if session != "" {
		req.Header.Set("X-Appwrite-Session", session)
		req.AddCookie(&http.Cookie{Name: "a_session_" + c.ProjectID, Value: session})
	}
	resp, err := c.httpClient().Do(req)
	if err != nil {
		return nil, err
	}
	if resp.StatusCode >= 400 {
		defer resp.Body.Close()
		raw, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		return nil, parseAPIError(resp.StatusCode, raw)
	}
	return resp, nil
}

// DeleteUserFile supprime un fichier du bucket Appwrite Storage (ignore 404).
func (c *Client) DeleteUserFile(ctx context.Context, session, storageFileID string, useAdmin bool) error {
	if !c.ready() || !ValidID(storageFileID) {
		return nil
	}
	reqPath := "/storage/buckets/" + url.PathEscape(c.userFilesBucketID()) + "/files/" + url.PathEscape(storageFileID)
	var err error
	if useAdmin {
		_, err = c.doAdmin(ctx, http.MethodDelete, reqPath, nil)
	} else {
		_, err = c.do(ctx, http.MethodDelete, reqPath, session, nil)
	}
	if err == nil || isMissingRow(err) {
		return nil
	}
	return err
}

func queryListPath(createPath string, queries []appwriteQuery) string {
	values := url.Values{}
	for _, query := range queries {
		raw, err := json.Marshal(query)
		if err != nil {
			continue
		}
		values.Add("queries[]", string(raw))
	}
	return createPath + "?" + values.Encode()
}

func decodeMap(raw []byte) map[string]any {
	var payload map[string]any
	_ = json.Unmarshal(raw, &payload)
	return payload
}

func davTokensFrom(raw []byte, userID string) []DavToken {
	payload := decodeMap(raw)
	if payload == nil {
		return nil
	}
	rows, _ := payload["rows"].([]any)
	if rows == nil {
		rows, _ = payload["documents"].([]any)
	}
	if rows == nil {
		if t := davTokenFromMap(payload); t.RowID != "" {
			return []DavToken{t}
		}
		return nil
	}
	out := make([]DavToken, 0, len(rows))
	for _, rawRow := range rows {
		row, _ := rawRow.(map[string]any)
		item := davTokenFromMap(row)
		if item.RowID == "" {
			continue
		}
		if userID != "" && item.UserID != "" && item.UserID != userID {
			continue
		}
		out = append(out, item)
	}
	return out
}

func davTokenFromMap(row map[string]any) DavToken {
	if row == nil {
		return DavToken{}
	}
	nested := mapData(row)
	return DavToken{
		RowID:      firstString(row, nil, "$id"),
		UserID:     firstString(row, nested, "userId"),
		Label:      firstString(row, nested, "label"),
		CreatedAt:  firstString(row, nil, "$createdAt"),
		LastUsedAt: firstString(row, nested, "lastUsedAt"),
	}
}

func overridesFrom(raw []byte, userID string) []FileOverride {
	payload := decodeMap(raw)
	if payload == nil {
		return nil
	}
	rows, _ := payload["rows"].([]any)
	if rows == nil {
		rows, _ = payload["documents"].([]any)
	}
	if rows == nil {
		if o := overrideFromMap(payload); o.Path != "" {
			return []FileOverride{o}
		}
		return nil
	}
	out := make([]FileOverride, 0, len(rows))
	for _, rawRow := range rows {
		row, _ := rawRow.(map[string]any)
		item := overrideFromMap(row)
		if item.Path == "" {
			continue
		}
		if userID != "" && item.UserID != "" && item.UserID != userID {
			continue
		}
		out = append(out, item)
	}
	return out
}

func overrideFromMap(row map[string]any) FileOverride {
	if row == nil {
		return FileOverride{}
	}
	nested := mapData(row)
	normalized, _ := NormalizeFavoritePath(firstString(row, nested, "filePath"))
	var size int64
	for _, src := range []map[string]any{nested, row} {
		if src == nil {
			continue
		}
		if v, ok := src["size"].(float64); ok {
			size = int64(v)
			break
		}
	}
	return FileOverride{
		RowID:         firstString(row, nil, "$id"),
		UserID:        firstString(row, nested, "userId"),
		PathKey:       firstString(row, nested, "pathKey"),
		Path:          normalized,
		Action:        firstNonEmpty(firstString(row, nested, "action"), "override"),
		StorageFileID: firstString(row, nested, "storageFileId"),
		ContentType:   firstNonEmpty(firstString(row, nested, "contentType"), "application/octet-stream"),
		Size:          size,
		ETag:          firstString(row, nested, "etag"),
		UpdatedAt:     firstString(row, nil, "$updatedAt"),
	}
}
