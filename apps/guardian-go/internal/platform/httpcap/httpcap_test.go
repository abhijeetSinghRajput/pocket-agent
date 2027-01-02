package httpcap

import (
	"bytes"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func serve(t *testing.T, h http.HandlerFunc) *http.Response {
	t.Helper()
	srv := httptest.NewServer(h)
	t.Cleanup(srv.Close)
	res, err := http.Get(srv.URL)
	if err != nil {
		t.Fatal(err)
	}
	return res
}

func TestReadBodyCapped(t *testing.T) {
	const max = 100
	cases := []struct {
		name string
		h    http.HandlerFunc
		ok   bool
		n    int
	}{
		{"exact", func(w http.ResponseWriter, r *http.Request) { w.Write(bytes.Repeat([]byte("a"), max)) }, true, max},
		{"declared over", func(w http.ResponseWriter, r *http.Request) { w.Write(bytes.Repeat([]byte("a"), max+1)) }, false, 0},
		{"streamed over", func(w http.ResponseWriter, r *http.Request) {
			w.Write(bytes.Repeat([]byte("a"), 60))
			w.(http.Flusher).Flush()
			w.Write(bytes.Repeat([]byte("a"), 60))
		}, false, 0},
		{"empty", func(w http.ResponseWriter, r *http.Request) {}, true, 0},
	}
	for _, c := range cases {
		b, ok, err := ReadBodyCapped(serve(t, c.h), max)
		if err != nil || ok != c.ok || len(b) != c.n {
			t.Errorf("%s: ok=%v len=%d err=%v", c.name, ok, len(b), err)
		}
	}
}

func TestReadJSONCapped(t *testing.T) {
	body := func(s string) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) { w.Write([]byte(s)) }
	}
	if v, ok := ReadJSONCapped(serve(t, body(`{"a":[1,true,null]}`)), MaxJSONBody); !ok || v.(map[string]any)["a"].([]any)[0] != 1.0 {
		t.Errorf("object: %v %v", v, ok)
	}
	for _, bad := range []string{"{nope", string([]byte{0xef, 0xbb, 0xbf}) + "{}", `{"a":1} x`, "", strings.Repeat(" ", MaxJSONBody) + "1"} {
		if _, ok := ReadJSONCapped(serve(t, body(bad)), MaxJSONBody); ok {
			t.Errorf("%.20q accepted", bad)
		}
	}
}
