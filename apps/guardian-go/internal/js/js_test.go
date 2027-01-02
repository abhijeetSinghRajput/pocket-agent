package js

import (
	"bytes"
	"encoding/hex"
	"math"
	"strings"
	"testing"
)

// The expected values below were printed by Node 24 (the runtime the TypeScript Guardian runs on).

func TestNumberToString(t *testing.T) {
	for _, c := range []struct {
		f    float64
		want string
	}{
		{0, "0"}, {math.Copysign(0, -1), "0"}, {1, "1"}, {-1, "-1"}, {1.5, "1.5"}, {1e21, "1e+21"},
		{1e20, "100000000000000000000"}, {123456789012345, "123456789012345"}, {0.1, "0.1"},
		{1e-7, "1e-7"}, {1.5e-7, "1.5e-7"}, {0.000001, "0.000001"}, {123e-20, "1.23e-18"},
		{5e-324, "5e-324"}, {1.7976931348623157e308, "1.7976931348623157e+308"}, {-1e21, "-1e+21"},
		{1 << 53, "9007199254740992"}, {0.30000000000000004, "0.30000000000000004"}, {100, "100"},
		{1e100, "1e+100"}, {12345678901234567890, "12345678901234567000"},
		{math.NaN(), "NaN"}, {math.Inf(-1), "-Infinity"},
	} {
		if got := NumberToString(c.f); got != c.want {
			t.Errorf("NumberToString(%v) = %q, want %q", c.f, got, c.want)
		}
	}
}

func TestStringToNumber(t *testing.T) {
	nan := math.NaN()
	for _, c := range []struct {
		s    string
		want float64
	}{
		{"5", 5}, {"  12  ", 12}, {"0x1F", 31}, {"0b101", 5}, {"0o17", 15}, {"1e3", 1000}, {".5", 0.5},
		{"5.", 5}, {"+3", 3}, {"-3", -3}, {"", 0}, {"x", nan}, {"1_0", nan}, {"Infinity", math.Inf(1)},
		{"-Infinity", math.Inf(-1)}, {"inf", nan}, {"0x", nan}, {"1e", nan}, {"03", 3},
		{" 1　", 1}, {"NaN", nan},
	} {
		got := StringToNumber(c.s)
		if !(got == c.want || (math.IsNaN(got) && math.IsNaN(c.want))) {
			t.Errorf("Number(%q) = %v, want %v", c.s, got, c.want)
		}
	}
}

func TestToLower(t *testing.T) {
	for _, c := range [][2]string{
		{"İSTANBUL", "i̇stanbul"}, {"ΟΔΥΣΣΕΥΣ", "οδυσσευς"}, {"Σ", "σ"}, {"ΑΣ.", "ας."},
		{"ΑΣ'Α", "ασ'α"}, {"AΣ", "aς"}, {"ΣΑ", "σα"}, {"STRASSE ẞ", "strasse ß"},
		{"Ünïcödé", "ünïcödé"}, {"ǅ", "ǆ"}, {"ᾈ", "ᾀ"}, {"K", "k"},
	} {
		if got := ToLower(c[0]); got != c[1] {
			t.Errorf("ToLower(%q) = %q, want %q", c[0], got, c[1])
		}
	}
}

func TestDecodeUTF8(t *testing.T) {
	for _, c := range [][2]string{
		{"e282", "�"}, {"e28261", "�a"}, {"eda080", "���"},
		{"f09f98", "�"}, {"c0af", "��"}, {"ff", "�"},
		{"f4908080", "����"}, {"e08080", "���"},
		{"61f09f988062", "a😀b"}, {"efbbbf41", "\uFEFFA"},
	} {
		b, _ := hex.DecodeString(c[0])
		if got := DecodeUTF8(b); got != c[1] {
			t.Errorf("DecodeUTF8(%s) = %q, want %q", c[0], got, c[1])
		}
	}
}

