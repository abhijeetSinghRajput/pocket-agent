// Package winpath is Node's path.win32 (resolve, join, normalize), as the TypeScript Guardian
// uses it on Windows: lock names, task names and the task-action check hash or compare paths
// after path.resolve, so the Go Guardian must produce the very same text. Ported from the
// Node 24 sources (lib/path.js), including the reserved device name handling of normalize and
// join (CON:, COM1:, ...).
//
// Indexes are byte offsets: every character these functions look at (separators, '.', ':',
// drive letters) is ASCII, so the result is the same as JavaScript's UTF-16 indexing.
package winpath

import (
	"os"
	"strings"
)

// Sep is path.win32.sep.
const Sep = `\`

func isSep(c byte) bool { return c == '\\' || c == '/' }

func isDeviceRoot(c byte) bool { return (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') }

var reservedNames = map[string]bool{
	"CON": true, "PRN": true, "AUX": true, "NUL": true,
	"COM1": true, "COM2": true, "COM3": true, "COM4": true, "COM5": true, "COM6": true, "COM7": true,
	"COM8": true, "COM9": true, "LPT1": true, "LPT2": true, "LPT3": true, "LPT4": true, "LPT5": true,
	"LPT6": true, "LPT7": true, "LPT8": true, "LPT9": true,
	"COM¹": true, "COM²": true, "COM³": true, "LPT¹": true, "LPT²": true, "LPT³": true,
}

// isReservedName is Node's isWindowsReservedName(path, colonIndex): the text before the colon,
// in upper case, is a reserved device name.
func isReservedName(p string, colon int) bool {
	if colon < 0 {
		colon = len(p) - 1 // slice(0, -1)
		if colon < 0 {
			colon = 0
		}
	}
	return reservedNames[strings.ToUpper(p[:colon])]
}

// normalizeString is Node's normalizeString(path, allowAboveRoot, '\\', isPathSeparator).
func normalizeString(path string, allowAboveRoot bool) string {
	res := ""
	lastSegmentLength := 0
	lastSlash := -1
	dots := 0
	var code byte
	for i := 0; i <= len(path); i++ {
		if i < len(path) {
			code = path[i]
		} else if isSep(code) {
			break
		} else {
			code = '/'
		}
		if isSep(code) {
			if lastSlash == i-1 || dots == 1 {
				// NOOP
			} else if dots == 2 {
				if len(res) < 2 || lastSegmentLength != 2 || res[len(res)-1] != '.' || res[len(res)-2] != '.' {
					if len(res) > 2 {
						idx := strings.LastIndex(res, Sep)
						if idx == -1 {
							res = ""
							lastSegmentLength = 0
						} else {
							res = res[:idx]
							lastSegmentLength = len(res) - 1 - strings.LastIndex(res, Sep)
						}
						lastSlash = i
						dots = 0
						continue
					} else if len(res) != 0 {
						res = ""
						lastSegmentLength = 0
						lastSlash = i
						dots = 0
						continue
					}
				}
				if allowAboveRoot {
					if len(res) > 0 {
						res += Sep + ".."
					} else {
						res = ".."
					}
					lastSegmentLength = 2
				}
			} else {
				if len(res) > 0 {
					res += Sep + path[lastSlash+1:i]
				} else {
					res = path[lastSlash+1 : i]
				}
				lastSegmentLength = i - lastSlash - 1
			}
			lastSlash = i
			dots = 0
		} else if code == '.' && dots != -1 {
			dots++
		} else {
			dots = -1
		}
	}
	return res
}

// Cwd is process.cwd() for Resolve (a variable so tests can pin it).
var Cwd = func() string {
	d, err := os.Getwd()
	if err != nil {
		return ""
	}
	return d
}

// Getenv reads the drive-specific working directories (=C:) for Resolve.
var Getenv = os.Getenv

// Resolve is path.win32.resolve(...paths).
func Resolve(paths ...string) string {
	resolvedDevice := ""
	resolvedTail := ""
	resolvedAbsolute := false
	for i := len(paths) - 1; i >= -1; i-- {
		var path string
		if i >= 0 {
			path = paths[i]
			if path == "" {
				continue
			}
		} else if resolvedDevice == "" {
			path = Cwd()
			if len(paths) == 0 || (len(paths) == 1 && (paths[0] == "" || paths[0] == ".") && len(path) > 0 && isSep(path[0])) {
				return strings.ReplaceAll(path, "/", `\`)
			}
		} else {
			path = Getenv("=" + resolvedDevice)
			if path == "" {
				path = Cwd()
			}
			if strings.ToLower(sliceJS(path, 0, 2)) != strings.ToLower(resolvedDevice) && len(path) > 2 && path[2] == '\\' {
				path = resolvedDevice + `\`
			}
		}

		l := len(path)
		rootEnd := 0
		device := ""
		isAbsolute := false
		code := byte(0)
		if l > 0 {
			code = path[0]
		}
		if l == 1 {
			if isSep(code) {
				rootEnd = 1
				isAbsolute = true
			}
		} else if isSep(code) {
			isAbsolute = true
			if isSep(path[1]) {
				j := 2
				last := j
				for j < l && !isSep(path[j]) {
					j++
				}
				if j < l && j != last {
					firstPart := path[last:j]
					last = j
					for j < l && isSep(path[j]) {
						j++
					}
					if j < l && j != last {
						last = j
						for j < l && !isSep(path[j]) {
							j++
						}
						if j == l || j != last {
							if firstPart != "." && firstPart != "?" {
								device = `\\` + firstPart + `\` + path[last:j]
								rootEnd = j
							} else {
								device = `\\` + firstPart
								rootEnd = 4
							}
						}
					}
				}
			} else {
				rootEnd = 1
			}
		} else if l > 1 && isDeviceRoot(code) && path[1] == ':' {
			device = path[:2]
			rootEnd = 2
			if l > 2 && isSep(path[2]) {
				isAbsolute = true
				rootEnd = 3
			}
		}

		if device != "" {
			if resolvedDevice != "" {
				if strings.ToLower(device) != strings.ToLower(resolvedDevice) {
					continue
				}
			} else {
				resolvedDevice = device
			}
		}

		if resolvedAbsolute {
			if resolvedDevice != "" {
				break
			}
		} else {
			resolvedTail = path[rootEnd:] + `\` + resolvedTail
			resolvedAbsolute = isAbsolute
			if isAbsolute && resolvedDevice != "" {
				break
			}
		}
	}

	resolvedTail = normalizeString(resolvedTail, !resolvedAbsolute)
	if resolvedAbsolute {
		return resolvedDevice + `\` + resolvedTail
	}
	if s := resolvedDevice + resolvedTail; s != "" {
		return s
	}
	return "."
}

// Normalize is path.win32.normalize(path).
func Normalize(path string) string {
	l := len(path)
	if l == 0 {
		return "."
	}
	rootEnd := 0
	device := ""
	hasDevice := false
	isAbsolute := false
	code := path[0]
	if l == 1 {
		if code == '/' {
			return `\`
		}
		return path
	}
	if isSep(code) {
		isAbsolute = true
		if isSep(path[1]) {
			j := 2
			last := j
			for j < l && !isSep(path[j]) {
				j++
			}
			if j < l && j != last {
				firstPart := path[last:j]
				last = j
				for j < l && isSep(path[j]) {
					j++
				}
				if j < l && j != last {
					last = j
					for j < l && !isSep(path[j]) {
						j++
					}
					if j == l || j != last {
						if firstPart == "." || firstPart == "?" {
							device, hasDevice = `\\`+firstPart, true
							rootEnd = 4
							colon := strings.IndexByte(path, ':')
							possible := sliceJS(path, 4, colon+1)
							if isReservedName(possible, len(possible)-1) {
								device = `\\?\` + possible
								rootEnd = 4 + len(possible)
							}
						} else if j == l {
							return `\\` + firstPart + `\` + path[last:] + `\`
						} else {
							device, hasDevice = `\\`+firstPart+`\`+path[last:j], true
							rootEnd = j
						}
					}
				}
			}
		} else {
			rootEnd = 1
		}
	} else {
		colon := strings.IndexByte(path, ':')
		if colon > 0 {
			if isDeviceRoot(code) && colon == 1 {
				device, hasDevice = path[:2], true
				rootEnd = 2
				if l > 2 && isSep(path[2]) {
					isAbsolute = true
					rootEnd = 3
				}
			} else if isReservedName(path, colon) {
				device, hasDevice = path[:colon+1], true
				rootEnd = colon + 1
			}
		}
	}

	tail := ""
	if rootEnd < l {
		tail = normalizeString(path[rootEnd:], !isAbsolute)
	}
	if tail == "" && !isAbsolute {
		tail = "."
	}
	if tail != "" && isSep(path[l-1]) {
		tail += `\`
	}
	if !isAbsolute && !hasDevice && strings.Contains(path, ":") {
		// CVE-2024-36139: a relative result must not read as an absolute path.
		if len(tail) >= 2 && isDeviceRoot(tail[0]) && tail[1] == ':' {
			return `.\` + tail
		}
		for index := strings.IndexByte(path, ':'); index != -1; {
			if index == l-1 || isSep(path[index+1]) {
				return `.\` + tail
			}
			next := strings.IndexByte(path[index+1:], ':')
			if next == -1 {
				break
			}
			index += 1 + next
		}
	}
	if isReservedName(path, strings.IndexByte(path, ':')) {
		return `.\` + device + tail
	}
	if !hasDevice {
		if isAbsolute {
			return `\` + tail
		}
		return tail
	}
	if isAbsolute {
		return device + `\` + tail
	}
	return device + tail
}

// sliceJS is String.prototype.slice(start, end) on bytes (end may be 0 or before start).
func sliceJS(s string, start, end int) string {
	if end > len(s) {
		end = len(s)
	}
	if start > len(s) {
		start = len(s)
	}
	if end <= start {
		return ""
	}
	return s[start:end]
}

// Join is path.win32.join(...paths).
func Join(paths ...string) string {
	var parts []string
	for _, p := range paths {
		if p != "" {
			parts = append(parts, p)
		}
	}
	if len(parts) == 0 {
		return "."
	}
	firstPart := parts[0]
	joined := strings.Join(parts, `\`)
	needsReplace := true
	slashCount := 0
	if isSep(firstPart[0]) {
		slashCount++
		if len(firstPart) > 1 && isSep(firstPart[1]) {
			slashCount++
			if len(firstPart) > 2 {
				if isSep(firstPart[2]) {
					slashCount++
				} else {
					needsReplace = false
				}
			}
		}
	}
	if needsReplace {
		for slashCount < len(joined) && isSep(joined[slashCount]) {
			slashCount++
		}
		if slashCount >= 2 {
			joined = `\` + joined[slashCount:]
		}
	}
	// Skip normalization when a part is a reserved device name with a colon.
	for _, p := range strings.Split(joined, `\`) {
		if p == "" {
			continue
		}
		if c := strings.IndexByte(p, ':'); c != -1 && isReservedName(p, c) {
			return strings.ReplaceAll(joined, "/", `\`)
		}
	}
	return Normalize(joined)
}
