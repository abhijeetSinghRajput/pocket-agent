// Package js reproduces the JavaScript semantics the TypeScript Guardian relies on, so the Go
// Guardian computes byte-identical results: String.prototype methods over UTF-16 code units,
// toLowerCase, JSON.parse / JSON.stringify, Number(), Date.parse and toISOString, and Node's
// lenient base64 decoder.
//
// Strings: a JavaScript string is a sequence of UTF-16 code units and may hold lone surrogates.
// Here such a string is a Go string in WTF-8: UTF-8, except that a lone surrogate is encoded as
// its own 3-byte sequence (ED A0..BF xx). Every valid UTF-8 string is valid WTF-8, and every
// function in this package accepts and returns WTF-8. Use EncodeUTF8 for the bytes Node would
// write (Buffer.from(s, 'utf8'): lone surrogates become U+FFFD) and DecodeUTF8 for what Node
// reads (readFileSync(f, 'utf8')).
package js

import (
	"strings"
	"unicode"
	"unicode/utf8"
)

// decodeRune decodes one code point of a WTF-8 string at s[i:]. Lone surrogates come back as
// their code point (0xD800..0xDFFF). Bytes that are not WTF-8 come back as U+FFFD, size 1.
func decodeRune(s string, i int) (rune, int) {
	if i+2 < len(s) && s[i] == 0xED && s[i+1] >= 0xA0 && s[i+1] <= 0xBF && s[i+2] >= 0x80 && s[i+2] <= 0xBF {
		return rune(0xD000) | rune(s[i+1]&0x3F)<<6 | rune(s[i+2]&0x3F), 3
	}
	r, n := utf8.DecodeRuneInString(s[i:])
	return r, n
}

// appendRune appends a code point to a WTF-8 buffer (surrogates encoded on their own).
func appendRune(b []byte, r rune) []byte {
	if r >= 0xD800 && r <= 0xDFFF {
		return append(b, 0xED, byte(0x80|(r>>6)&0x3F), byte(0x80|r&0x3F))
	}
	return utf8.AppendRune(b, r)
}

// codePoints splits a WTF-8 string into code points.
func codePoints(s string) []rune {
	out := make([]rune, 0, len(s))
	for i := 0; i < len(s); {
		r, n := decodeRune(s, i)
		out = append(out, r)
		i += n
	}
	return out
}

// ToUTF16 returns the UTF-16 code units of a WTF-8 string (what JavaScript stores).
func ToUTF16(s string) []uint16 {
	out := make([]uint16, 0, len(s))
	for i := 0; i < len(s); {
		r, n := decodeRune(s, i)
		i += n
		if r >= 0x10000 {
			r -= 0x10000
			out = append(out, uint16(0xD800+(r>>10)), uint16(0xDC00+(r&0x3FF)))
		} else {
			out = append(out, uint16(r))
		}
	}
	return out
}

// FromUTF16 builds the WTF-8 string of UTF-16 code units: surrogate pairs combine, lone
// surrogates are kept.
func FromUTF16(u []uint16) string {
	b := make([]byte, 0, len(u))
	for i := 0; i < len(u); i++ {
		c := rune(u[i])
		if c >= 0xD800 && c <= 0xDBFF && i+1 < len(u) && u[i+1] >= 0xDC00 && u[i+1] <= 0xDFFF {
			c = 0x10000 + (c-0xD800)<<10 + (rune(u[i+1]) - 0xDC00)
			i++
		}
		b = appendRune(b, c)
	}
	return string(b)
}

// Len16 is JavaScript's String.prototype.length: the number of UTF-16 code units.
func Len16(s string) int {
	n := 0
	for i := 0; i < len(s); {
		r, size := decodeRune(s, i)
		i += size
		if r >= 0x10000 {
			n += 2
		} else {
			n++
		}
	}
	return n
}

// Slice16 is JavaScript's String.prototype.slice(start, end) over UTF-16 code units (negative
// indexes count from the end; a surrogate pair can be split, leaving a lone surrogate).
func Slice16(s string, start, end int) string {
	u := ToUTF16(s)
	n := len(u)
	clamp := func(x int) int {
		if x < 0 {
			x += n
			if x < 0 {
				x = 0
			}
		}
		if x > n {
			x = n
		}
		return x
	}
	a, b := clamp(start), clamp(end)
	if a >= b {
		return ""
	}
	return FromUTF16(u[a:b])
}

