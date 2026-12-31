// language: Go, file: internal/backend/canvas.go
// Canvas workspace persistence: per-user named canvases storing the node/edge document as JSON.
package backend

import (
	"encoding/json"
	"net/http"
	"strings"
)

const (
	canvasMaxDocBytes   = 2 << 20
	canvasMaxPerUser    = 60
	canvasDefaultTitle  = "默认画布"
	canvasMaxTitleRunes = 60
)

func (a *App) canvasEnsureSchema() {
	_, _ = a.execSQL(`CREATE TABLE IF NOT EXISTS canvases (
		id TEXT PRIMARY KEY,
		user_id INTEGER NOT NULL,
		title TEXT NOT NULL,
		data_json TEXT NOT NULL DEFAULT '{}',
		created_at TEXT NOT NULL,
		updated_at TEXT NOT NULL
	)`)
	_, _ = a.execSQL(`CREATE INDEX IF NOT EXISTS idx_canvases_user ON canvases(user_id, updated_at)`)
}

func (a *App) registerCanvasRoutes(mux *http.ServeMux) {
	a.canvasEnsureSchema()
	mux.HandleFunc("GET /api/canvases", a.handleCanvasList)
	mux.HandleFunc("POST /api/canvases", a.handleCanvasCreate)
	mux.HandleFunc("GET /api/canvases/{id}", a.handleCanvasGet)
	mux.HandleFunc("PATCH /api/canvases/{id}", a.handleCanvasPatch)
	mux.HandleFunc("DELETE /api/canvases/{id}", a.handleCanvasDelete)
	mux.HandleFunc("POST /api/canvases/{id}/duplicate", a.handleCanvasDuplicate)
	mux.HandleFunc("POST /api/canvas-agent/chat", a.handleCanvasAgentChat)
	mux.HandleFunc("GET /api/canvas-agent/status", a.handleCanvasAgentStatus)
}

func canvasCleanTitle(raw string, fallback string) string {
	title := strings.TrimSpace(strings.ReplaceAll(strings.ReplaceAll(raw, "\r", " "), "\n", " "))
	title = truncateRunes(title, canvasMaxTitleRunes)
	if title == "" {
		title = fallback
	}
	return title
}

// canvasEncodeData validates that raw is a JSON object and returns its compact encoding.
func canvasEncodeData(raw any) (string, bool) {
	obj, ok := raw.(map[string]any)
	if !ok || obj == nil {
		return "", false
	}
	encoded, err := json.Marshal(obj)
	if err != nil || len(encoded) > canvasMaxDocBytes {
		return "", false
	}
	return string(encoded), true
}

func canvasNodeCount(dataJSON string) (int, int) {
	var doc struct {
		Nodes []json.RawMessage `json:"nodes"`
		Edges []json.RawMessage `json:"edges"`
	}
	if err := json.Unmarshal([]byte(dataJSON), &doc); err != nil {
		return 0, 0
	}
	return len(doc.Nodes), len(doc.Edges)
}

func canvasSummary(row Row) map[string]any {
	dataJSON := str(row, "data_json")
	nodes, edges := canvasNodeCount(dataJSON)
	return map[string]any{
		"id":        str(row, "id"),
		"title":     str(row, "title"),
		"nodeCount": nodes,
		"edgeCount": edges,
		"createdAt": str(row, "created_at"),
		"updatedAt": str(row, "updated_at"),
	}
}

func canvasFull(row Row) map[string]any {
	m := canvasSummary(row)
	var data any
	if err := json.Unmarshal([]byte(str(row, "data_json")), &data); err != nil || data == nil {
		data = map[string]any{}
	}
	m["data"] = data
	return m
}

// canvasOwned loads a canvas owned by the authenticated user; it writes the error response itself when missing.
func (a *App) canvasOwned(w http.ResponseWriter, r *http.Request, auth *AuthInfo, id string) (Row, bool) {
	row, found, err := a.queryRow("SELECT * FROM canvases WHERE id = ? AND user_id = ?", id, rowInt(auth.UserRow, "id"))
	if err != nil {
		a.mediaFailErr(w, err, "服务器内部错误")
		return nil, false
	}
	if !found {
		a.fail(w, 404, "画布不存在或已被删除")
		return nil, false
	}
	return row, true
}

func (a *App) handleCanvasList(w http.ResponseWriter, r *http.Request) {
	auth, ok := a.mediaAuth(w, r)
	if !ok {
		return
	}
	rows, err := a.queryRows("SELECT * FROM canvases WHERE user_id = ? ORDER BY updated_at DESC, created_at DESC", rowInt(auth.UserRow, "id"))
	if err != nil {
		a.mediaFailErr(w, err, "服务器内部错误")
		return
	}
	list := make([]map[string]any, 0, len(rows))
	for _, row := range rows {
		list = append(list, canvasSummary(row))
	}
	a.json(w, 200, map[string]any{"canvases": list})
}

