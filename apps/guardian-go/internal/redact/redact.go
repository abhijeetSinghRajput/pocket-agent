// Package redact removes anything secret-shaped from text that leaves the PC (the diagnostics
// bundle) and the Windows user name from paths: a port of guardian/redact.ts. The rules are the
// TypeScript regular expressions themselves, run by a JavaScript-compatible matcher
// (jsregexp.go), in the same order; redact.json pins the output text exactly.
package redact

import (
	"os"
	"os/user"
	"regexp"
	"strings"
	"sync"

	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/js"
)

// Redacted is REDACTED.
const Redacted = "[redacted]"

type rule struct {
	re   *jsRegexp
	with func(match []uint16, groups [][]uint16) []uint16
}

func r(pattern, flags, replacement string) rule {
	return rule{re: mustCompile(pattern, flags), with: template(replacement)}
}

// RULES of redact.ts, in order: the specific shapes first, the generic blobs last.
var rules = []rule{
	// Chat fragments in logs: the rest of the line is blanked.
	r(`(sent something unreadable: ).*`, "g", "$1"+Redacted),
	r(`(\bhost .*? started \(PID \d+\): ).*`, "g", "$1"+Redacted),
	r(`("text"\s*:\s*).*`, "g", "$1"+Redacted),
	// PEM private keys, whole.
	r(`-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)`, "g", Redacted),
	// The device credential header: PocketAgent-Device <uuid>:<secret>.
	r(`(PocketAgent-Device\s+[0-9a-fA-F-]{36}:)[A-Za-z0-9_\-+/=]+`, "g", "$1"+Redacted),
	// Credentials in URLs: scheme://user:password@host.
	r(`([a-z][a-z0-9+.-]*:\/\/)[^\s/@:"']+:[^\s/@"']+@`, "gi", "$1"+Redacted+"@"),
	// JWTs (and JWT-shaped tokens).
	r(`\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]*`, "g", Redacted),
	// Provider tokens.
	r(`\bya29\.[A-Za-z0-9._-]+`, "g", Redacted),
	r(`\b1\/\/[0-9A-Za-z_-]{20,}`, "g", Redacted),
	r(`\bAIza[0-9A-Za-z_-]{30,}`, "g", Redacted),
	r(`\bgh[pousr]_[A-Za-z0-9]{20,}`, "g", Redacted),
	r(`\bgithub_pat_[A-Za-z0-9_]{20,}`, "g", Redacted),
	r(`\bglpat-[A-Za-z0-9_-]{16,}`, "g", Redacted),
	r(`\bsk-[A-Za-z0-9_-]{16,}`, "g", Redacted),
	r(`\b[rp]k_(live|test)_[A-Za-z0-9]{16,}`, "g", Redacted),
	r(`\bxox[abprs]-[A-Za-z0-9-]{10,}`, "g", Redacted),
	r(`\b(AKIA|ASIA)[0-9A-Z]{16}\b`, "g", Redacted),
	r(`\bnpm_[A-Za-z0-9]{30,}`, "g", Redacted),
	// Authorization schemes.
	r(`\b(Bearer|Basic|Token|Digest)\s+[A-Za-z0-9._~+/=-]{8,}`, "gi", "$1 "+Redacted),
	// Cookies: the whole value list.
	r(`\b((?:set-)?cookie["']?\s*[:=]\s*)[^\r\n]+`, "gi", "$1"+Redacted),
	// key = value / "key": "value" for names that hold secrets.
	r(`\b(access_token|refresh_token|id_token|client_secret|api[_-]?key|apikey|auth[_-]?token|token|secret|password|passwd|pwd|private[_-]?key|signature|authorization|x-api-key|deviceSecret|secretKey|accessKey)(["']?\s*[:=]\s*["']?)(?!(?:Bearer|Basic|Token|Digest|PocketAgent-Device)\s)(?!\[redacted\])([^\s"',;&}]{4,})`,
		"gi", "$1$2"+Redacted),
	// Email addresses.
	r(`[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}`, "g", "<email>"),
	// Long hex (hashes, keys).
	r(`(?<![A-Za-z0-9])[0-9a-fA-F]{32,}(?![A-Za-z0-9])`, "g", Redacted),
	// Long base64 / base64url blobs: mixed case and a digit, as random text always has.
	{re: mustCompile(`(?<![A-Za-z0-9+/_=-])[A-Za-z0-9+/_-]{32,}={0,2}(?![A-Za-z0-9+/_=-])`, "g"), with: blob},
}

