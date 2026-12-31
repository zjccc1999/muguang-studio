package backend

import "strings"

// Helpers shared by the admin create/update payload normalizers
// (channels, LLM channels, skills). Each resolves one field the same way:
// start from the existing row when updating, then apply the JSON override.

// adminInputField returns the existing column value, overridden by a non-nil body value.
func adminInputField[T any](body map[string]any, key string, existing Row, column string, fallback T, fromRow func(Row, string) T, fromBody func(any) T) T {
	value := fallback
	if existing != nil {
		value = fromRow(existing, column)
	}
	if v, ok := body[key]; ok && v != nil {
		value = fromBody(v)
	}
	return value
}

// adminRawField returns the raw body override, else the existing string column, else nil.
func adminRawField(body map[string]any, key string, existing Row, column string) any {
	if v, ok := body[key]; ok && v != nil {
		return v
	}
	if existing != nil {
		return str(existing, column)
	}
	return nil
}

// adminJSONField resolves a JSON-encoded column: the parsed existing value, overridden by a non-nil body value.
func adminJSONField(body map[string]any, key string, existing Row, column string, fallback any) any {
	value := fallback
	if existing != nil {
		value = jsonValue(str(existing, column), fallback)
	}
	if v, ok := body[key]; ok && v != nil {
		value = v
	}
	return value
}

// adminInputEnabled resolves the 0/1 enabled flag shared by admin resources.
func adminInputEnabled(body map[string]any, existing Row) int {
	enabled := 1
	if existing != nil && !rowBool(existing, "enabled") {
		enabled = 0
	}
	if v, ok := body["enabled"]; ok {
		if adminTruthy(v) {
			return 1
		}
		return 0
	}
	return enabled
}

func adminRowInt(row Row, column string) int {
	return int(rowInt(row, column))
}

// adminWouldRemoveLastAdmin reports whether existing is the only active admin,
// so demoting or disabling it must be refused.
func (a *App) adminWouldRemoveLastAdmin(existing Row) bool {
	if str(existing, "role") != "admin" || str(existing, "status") != "active" {
		return false
	}
	countRow, _, _ := a.queryRow("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND status = 'active'")
	return rowInt(countRow, "n") <= 1
}

// adminFilterChoices keeps the allowed values of a model option list: optional
// alias rewrite and upper-casing before the allow-list check, de-duplicated,
// with fallback when nothing survives.
func adminFilterChoices(raw any, allowed, fallback []string, upper bool, aliases map[string]string) []string {
	out := []string{}
	if list, ok := adminStringList(raw); ok {
		for _, item := range list {
			if alias, has := aliases[item]; has {
				item = alias
			}
			if upper {
				item = strings.ToUpper(item)
			}
			if adminContains(allowed, item) {
				out = append(out, item)
			}
		}
	}
	if out = adminUniqueStrings(out); len(out) > 0 {
		return out
	}
	return fallback
}