func (a *App) handleCanvasCreate(w http.ResponseWriter, r *http.Request) {
	auth, ok := a.mediaAuth(w, r)
	if !ok {
		return
	}
	body, err := mediaParseJSONBody(r)
	if err != nil {
		a.fail(w, 400, "请求体格式错误")
		return
	}
	userID := rowInt(auth.UserRow, "id")
	existing, err := a.queryRows("SELECT id FROM canvases WHERE user_id = ?", userID)
	if err != nil {
		a.mediaFailErr(w, err, "服务器内部错误")
		return
	}
	if len(existing) >= canvasMaxPerUser {
		a.fail(w, 400, "画布数量已达上限，请先删除不再使用的画布")
		return
	}
	title := canvasCleanTitle(str(body, "title"), "未命名画布")
	dataJSON := "{}"
	if raw, present := body["data"]; present && raw != nil {
		encoded, valid := canvasEncodeData(raw)
		if !valid {
			a.fail(w, 400, "画布数据格式错误或超出 2MB 上限")
			return
		}
		dataJSON = encoded
	}
	id := newID("cv")
	now := nowISO()
	if _, err := a.execSQL("INSERT INTO canvases (id, user_id, title, data_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
		id, userID, title, dataJSON, now, now); err != nil {
		a.mediaFailErr(w, err, "服务器内部错误")
		return
	}
	nodes, edges := canvasNodeCount(dataJSON)
	a.logActivity(auth.UserRow, "新建画布", "canvas", id, title, a.clientIP(r))
	a.json(w, 201, map[string]any{"canvas": map[string]any{"id": id, "title": title, "nodeCount": nodes, "edgeCount": edges, "createdAt": now, "updatedAt": now, "data": json.RawMessage(dataJSON)}})
}

func (a *App) handleCanvasGet(w http.ResponseWriter, r *http.Request) {
	auth, ok := a.mediaAuth(w, r)
	if !ok {
		return
	}
	row, found := a.canvasOwned(w, r, auth, r.PathValue("id"))
	if !found {
		return
	}
	a.json(w, 200, map[string]any{"canvas": canvasFull(row)})
}

func (a *App) handleCanvasPatch(w http.ResponseWriter, r *http.Request) {
	auth, ok := a.mediaAuth(w, r)
	if !ok {
		return
	}
	row, found := a.canvasOwned(w, r, auth, r.PathValue("id"))
	if !found {
		return
	}
	body, err := mediaParseJSONBody(r)
	if err != nil {
		a.fail(w, 400, "请求体格式错误")
		return
	}
	sets := []string{}
	args := []any{}
	if rawTitle, present := body["title"]; present {
		sets = append(sets, "title = ?")
		args = append(args, canvasCleanTitle(mediaJSString(rawTitle), str(row, "title")))
	}
	if rawData, present := body["data"]; present {
		encoded, valid := canvasEncodeData(rawData)
		if !valid {
			a.fail(w, 400, "画布数据格式错误或超出 2MB 上限")
			return
		}
		sets = append(sets, "data_json = ?")
		args = append(args, encoded)
	}
	if len(sets) == 0 {
		a.fail(w, 400, "没有可更新的内容")
		return
	}
	now := nowISO()
	canvasID := str(row, "id")
	sets = append(sets, "updated_at = ?")
	args = append(args, now, canvasID)
	if _, err := a.execSQL("UPDATE canvases SET "+strings.Join(sets, ", ")+" WHERE id = ?", args...); err != nil {
		a.mediaFailErr(w, err, "服务器内部错误")
		return
	}
	updated, found, err := a.queryRow("SELECT * FROM canvases WHERE id = ?", canvasID)
	if err != nil || !found {
		a.fail(w, 500, "画布更新后读取失败")
		return
	}
	a.json(w, 200, map[string]any{"canvas": canvasSummary(updated)})
}

func (a *App) handleCanvasDelete(w http.ResponseWriter, r *http.Request) {
	auth, ok := a.mediaAuth(w, r)
	if !ok {
		return
	}
	row, found := a.canvasOwned(w, r, auth, r.PathValue("id"))
	if !found {
		return
	}
	if _, err := a.execSQL("DELETE FROM canvases WHERE id = ?", str(row, "id")); err != nil {
		a.mediaFailErr(w, err, "服务器内部错误")
		return
	}
	a.logActivity(auth.UserRow, "删除画布", "canvas", str(row, "id"), str(row, "title"), a.clientIP(r))
	a.json(w, 200, map[string]any{"ok": true})
}

func (a *App) handleCanvasDuplicate(w http.ResponseWriter, r *http.Request) {
	auth, ok := a.mediaAuth(w, r)
	if !ok {
		return
	}
	row, found := a.canvasOwned(w, r, auth, r.PathValue("id"))
	if !found {
		return
	}
	userID := rowInt(auth.UserRow, "id")
	existing, err := a.queryRows("SELECT id FROM canvases WHERE user_id = ?", userID)
	if err != nil {
		a.mediaFailErr(w, err, "服务器内部错误")
		return
	}
	if len(existing) >= canvasMaxPerUser {
		a.fail(w, 400, "画布数量已达上限，请先删除不再使用的画布")
		return
	}
	id := newID("cv")
	now := nowISO()
	title := truncateRunes(str(row, "title")+" 副本", canvasMaxTitleRunes)
	if _, err := a.execSQL("INSERT INTO canvases (id, user_id, title, data_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
		id, userID, title, str(row, "data_json"), now, now); err != nil {
		a.mediaFailErr(w, err, "服务器内部错误")
		return
	}
	copied, _, _ := a.queryRow("SELECT * FROM canvases WHERE id = ?", id)
	a.json(w, 201, map[string]any{"canvas": canvasFull(copied)})
}