func TestDecodeBase64(t *testing.T) {
	for _, c := range [][2]string{
		{"AAAA=AAAA", "000000"}, {"AA!AA", "000000"}, {"AAAAA", "000000"}, {"A", ""}, {"AB", "00"},
		{"ABC", "0010"}, {"AB==CD", "00"}, {"-_-_", "fbffbf"}, {"AB=", "00"}, {"ABC=", "0010"},
		{"ABCD====", "001083"}, {"A=BCD", ""}, {"  AB CD ", "001083"}, {"QUJD\nREVG", "414243444546"},
		{"QUJDRA", "41424344"}, {"QUJDRA===", "41424344"}, {"!!!!", ""}, {"QR", "41"}, {"QUJ", "4142"},
		{"Q-_/+A", "43effff8"},
	} {
		if got := hex.EncodeToString(DecodeBase64(c[0])); got != c[1] {
			t.Errorf("DecodeBase64(%q) = %s, want %s", c[0], got, c[1])
		}
	}
}

func TestDateParseUTC(t *testing.T) {
	nan := math.NaN()
	for _, c := range []struct {
		s    string
		want float64
	}{
		{"2026-02-31", 1772496000000}, {"2026-02-30T00:00:00Z", 1772409600000},
		{"2026-12-27T10:00:00.1234Z", 1798365600123}, {"2026-12-27T10:00:00.1Z", 1798365600100},
		{"2026-12-27T24:00:00Z", 1798416000000}, {"2026-12-27T24:00:01Z", nan},
		{"2026-12-27T10:00Z", 1798365600000}, {"2026-12-27t10:00:00z", 1798365600000},
		{"2026", 1767225600000}, {"2026-12", 1796083200000}, {"+002026-12-27T00:00:00Z", 1798329600000},
		{"-000000-01-01T00:00:00Z", nan}, {"2026-12-27T10:00:00+0530", 1798345800000},
		{"2026-12-27T10:00:00.Z", nan}, {"2026-13-01", nan}, {"2026-00-01", nan}, {"2026-12-00", nan},
		{"2026-12-27T10:60:00Z", nan}, {"2026-12-27T10:00:60Z", nan},
		{"2026-12-27T10:00:00+24:00", nan}, {"2026-12-27T10:00:00+23:59", 1798279260000},
		{"yesterday", nan}, {"now", nan}, {" 2026-12-27T10:00:00Z", nan}, {"2026-12-27T10:00:00Z ", nan},
		{"2026-12-27 10:00:00Z", 1798365600000}, {"2026-12-27T1:00:00Z", nan},
		{"2026-12-27T10:00:00.000+05:30", 1798345800000},
	} {
		got := DateParse(c.s)
		if !(got == c.want || (math.IsNaN(got) && math.IsNaN(c.want))) {
			t.Errorf("Date.parse(%q) = %v, want %v", c.s, got, c.want)
		}
	}
}

func TestISOString(t *testing.T) {
	for _, c := range []struct {
		ms   float64
		want string
	}{
		{0, "1970-01-01T00:00:00.000Z"}, {-1, "1969-12-31T23:59:59.999Z"},
		{1798365600005, "2026-12-27T10:00:00.005Z"}, {8.64e15, "+275760-09-13T00:00:00.000Z"},
		{-62198755200000, "-000001-01-01T00:00:00.000Z"},
	} {
		if got, _ := ToISOString(c.ms); got != c.want {
			t.Errorf("toISOString(%v) = %q, want %q", c.ms, got, c.want)
		}
	}
	if _, ok := ToISOString(8.64e15 + 1); ok {
		t.Error("out of range time accepted")
	}
}

func TestParseStringifyRoundTrip(t *testing.T) {
	for _, c := range [][2]string{
		{`{"b":1,"a":[1,2,{"x":null}],"2":true,"1":false}`, `{"1":false,"2":true,"b":1,"a":[1,2,{"x":null}]}`},
		{`{"a":1,"a":2,"b":3}`, `{"a":2,"b":3}`},
		{`"\ud83d\ude00 \ud83d x \u00e9 \u2028 <&>"`, "\"😀 \\ud83d x é \u2028 <&>\""},
		{` [ 1e400 , -0 , 0.5e1 ] `, `[null,0,5]`},
		{`"\u0001\u001f\u007f"`, "\"\\u0001\\u001f\u007f\""},
	} {
		v, err := Parse(c[0])
		if err != nil {
			t.Fatalf("Parse(%s): %v", c[0], err)
		}
		if got := MustStringify(v); got != c[1] {
			t.Errorf("JSON.stringify(JSON.parse(%s)) = %s, want %s", c[0], got, c[1])
		}
	}
	for _, bad := range []string{``, `{`, `[1,]`, `{"a":1,}`, `01`, `1.`, `.5`, `"\x"`, "\"a\tb\"", `tru`, `1 2`, `'a'`, "\uFEFF1"} {
		if _, err := Parse(bad); err == nil {
			t.Errorf("Parse(%q) accepted", bad)
		}
	}
}

