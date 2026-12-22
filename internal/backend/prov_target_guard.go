// language: Go, file: internal/backend/prov_target_guard.go, target: Muguang Studio Go backend
package backend

import (
	"fmt"
	"net"
	"net/url"
	"strings"
)

// provDownloadTargetAllowed vets a URL the server is about to fetch itself.
//
// The target of a result download arrives from the provider's own response
// body, so it is attacker-influenced whenever a channel is misconfigured or
// the provider is hostile. Without a check the server will happily fetch
// http://127.0.0.1:<port>/ paths, which turns a channel credential into a
// read primitive against services bound to loopback (including this server
// and any local admin panel).
//
// Private and loopback targets are still permitted when they point at the
// channel's own base_url host. A self-hosted provider is a supported setup for
// a local studio tool, and its result URLs legitimately live on its own LAN
// address; blocking that outright would break real deployments. Anything else
// private is refused.
func provDownloadTargetAllowed(channel Row, target string) error {
	trimmed := strings.TrimSpace(target)
	if trimmed == "" {
		return fmt.Errorf("下载地址为空")
	}
	parsed, err := url.Parse(trimmed)
	if err != nil {
		return fmt.Errorf("下载地址无法解析")
	}
	if parsed.Scheme != "http" && parsed.Scheme != "https" {
		return fmt.Errorf("下载地址协议不受支持")
	}
	host := parsed.Hostname()
	if host == "" {
		return fmt.Errorf("下载地址缺少主机名")
	}
	if !provHostIsPrivate(host) {
		return nil
	}
	// Private or loopback: only the channel's own host is acceptable.
	if provSameOrSubdomain(host, provChannelHost(channel)) {
		return nil
	}
	return fmt.Errorf("下载地址指向内网主机，且与该渠道的接入地址不一致")
}

// provChannelHost extracts the hostname from a channel's configured base_url.
func provChannelHost(channel Row) string {
	base := strings.TrimSpace(provText(channel["base_url"]))
	if base == "" {
		return ""
	}
	parsed, err := url.Parse(base)
	if err != nil || parsed.Hostname() == "" {
		return ""
	}
	return parsed.Hostname()
}

// provSameOrSubdomain reports whether host equals base or is a subdomain of it.
// Comparison is case-insensitive and ignores a trailing dot, which is a valid
// absolute FQDN form.
func provSameOrSubdomain(host, base string) bool {
	if base == "" {
		return false
	}
	h := strings.TrimSuffix(strings.ToLower(host), ".")
	b := strings.TrimSuffix(strings.ToLower(base), ".")
	if h == b {
		return true
	}
	return strings.HasSuffix(h, "."+b)
}

// provHostIsPrivate decides whether a hostname resolves to a non-public
// destination. A name that is not an IP literal is treated as public: DNS
// rebinding is out of scope for a local tool, and resolving here would add a
// blocking lookup to the download path.
func provHostIsPrivate(host string) bool {
	clean := strings.TrimSpace(host)
	if clean == "" {
		return true
	}
	// A trailing dot is the absolute-FQDN form: "localhost." and "127.0.0.1."
	// resolve exactly like their dotless spellings, so strip it before any
	// comparison or parse.
	clean = strings.TrimRight(clean, ".")
	if clean == "" {
		return true
	}
	// Strip an IPv6 zone suffix ("fe80::1%eth0").
	if idx := strings.IndexByte(clean, '%'); idx >= 0 {
		clean = clean[:idx]
	}
	if strings.EqualFold(clean, "localhost") {
		return true
	}
	// Handle the numbered loopback names some resolvers accept.
	if strings.HasSuffix(strings.ToLower(clean), ".localhost") {
		return true
	}
	ip := net.ParseIP(clean)
	if ip == nil {
		return false
	}
	return adminIsPrivateIP(ip.String())
}
