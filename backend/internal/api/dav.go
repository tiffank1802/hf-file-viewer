package api

import (
	"context"
	"encoding/base64"
	"io"
	"net/http"
	"path"
	"strconv"
	"strings"
	"time"

	"enise-docs/backend/internal/appwrite"
	"enise-docs/backend/internal/catalog"
)

const defaultMaxUserStorageBytes = 500 * 1024 * 1024

func (s *Server) maxUserStorageBytes() int64 {
	if s.cfg.MaxUserStorageBytes > 0 {
		return s.cfg.MaxUserStorageBytes
	}
	return defaultMaxUserStorageBytes
}

func isActiveContent(contentType, filePath string) bool {
	ct := strings.ToLower(strings.TrimSpace(strings.Split(contentType, ";")[0]))
	switch ct {
	case "text/html", "application/xhtml+xml", "image/svg+xml", "text/javascript", "application/javascript", "text/xml", "application/xml":
		return true
	}
	ext := strings.ToLower(path.Ext(filePath))
	switch ext {
	case ".html", ".htm", ".xhtml", ".svg", ".svgz", ".js", ".mjs", ".xml":
		return true
	}
	return false
}

func applyOverrideSecurityHeaders(h http.Header, contentType, filePath string) {
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Content-Security-Policy", "sandbox")
	if isActiveContent(contentType, filePath) {
		safeName := path.Base(strings.ReplaceAll(filePath, "\\", "/"))
		safeName = strings.Map(func(r rune) rune {
			if r < 32 || r == 127 || r == '"' || r == '\r' || r == '\n' {
				return '_'
			}
			return r
		}, safeName)
		if safeName == "" || safeName == "." || safeName == "/" {
			safeName = "file"
		}
		h.Set("Content-Disposition", `attachment; filename="`+safeName+`"`)
	}
}

func (s *Server) handleDavTokens(w http.ResponseWriter, r *http.Request) error {
	switch r.Method {
	case http.MethodGet:
		return s.handleDavTokensList(w, r)
	case http.MethodPost:
		return s.handleDavTokenCreate(w, r)
	default:
		return methodNotAllowed(w, "GET, POST")
	}
}

func (s *Server) handleDavTokenItem(w http.ResponseWriter, r *http.Request) error {
	if r.Method != http.MethodDelete {
		return methodNotAllowed(w, http.MethodDelete)
	}
	id := strings.TrimPrefix(r.URL.Path, "/api/auth/dav-tokens/")
	id = strings.TrimSpace(strings.TrimSuffix(id, "/"))
	if id == "" || strings.Contains(id, "/") {
		return catalog.Error(http.StatusBadRequest, "Identifiant de token invalide.")
	}
	user, secret, err := s.davSessionUser(w, r)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(r.Context(), 12*time.Second)
	defer cancel()
	if err := s.appwrite().DeleteDavToken(ctx, secret, user.ID, id); err != nil {
		return s.davFail(err)
	}
	writeJSON(w, r, http.StatusOK, map[string]any{"ok": true}, "no-store", nil)
	return nil
}

func (s *Server) handleDavTokensList(w http.ResponseWriter, r *http.Request) error {
	if !s.authReady() || !s.appwrite().HasDav() {
		writeJSON(w, r, http.StatusOK, map[string]any{
			"ok": true, "enabled": false, "items": []any{},
		}, "no-store", nil)
		return nil
	}
	user, secret, err := s.davSessionUser(w, r)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(r.Context(), 12*time.Second)
	defer cancel()
	items, err := s.appwrite().ListDavTokens(ctx, secret, user.ID)
	if err != nil {
		if appwrite.IsMissingTable(err) {
			writeJSON(w, r, http.StatusOK, map[string]any{
				"ok": true, "enabled": true, "unprovisioned": true, "items": []any{},
				"error": "La table dav_tokens est absente.",
			}, "no-store", nil)
			return nil
		}
		return s.davFail(err)
	}
	writeJSON(w, r, http.StatusOK, map[string]any{
		"ok": true, "enabled": true, "items": items,
	}, "no-store", nil)
	return nil
}

