// Package version exposes the build identity of the Go edition.
package version

// Version is the semantic version of the Go edition. Release builds may
// override it with -ldflags "-X github.com/zjccc1999/muguang-studio/internal/version.Version=x.y.z".
var Version = "1.0.2"

// Edition identifies this implementation as the Go edition.
const Edition = "go"