// SliceFrom16 is s.slice(start) (to the end).
func SliceFrom16(s string, start int) string { return Slice16(s, start, Len16(s)) }

// Compare16 compares two strings by UTF-16 code units, as Array.prototype.sort does without a
// comparator (and as the < operator does on strings): -1, 0 or 1.
func Compare16(a, b string) int {
	ua, ub := ToUTF16(a), ToUTF16(b)
	for i := 0; i < len(ua) && i < len(ub); i++ {
		if ua[i] != ub[i] {
			if ua[i] < ub[i] {
				return -1
			}
			return 1
		}
	}
	switch {
	case len(ua) < len(ub):
		return -1
	case len(ua) > len(ub):
		return 1
	}
	return 0
}

// EncodeUTF8 is Buffer.from(s, 'utf8'): the UTF-8 bytes of s, each lone surrogate as U+FFFD.
func EncodeUTF8(s string) []byte {
	b := make([]byte, 0, len(s))
	for i := 0; i < len(s); {
		r, n := decodeRune(s, i)
		i += n
		if r >= 0xD800 && r <= 0xDFFF {
			r = utf8.RuneError
		}
		b = utf8.AppendRune(b, r)
	}
	return b
}

// DecodeUTF8 is Node's buffer.toString('utf8') (the WHATWG decoder): every maximal ill-formed
// subsequence becomes one U+FFFD. A byte order mark is kept (readFileSync does not strip it).
func DecodeUTF8(b []byte) string {
	if utf8.Valid(b) {
		return string(b)
	}
	out := make([]byte, 0, len(b)+8)
	bad := func() { out = utf8.AppendRune(out, utf8.RuneError) }
	for i := 0; i < len(b); {
		c := b[i]
		if c < 0x80 {
			out = append(out, c)
			i++
			continue
		}
		need, lo, hi := 0, byte(0x80), byte(0xBF)
		switch {
		case c >= 0xC2 && c <= 0xDF:
			need = 1
		case c == 0xE0:
			need, lo = 2, 0xA0
		case c == 0xED:
			need, hi = 2, 0x9F
		case c >= 0xE1 && c <= 0xEF:
			need = 2
		case c == 0xF0:
			need, lo = 3, 0x90
		case c == 0xF4:
			need, hi = 3, 0x8F
		case c >= 0xF1 && c <= 0xF3:
			need = 3
		default:
			bad()
			i++
			continue
		}
		j := i + 1
		ok := true
		for k := 0; k < need; k++ {
			if j >= len(b) || b[j] < lo || b[j] > hi {
				ok = false
				break
			}
			lo, hi = 0x80, 0xBF
			j++
		}
		if !ok {
			bad()
			i = j // the offending byte (or the end) is looked at again
			continue
		}
		out = append(out, b[i:j]...)
		i = j
	}
	return string(out)
}

// isJSWhitespace is the WhiteSpace and LineTerminator set String.prototype.trim removes.
func isJSWhitespace(r rune) bool {
	switch r {
	case '\t', '\n', '\v', '\f', '\r', ' ', 0xA0, 0x1680, 0x2028, 0x2029, 0x202F, 0x205F, 0x3000, 0xFEFF:
		return true
	}
	return r >= 0x2000 && r <= 0x200A
}

// Trim is String.prototype.trim.
func Trim(s string) string {
	return strings.TrimFunc(s, isJSWhitespace)
}

// ToLower is String.prototype.toLowerCase: the locale-independent full Unicode lower case
// mapping. It differs from strings.ToLower in two places: U+0130 (İ) becomes "i̇", and a
// capital sigma at the end of a word becomes the final sigma ς (U+03C2).
func ToLower(s string) string {
	cps := codePoints(s)
	b := make([]byte, 0, len(s))
	for i, r := range cps {
		switch {
		case r == 0x130:
			b = append(b, 'i', 0xCC, 0x87)
		case r == 0x3A3:
			if finalSigma(cps, i) {
				b = appendRune(b, 0x3C2)
			} else {
				b = appendRune(b, 0x3C3)
			}
		case r >= 0xD800 && r <= 0xDFFF:
			b = appendRune(b, r)
		default:
			b = appendRune(b, unicode.ToLower(r))
		}
	}
	return string(b)
}

