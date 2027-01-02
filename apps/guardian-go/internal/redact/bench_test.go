package redact

import (
	"strings"
	"testing"
)

// A long run of word characters is the email rule's worst case (quadratic in V8 too: about 6 s
// for this input in Node 24); possessive runs and the run cache keep it linear here.
func BenchmarkLongWord(b *testing.B) {
	text := strings.Repeat("abcdefghij", 10000)
	for i := 0; i < b.N; i++ {
		Redact(text, []string{"tester"})
	}
}

func BenchmarkLog(b *testing.B) {
	line := "2026-12-26T10:00:00.000Z INFO connecting with authorization: PocketAgent-Device 0190c1a0-0000-7000-8000-00000000abcd:abcDEF0123456789abcDEF0123456789abcDEF01234 to https://api.example.com/x token=abcd1234 C:/Users/tester/AppData mail a.b@example.com\n"
	text := strings.Repeat(line, 1000)
	for i := 0; i < b.N; i++ {
		Redact(text, []string{"tester"})
	}
}
