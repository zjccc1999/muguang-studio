// language: Go, file: internal/backend/routes_helper.go, package backend
// Shared primitives for the admin / media / core route families.
//
// The three route files historically carried their own copy of a handful of
// primitives (string-in-slice test, LIKE escaping) that were byte-identical
// apart from the domain prefix. They live here once; the per-domain names stay
// as thin aliases so existing call sites and tests are untouched.
package backend

import "strings"

// strInSlice reports whether want occurs in list.
func strInSlice(list []string, want string) bool {
	for _, item := range list {
		if item == want {
			return true
		}
	}
	return false
}

// escapeLike escapes the SQL LIKE wildcards (\, %, _) in s so it can be used
// as a literal inside a `%...%` pattern with an ESCAPE '\' clause.
func escapeLike(s string) string {
	var b strings.Builder
	for _, r := range s {
		if r == '\\' || r == '%' || r == '_' {
			b.WriteByte('\\')
		}
		b.WriteRune(r)
	}
	return b.String()
}