func (s *Server) handleDavTokenCreate(w http.ResponseWriter, r *http.Request) error {
	user, secret, err := s.davSessionUser(w, r)
	if err != nil {
		return err
	}
	var body struct {
		Label string `json:"label"`
	}
	if r.Body != nil && r.ContentLength != 0 {
		if err := decodeJSON(r, &body, maxAuthBody); err != nil {
			return err
		}
	}
	ctx, cancel := context.WithTimeout(r.Context(), 12*time.Second)
	defer cancel()
	created, plainToken, err := s.appwrite().CreateDavToken(ctx, secret, user.ID, body.Label)
	if err != nil {
		return s.davFail(err)
	}
	writeJSON(w, r, http.StatusCreated, map[string]any{
		"ok":    true,
		"item":  created,
		"token": plainToken,
		"email": user.Email,
	}, "no-store", nil)
	return nil
}

func (s *Server) handleVerifyDavToken(w http.ResponseWriter, r *http.Request) error {
	if !s.appwrite().HasDavAdmin() {
		return catalog.Error(http.StatusServiceUnavailable, "L’authentification WebDAV n’est pas configurée sur le serveur.")
	}
	var body struct {
		Email string `json:"email"`
		Token string `json:"token"`
	}
	if err := decodeJSON(r, &body, maxAuthBody); err != nil {
		return err
	}
	token := strings.TrimSpace(body.Token)
	if token == "" {
		return catalog.Error(http.StatusUnauthorized, "Token WebDAV manquant.")
	}
	ctx, cancel := context.WithTimeout(r.Context(), 12*time.Second)
	defer cancel()
	user, _, err := s.appwrite().VerifyDavToken(ctx, token)
	if err != nil {
		return s.davFail(err)
	}
	if expectedEmail := strings.ToLower(strings.TrimSpace(body.Email)); expectedEmail != "" && strings.ToLower(user.Email) != expectedEmail {
		return catalog.Error(http.StatusUnauthorized, "Identifiants WebDAV invalides.")
	}
	writeJSON(w, r, http.StatusOK, map[string]any{
		"ok":     true,
		"userId": user.ID,
		"email":  user.Email,
		"name":   user.Name,
	}, "no-store", nil)
	return nil
}

func (s *Server) handleDav(w http.ResponseWriter, r *http.Request) error {
	switch r.URL.Path {
	case "/api/dav/overrides":
		return s.allow(w, r, http.MethodGet, s.handleDavListOverrides)
	case "/api/dav/override/content":
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			return methodNotAllowed(w, "GET, HEAD")
		}
		return s.handleDavGetOverrideContent(w, r)
	case "/api/dav/override":
		switch r.Method {
		case http.MethodPut:
			return s.handleDavPutOverride(w, r)
		case http.MethodDelete:
			return s.handleDavDeleteOverride(w, r)
		default:
			return methodNotAllowed(w, "PUT, DELETE")
		}
	default:
		return catalog.Error(http.StatusNotFound, "Route API introuvable.")
	}
}

func (s *Server) handleDavListOverrides(w http.ResponseWriter, r *http.Request) error {
	user, session, useAdmin, err := s.davActor(w, r)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()
	items, err := s.appwrite().ListOverrides(ctx, session, user.ID, useAdmin)
	if err != nil {
		if appwrite.IsMissingTable(err) {
			writeJSON(w, r, http.StatusOK, map[string]any{
				"ok": true, "unprovisioned": true, "items": []any{},
			}, "no-store", nil)
			return nil
		}
		return s.davFail(err)
	}
	writeJSON(w, r, http.StatusOK, map[string]any{
		"ok": true, "items": items,
	}, "no-store", nil)
	return nil
}