func TestStringifyGoValues(t *testing.T) {
	type agent struct {
		State string  `js:"state"`
		PID   *int    `js:"pid,omitempty"`
		Note  *string `js:"note"`
	}
	type payload struct {
		V     int      `js:"v"`
		Agent agent    `js:"agent"`
		Tags  []string `js:"tags"`
		Skip  string   `js:"-"`
		Extra any      `js:"extra,omitempty"`
	}
	pid := 7
	got := MustStringify(payload{V: 1, Agent: agent{State: "held", PID: &pid}})
	if want := `{"v":1,"agent":{"state":"held","pid":7,"note":null},"tags":[]}`; got != want {
		t.Errorf("got %s, want %s", got, want)
	}
	o := NewObject().Set("b", 1).Set("a", Undefined).Set("c", []any{Undefined, "x"})
	if got, want := MustStringify(o), `{"b":1,"c":[null,"x"]}`; got != want {
		t.Errorf("got %s, want %s", got, want)
	}
	ind, _ := StringifyIndent(NewObject().Set("a", 1).Set("b", []any{}).Set("c", NewObject()).Set("d", []any{1.0, NewObject().Set("e", "f")}), "  ")
	if want := "{\n  \"a\": 1,\n  \"b\": [],\n  \"c\": {},\n  \"d\": [\n    1,\n    {\n      \"e\": \"f\"\n    }\n  ]\n}"; ind != want {
		t.Errorf("indent: got %q, want %q", ind, want)
	}
}

func TestUTF16(t *testing.T) {
	s := strings.Repeat("x", 3) + "😀é"
	if Len16(s) != 6 {
		t.Errorf("Len16 = %d", Len16(s))
	}
	cut := Slice16(s, 0, 4)
	if !bytes.Equal([]byte(cut), []byte("xxx\xed\xa0\xbd")) {
		t.Errorf("Slice16 = %q", cut)
	}
	if !bytes.Equal(EncodeUTF8(cut), []byte("xxx�")) {
		t.Errorf("EncodeUTF8 = %q", EncodeUTF8(cut))
	}
	if MustStringify(cut) != `"xxx\ud83d"` {
		t.Errorf("Stringify = %s", MustStringify(cut))
	}
	// U+FF5E sorts after an astral character in UTF-16 order (0xFF5E > 0xD83D), before it in code points.
	if Compare16("～", "😀") != 1 {
		t.Error("Compare16 is not UTF-16 order")
	}
	if got := ToString([]any{1.0, nil, "a", []any{2.0, Undefined}}); got != "1,,a,2," {
		t.Errorf("ToString = %q", got)
	}
}

func TestCanonicalizeUnit(t *testing.T) {
	for _, c := range []struct{ in, want rune }{
		{'a', 'A'}, {'Z', 'Z'}, {'ü', 'Ü'}, {'ı', 'ı'}, {'ſ', 'ſ'}, {'ß', 'ß'}, {0x212A, 0x212A}, {'İ', 'İ'},
		{'σ', 'Σ'}, {'ς', 'Σ'},
	} {
		if got := CanonicalizeUnit(uint16(c.in)); got != uint16(c.want) {
			t.Errorf("Canonicalize(%q) = %q, want %q", c.in, rune(got), c.want)
		}
	}
}

func TestOverlay(t *testing.T) {
	type view struct {
		A *string `js:"a,omitempty"`
		B float64 `js:"b"`
		C *string `js:"c,omitempty"`
		D string  `js:"-"`
	}
	raw, _ := Parse(`{"z":1,"a":"x","c":"gone","b":0,"D":"kept"}`)
	s := "y"
	out, err := Overlay(raw.(*Object), view{A: &s, B: 2, D: "ignored"})
	if err != nil {
		t.Fatal(err)
	}
	if got := MustStringify(out); got != `{"z":1,"a":"y","b":2,"D":"kept"}` {
		t.Fatal(got)
	}
	out, _ = Overlay(nil, &view{B: 1})
	if got := MustStringify(out); got != `{"b":1}` {
		t.Fatal(got)
	}
}
