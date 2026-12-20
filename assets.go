// Package webassets embeds the built React frontend and built-in skills.
package webassets

import (
	"embed"
	"io/fs"
)

// Files contains the embedded frontend bundle and bundled skills data staged
// under webdist by scripts/build-go-frontend.mjs.
//
//go:embed all:webdist
var Files embed.FS

// WebFS returns the embedded frontend directory, or nil when no built index exists.
func WebFS() fs.FS {
	sub, err := fs.Sub(Files, "webdist/dist")
	if err != nil {
		return nil
	}
	if _, err := fs.Stat(sub, "index.html"); err != nil {
		return nil
	}
	return sub
}

// SkillsFS returns the embedded skills-data tree.
func SkillsFS() fs.FS {
	sub, err := fs.Sub(Files, "webdist/skills-data")
	if err != nil {
		return nil
	}
	return sub
}