// finalSigma is the Final_Sigma condition of Unicode SpecialCasing: a cased letter before
// (skipping case-ignorable ones) and none after.
func finalSigma(cps []rune, i int) bool {
	before := false
	for j := i - 1; j >= 0; j-- {
		if caseIgnorable(cps[j]) {
			continue
		}
		before = cased(cps[j])
		break
	}
	if !before {
		return false
	}
	for j := i + 1; j < len(cps); j++ {
		if caseIgnorable(cps[j]) {
			continue
		}
		return !cased(cps[j])
	}
	return true
}

func cased(r rune) bool {
	return unicode.IsUpper(r) || unicode.IsLower(r) || unicode.IsTitle(r) ||
		unicode.Is(unicode.Other_Lowercase, r) || unicode.Is(unicode.Other_Uppercase, r)
}

func caseIgnorable(r rune) bool {
	switch r {
	// Word_Break MidLetter, MidNumLet and Single_Quote.
	case '\'', '.', ':', 0xB7, 0x387, 0x55F, 0x5F4, 0x2018, 0x2019, 0x2024, 0x2027, 0xFE13, 0xFE52,
		0xFE55, 0xFF07, 0xFF0E, 0xFF1A:
		return true
	}
	return unicode.In(r, unicode.Mn, unicode.Me, unicode.Cf, unicode.Lm, unicode.Sk)
}

// specialUpper lists the code points whose full upper case mapping is more than one character
// (SpecialCasing.txt, unconditional). A JavaScript regular expression without the u flag never
// folds them under /i (its Canonicalize keeps a character whose toUpperCase is not one unit).
var specialUpper = map[rune]bool{
	0xDF: true, 0x149: true, 0x1F0: true, 0x390: true, 0x3B0: true, 0x587: true,
	0x1E96: true, 0x1E97: true, 0x1E98: true, 0x1E99: true, 0x1E9A: true,
	0x1F50: true, 0x1F52: true, 0x1F54: true, 0x1F56: true,
	0x1FB2: true, 0x1FB3: true, 0x1FB4: true, 0x1FB6: true, 0x1FB7: true, 0x1FBC: true,
	0x1FC2: true, 0x1FC3: true, 0x1FC4: true, 0x1FC6: true, 0x1FC7: true, 0x1FCC: true,
	0x1FD2: true, 0x1FD3: true, 0x1FD6: true, 0x1FD7: true,
	0x1FE2: true, 0x1FE3: true, 0x1FE4: true, 0x1FE6: true, 0x1FE7: true,
	0x1FF2: true, 0x1FF3: true, 0x1FF4: true, 0x1FF6: true, 0x1FF7: true, 0x1FFC: true,
	0xFB00: true, 0xFB01: true, 0xFB02: true, 0xFB03: true, 0xFB04: true, 0xFB05: true, 0xFB06: true,
	0xFB13: true, 0xFB14: true, 0xFB15: true, 0xFB16: true, 0xFB17: true,
}

// CanonicalizeUnit is the case folding of a JavaScript regular expression with the i flag and
// without the u flag (ECMA-262 Canonicalize, non-Unicode mode), for one UTF-16 code unit: its
// toUpperCase when that is a single unit, unless it would map a non-ASCII unit to ASCII.
func CanonicalizeUnit(u uint16) uint16 {
	r := rune(u)
	if r >= 0xD800 && r <= 0xDFFF {
		return u
	}
	if r < 0x80 {
		if r >= 'a' && r <= 'z' {
			return u - 32
		}
		return u
	}
	if specialUpper[r] {
		return u
	}
	up := unicode.ToUpper(r)
	if up >= 0x10000 || up < 0x80 {
		return u
	}
	return uint16(up)
}
