package guardian

import (
	"crypto/ed25519"
	"crypto/x509"
	"net/url"
	"os"
	"regexp"
	"strings"
	"sync"

	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/js"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/names"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/sig"
	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/winpath"
)

// PinnedAPIHosts is PINNED_API_HOSTS (trust.ts): fix-api-url only ever sets config.json's apiUrl
// to the Guardian's own endpoint when its host is one of these (or a loopback test API).
var PinnedAPIHosts = []string{"pocket-agent-api.onrender.com"}

var loopbackV4 = regexp.MustCompile(`^127\.[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}$`)

// hostname is new URL(u).hostname, lower case; ok is false when it does not parse.
func hostname(u string) (*url.URL, string, bool) {
	p, err := url.Parse(u)
	if err != nil || p.Scheme == "" {
		return nil, "", false
	}
	return p, strings.ToLower(p.Hostname()), true
}

// IsLoopbackURL is isLoopbackUrl(url): 127.0.0.0/8, ::1 or localhost.
func IsLoopbackURL(u string) bool {
	if u == "" {
		return false
	}
	_, h, ok := hostname(u)
	return ok && (h == "localhost" || h == "::1" || loopbackV4.MatchString(h))
}

// IsPinnedAPIURL is isPinnedApiUrl(url): https and a pinned host.
func IsPinnedAPIURL(u string) bool {
	if u == "" {
		return false
	}
	p, h, ok := hostname(u)
	if !ok || p.Scheme != "https" {
		return false
	}
	for _, x := range PinnedAPIHosts {
		if x == h {
			return true
		}
	}
	return false
}

// GuardianAPIURL is guardianApiUrl(home): guardian.json's first endpoint (a non-empty string),
// else config.json's apiUrl.
func GuardianAPIURL(home string) string {
	if v, err := readJSONFile(names.GuardianConfigFile(home)); err == nil {
		if o, ok := v.(*js.Object); ok {
			if a, ok := o.Value("endpoints").([]any); ok && len(a) > 0 {
				if s, ok := a[0].(string); ok && s != "" {
					return s
				}
			}
		}
	}
	if v, err := readJSONFile(winpath.Join(home, "config.json")); err == nil {
		if o, ok := v.(*js.Object); ok {
			s, _ := o.Value("apiUrl").(string)
			return s
		}
	}
	return ""
}

var (
	warnedMu sync.Mutex
	warned   = map[string]bool{}
)

// TestOverridesAllowed is testOverridesAllowed(home, log, what): test overrides
// (<home>/guardian/test-*.json, POCKET_AGENT_GUARDIAN_TIMING) are honoured only by a Guardian
// whose API is a loopback URL. A production Guardian ignores them and says so once per file.
func TestOverridesAllowed(home string, log func(string), what string) bool {
	if IsLoopbackURL(GuardianAPIURL(home)) {
		return true
	}
	if log != nil && what != "" {
		warnedMu.Lock()
		seen := warned[what]
		warnedMu.Unlock()
		if !seen {
			present := false
			if strings.HasPrefix(what, "POCKET_AGENT_") {
				_, present = os.LookupEnv(what)
			} else {
				present = exists(winpath.Join(names.GuardianDir(home), what))
			}
			if present {
				warnedMu.Lock()
				warned[what] = true
				warnedMu.Unlock()
				log(what + " ignored: test overrides are honoured only when the API is a loopback URL")
			}
		}
	}
	return false
}

// ResetTestOverrideWarnings is resetTestOverrideWarnings (tests only).
func ResetTestOverrideWarnings() {
	warnedMu.Lock()
	warned = map[string]bool{}
	warnedMu.Unlock()
}

// PinnedActionKeys is PINNED_ACTION_KEYS (action-keys.ts): keyId → base64 SPKI.
var PinnedActionKeys = map[string]string{
	"ga-2026-12": "MCowBQYDK2VwAyEACIg7Ig9ICyxsU5tB4egRCvvOt66CezrRZS5YLj42u/A=",
}

// PinnedReleaseKeys is PINNED_RELEASE_KEYS (release-keys.ts).
var PinnedReleaseKeys = map[string]string{
	"gr-2026-12": "MCowBQYDK2VwAyEAzeUJu8SWeX3Ec52IOvuvDkVjAPjFXcHwGTpJtZsBojU=",
}

// TestActionKeysFile is testActionKeysFile(home).
func TestActionKeysFile(home string) string {
	return winpath.Join(names.GuardianDir(home), "test-action-keys.json")
}

// TestReleaseKeysFile is testReleaseKeysFile(home).
func TestReleaseKeysFile(home string) string {
	return winpath.Join(names.GuardianDir(home), "test-release-keys.json")
}

var keyIDRe = regexp.MustCompile(`^[A-Za-z0-9_-]{4,64}$`)

// ActionKeys is actionKeys(home, log): the pinned action keys, plus test keys on a loopback API.
func ActionKeys(home string, log func(string)) sig.Keys {
	return LoadPinnedKeys(TestActionKeysFile(home), PinnedActionKeys,
		TestOverridesAllowed(home, log, "test-action-keys.json"))
}

// ReleaseKeys is releaseKeys(home, log): the pinned release keys, plus test keys on a loopback API.
func ReleaseKeys(home string, log func(string)) sig.Keys {
	return LoadPinnedKeys(TestReleaseKeysFile(home), PinnedReleaseKeys,
		TestOverridesAllowed(home, log, "test-release-keys.json"))
}

// LoadPinnedKeys is loadPinnedKeys(testFile, pinned, allowTestKeys): the pinned keys plus the
// string entries of the test file (never replacing a pinned one); ids must match KEY_ID and keys
// must be Ed25519.
func LoadPinnedKeys(testFile string, pinned map[string]string, allowTestKeys bool) sig.Keys {
	all := map[string]string{}
	if allowTestKeys && exists(testFile) {
		if v, err := readJSONFile(testFile); err == nil {
			if o, ok := v.(*js.Object); ok {
				for _, id := range o.Keys() {
					if s, ok := o.Value(id).(string); ok {
						all[id] = s
					}
				}
			} else if a, ok := v.([]any); ok {
				for i, x := range a {
					if s, ok := x.(string); ok {
						all[js.NumberToString(float64(i))] = s
					}
				}
			}
		}
	}
	for id, k := range pinned {
		all[id] = k
	}
	keys := sig.Keys{}
	for id, der := range all {
		if !keyIDRe.MatchString(id) {
			continue
		}
		// Buffer.from(der, 'base64') is lenient; createPublicKey then wants a DER SPKI.
		if k, err := x509.ParsePKIXPublicKey(js.DecodeBase64(der)); err == nil {
			if pk, ok := k.(ed25519.PublicKey); ok {
				keys[id] = pk
			}
		}
	}
	return keys
}
