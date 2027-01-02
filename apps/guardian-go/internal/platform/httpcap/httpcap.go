// Package httpcap is identity.ts readBodyCapped / readJsonCapped: an HTTP answer's body read as a
// stream and given up as soon as it is larger than a cap, so a hostile or broken server can never
// make the Guardian hold more than the cap in memory.
package httpcap

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"strconv"
	"strings"
)

// MaxJSONBody is identity.ts MAX_JSON_BODY (64 KB): the default cap for a JSON answer.
const MaxJSONBody = 64 * 1024

// ReadBodyCapped is readBodyCapped(res, max): the body, or ok=false when it is larger than max
// (exactly max is allowed). A declared Content-Length above max is refused before anything is read.
// A body that fails mid-stream is an error (Node's reader throws). The body is always closed.
func ReadBodyCapped(res *http.Response, max int64) (body []byte, ok bool, err error) {
	if res.Body == nil {
		return []byte{}, true, nil
	}
	defer res.Body.Close()
	if declaredLength(res) > max {
		return nil, false, nil
	}
	b, err := io.ReadAll(io.LimitReader(res.Body, max+1))
	if err != nil {
		return nil, false, err
	}
	if int64(len(b)) > max {
		return nil, false, nil
	}
	return b, true, nil
}

// declaredLength is Number(res.headers.get('content-length') ?? 0), with NaN as 0 (NaN > max is
// false in JS). Go's transport drops the header when it decompresses a body itself; then only the
// stream is counted (Node's fetch would check the compressed length; the stream cap still holds).
func declaredLength(res *http.Response) int64 {
	if res.ContentLength > 0 {
		return res.ContentLength
	}
	v := strings.TrimSpace(res.Header.Get("Content-Length"))
	if v == "" {
		return 0
	}
	n, err := strconv.ParseFloat(v, 64)
	if err != nil || n != n {
		return 0
	}
	if n > float64(1<<62) {
		return 1 << 62
	}
	return int64(n)
}

// ReadJSONCapped is readJsonCapped(res, max): the JSON value (as encoding/json decodes into any:
// numbers are float64, like JS), or ok=false when the body is larger than max, unreadable or not
// JSON. Never fails otherwise.
func ReadJSONCapped(res *http.Response, max int64) (v any, ok bool) {
	b, ok, err := ReadBodyCapped(res, max)
	if err != nil || !ok {
		return nil, false
	}
	// Buffer.toString('utf8') keeps a byte order mark, which JSON.parse refuses; so does Go.
	dec := json.NewDecoder(bytes.NewReader(b))
	if err := dec.Decode(&v); err != nil {
		return nil, false
	}
	if _, err := dec.Token(); err != io.EOF {
		return nil, false // trailing data: JSON.parse refuses it
	}
	return v, true
}