func (s *Server) handleDavGetOverrideContent(w http.ResponseWriter, r *http.Request) error {
	user, session, useAdmin, err := s.davActor(w, r)
	if err != nil {
		return err
	}
	filePath, ok := appwrite.NormalizeFavoritePath(r.URL.Query().Get("path"))
	if !ok {
		return catalog.Error(http.StatusBadRequest, "Chemin invalide.")
	}
	ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
	defer cancel()
	override, err := s.appwrite().FindOverride(ctx, session, user.ID, filePath, useAdmin)
	if err != nil {
		return s.davFail(err)
	}
	if override == nil || override.Action == "deleted" || override.StorageFileID == "" {
		return catalog.Error(http.StatusNotFound, "Fichier personnel introuvable.")
	}
	if r.Method == http.MethodHead {
		if override.ContentType != "" {
			w.Header().Set("Content-Type", override.ContentType)
		}
		if override.ETag != "" {
			w.Header().Set("ETag", `"`+override.ETag+`"`)
		}
		w.Header().Set("Content-Length", strconv.FormatInt(override.Size, 10))
		w.Header().Set("Accept-Ranges", "bytes")
		w.Header().Set("Cache-Control", "no-store")
		applyOverrideSecurityHeaders(w.Header(), override.ContentType, filePath)
		w.WriteHeader(http.StatusOK)
		return nil
	}
	resp, err := s.appwrite().DownloadUserFile(ctx, session, override.StorageFileID, useAdmin, r.Header.Get("Range"))
	if err != nil {
		return s.davFail(err)
	}
	defer resp.Body.Close()
	for _, h := range []string{"Content-Type", "Content-Length", "Content-Range", "Accept-Ranges"} {
		if v := resp.Header.Get(h); v != "" {
			w.Header().Set(h, v)
		}
	}
	if w.Header().Get("Content-Type") == "" && override.ContentType != "" {
		w.Header().Set("Content-Type", override.ContentType)
	}
	if override.ETag != "" {
		w.Header().Set("ETag", `"`+override.ETag+`"`)
	}
	w.Header().Set("Cache-Control", "no-store")
	applyOverrideSecurityHeaders(w.Header(), w.Header().Get("Content-Type"), filePath)
	w.WriteHeader(resp.StatusCode)
	_, _ = io.Copy(w, resp.Body)
	return nil
}

func (s *Server) handleDavPutOverride(w http.ResponseWriter, r *http.Request) error {
	user, session, useAdmin, err := s.davActor(w, r)
	if err != nil {
		return err
	}
	filePath, ok := appwrite.NormalizeFavoritePath(r.URL.Query().Get("path"))
	if !ok {
		return catalog.Error(http.StatusBadRequest, "Chemin invalide.")
	}
	action := r.URL.Query().Get("action")
	if action != "created" {
		action = "override"
	}
	contentType := strings.TrimSpace(r.Header.Get("Content-Type"))
	if contentType == "" {
		contentType = "application/octet-stream"
	}
	ctx, cancel := context.WithTimeout(r.Context(), 2*time.Minute)
	defer cancel()
	existing, err := s.appwrite().FindOverride(ctx, session, user.ID, filePath, useAdmin)
	if err != nil {
		return s.davFail(err)
	}
	storageID, size, etag, err := s.appwrite().UploadUserFile(ctx, session, user.ID, path.Base(filePath), contentType, r.Body, useAdmin)
	if err != nil {
		return s.davFail(err)
	}
	allOverrides, err := s.appwrite().ListOverrides(ctx, session, user.ID, useAdmin)
	if err != nil {
		_ = s.appwrite().DeleteUserFile(ctx, session, storageID, useAdmin)
		return s.davFail(err)
	}
	var used int64
	for _, ovr := range allOverrides {
		if ovr.Action == "deleted" || ovr.Path == filePath {
			continue
		}
		used += ovr.Size
	}
	if used+size > s.maxUserStorageBytes() {
		_ = s.appwrite().DeleteUserFile(ctx, session, storageID, useAdmin)
		return catalog.Error(http.StatusInsufficientStorage, "Quota de stockage personnel dépassé.")
	}
	saved, err := s.appwrite().UpsertOverride(ctx, session, user.ID, useAdmin, appwrite.FileOverride{
		Path:          filePath,
		Action:        action,
		StorageFileID: storageID,
		ContentType:   contentType,
		Size:          size,
		ETag:          etag,
	})
	if err != nil {
		_ = s.appwrite().DeleteUserFile(ctx, session, storageID, useAdmin)
		return s.davFail(err)
	}
	if existing != nil && existing.StorageFileID != "" && existing.StorageFileID != storageID {
		_ = s.appwrite().DeleteUserFile(ctx, session, existing.StorageFileID, useAdmin)
	}
	status := http.StatusCreated
	if existing != nil {
		status = http.StatusOK
	}
	writeJSON(w, r, status, map[string]any{"ok": true, "item": saved}, "no-store", nil)
	return nil
}