var (
	uuidRe      = regexp.MustCompile(`^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$`)
	base64urlRe = regexp.MustCompile(`^[A-Za-z0-9_-]+$`)
)

// blob decides the base64 rule's matches: a UUID stays; exactly the device secret's shape (43
// base64url characters) goes with two character classes; anything else needs all three.
func blob(match []uint16, _ [][]uint16) []uint16 {
	m := js.FromUTF16(match) // ASCII only (the rule's class)
	if uuidRe.MatchString(m) {
		return match
	}
	classes := 0
	for _, c := range []string{"abcdefghijklmnopqrstuvwxyz", "ABCDEFGHIJKLMNOPQRSTUVWXYZ", "0123456789"} {
		if strings.ContainsAny(m, c) {
			classes++
		}
	}
	if len(match) == 43 && base64urlRe.MatchString(m) {
		if classes >= 2 {
			return js.ToUTF16(Redacted)
		}
		return match
	}
	if classes == 3 {
		return js.ToUTF16(Redacted)
	}
	return match
}

// escapeRe is redact.ts escapeRe: s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').
func escapeRe(s string) string {
	var out []uint16
	for _, c := range js.ToUTF16(s) {
		if c < 0x80 && strings.ContainsRune(`.*+?^${}()|[]\`, rune(c)) {
			out = append(out, '\\')
		}
		out = append(out, c)
	}
	return js.FromUTF16(out)
}

var (
	toUser    = template("$1<user>")
	nameCache sync.Map // user name -> [2]*jsRegexp
)

// nameRules are the two user-name rules of redact(): in profile paths, then after a slash or
// backslash (compiled once per name).
func nameRules(name string) [2]*jsRegexp {
	if v, ok := nameCache.Load(name); ok {
		return v.([2]*jsRegexp)
	}
	n := escapeRe(name)
	re := [2]*jsRegexp{
		mustCompile(`([A-Za-z]:[\\/]+Users[\\/]+)`+n+`(?=[\\/"'\s]|$)`, "gi"),
		mustCompile(`([\\/])`+n+`(?![A-Za-z0-9_.-])`, "gi"),
	}
	nameCache.Store(name, re)
	return re
}

var otherProfiles = r(`([A-Za-z]:[\\/]+Users[\\/]+)(?!<user>|Public[\\/]|Default[\\/])[^\\/"'\s<>]+`, "gi", "$1<user>")

// CurrentUserNames is currentUserNames(): %USERNAME% and the account's user name (without its
// domain, as os.userInfo() gives it), each when at least 2 characters long.
func CurrentUserNames() []string {
	var names []string
	add := func(n string) {
		if js.Len16(n) < 2 {
			return
		}
		for _, x := range names {
			if x == n {
				return
			}
		}
		names = append(names, n)
	}
	add(os.Getenv("USERNAME"))
	if u, err := user.Current(); err == nil {
		name := u.Username
		if i := strings.LastIndexByte(name, '\\'); i >= 0 {
			name = name[i+1:]
		}
		add(name)
	}
	return names
}

// Redact is redact(text, {userNames}): the rules in order, then each user name (in profile
// paths, then wherever it follows a slash or backslash), then any other C:\Users\<name>. A nil
// userNames means this process's user (CurrentUserNames).
func Redact(text string, userNames []string) string {
	out := text
	for _, ru := range rules {
		out = ru.re.replaceAll(out, ru.with)
	}
	if userNames == nil {
		userNames = CurrentUserNames()
	}
	for _, name := range userNames {
		re := nameRules(name)
		out = re[0].replaceAll(out, toUser)
		out = re[1].replaceAll(out, toUser)
	}
	return otherProfiles.re.replaceAll(out, otherProfiles.with)
}