func (s *Server) handleDavDeleteOverride(w http.ResponseWriter, r *http.Request) error {
	user, session, useAdmin, err := s.davActor(w, r)
	if err != nil {
		return err
	}
	filePath, ok := appwrite.NormalizeFavoritePath(r.URL.Query().Get("path"))
	if !ok {
		return catalog.Error(http.StatusBadRequest, "Chemin invalide.")
	}
	tombstone := r.URL.Query().Get("tombstone") == "1"
	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()
	existing, err := s.appwrite().FindOverride(ctx, session, user.ID, filePath, useAdmin)
	if err != nil {
		return s.davFail(err)
	}
	if tombstone {
		saved, err := s.appwrite().UpsertOverride(ctx, session, user.ID, useAdmin, appwrite.FileOverride{
			Path:   filePath,
			Action: "deleted",
		})
		if err != nil {
			return s.davFail(err)
		}
		if existing != nil && existing.StorageFileID != "" {
			_ = s.appwrite().DeleteUserFile(ctx, session, existing.StorageFileID, useAdmin)
		}
		writeJSON(w, r, http.StatusOK, map[string]any{"ok": true, "item": saved}, "no-store", nil)
		return nil
	}
	if existing != nil {
		if existing.StorageFileID != "" {
			_ = s.appwrite().DeleteUserFile(ctx, session, existing.StorageFileID, useAdmin)
		}
		if err := s.appwrite().DeleteOverrideRow(ctx, session, user.ID, existing.RowID, useAdmin); err != nil {
			return s.davFail(err)
		}
	}
	writeJSON(w, r, http.StatusOK, map[string]any{"ok": true}, "no-store", nil)
	return nil
}

func (s *Server) davSessionUser(w http.ResponseWriter, r *http.Request) (appwrite.User, string, error) {
	if err := s.authGate(w, r); err != nil {
		return appwrite.User{}, "", err
	}
	secret := sessionFrom(r)
	if secret == "" {
		return appwrite.User{}, "", catalog.Error(http.StatusUnauthorized, "Connecte-toi pour gérer tes accès explorateur.")
	}
	ctx, cancel := context.WithTimeout(r.Context(), 12*time.Second)
	defer cancel()
	user, err := s.appwrite().GetAccount(ctx, secret)
	if err != nil {
		if authStatus(err) == http.StatusUnauthorized {
			clearSessionCookie(w, s.cookieSecure(r))
			return appwrite.User{}, "", catalog.Error(http.StatusUnauthorized, "Session expirée. Reconnecte-toi.")
		}
		return appwrite.User{}, "", s.authFail(err)
	}
	return user, secret, nil
}

func (s *Server) davActor(w http.ResponseWriter, r *http.Request) (appwrite.User, string, bool, error) {
	if auth := strings.TrimSpace(r.Header.Get("Authorization")); auth != "" {
		email, token := parseDavAuthorization(auth)
		if token == "" {
			return appwrite.User{}, "", false, catalog.Error(http.StatusUnauthorized, "Identifiants WebDAV invalides.")
		}
		ctx, cancel := context.WithTimeout(r.Context(), 12*time.Second)
		defer cancel()
		user, _, err := s.appwrite().VerifyDavToken(ctx, token)
		if err != nil {
			return appwrite.User{}, "", false, s.davFail(err)
		}
		if email != "" && !strings.EqualFold(user.Email, email) {
			return appwrite.User{}, "", false, catalog.Error(http.StatusUnauthorized, "Identifiants WebDAV invalides.")
		}
		return user, "", true, nil
	}
	user, secret, err := s.davSessionUser(w, r)
	if err != nil {
		return appwrite.User{}, "", false, err
	}
	return user, secret, false, nil
}

func parseDavAuthorization(header string) (string, string) {
	if strings.HasPrefix(header, "Bearer ") {
		return "", strings.TrimSpace(strings.TrimPrefix(header, "Bearer "))
	}
	if strings.HasPrefix(header, "Basic ") {
		raw, err := base64.StdEncoding.DecodeString(strings.TrimSpace(strings.TrimPrefix(header, "Basic ")))
		if err != nil {
			return "", ""
		}
		email, token, ok := strings.Cut(string(raw), ":")
		if !ok {
			return "", ""
		}
		return strings.TrimSpace(email), strings.TrimSpace(token)
	}
	return "", ""
}

func (s *Server) davFail(err error) error {
	status := authStatus(err)
	if status == http.StatusUnauthorized {
		return catalog.Error(http.StatusUnauthorized, "Identifiants WebDAV invalides ou révoqués.")
	}
	if status == http.StatusServiceUnavailable {
		return catalog.Error(http.StatusServiceUnavailable, "Le stockage personnel WebDAV n’est pas encore configuré.")
	}
	if status == http.StatusRequestEntityTooLarge {
		return catalog.Error(http.StatusRequestEntityTooLarge, "Le fichier dépasse la taille maximale autorisée (100 Mo).")
	}
	return s.authFail(err)
}
