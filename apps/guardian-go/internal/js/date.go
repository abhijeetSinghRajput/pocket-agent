package js

import (
	"fmt"
	"math"
	"time"
)

// maxTime is the largest |time value| a JavaScript Date holds (ECMA-262 TimeClip).
const maxTime = 8.64e15

// DateParse is Date.parse(s) for the date-time forms the Guardian meets: the ECMAScript format
// YYYY[-MM[-DD]][THH:mm[:ss[.sss]]][Z|±HH:mm] (also ±YYYYYY years), with what V8 accepts beyond
// it in that shape: any number of fraction digits (milliseconds truncated), a lower-case t / z,
// a space instead of T, an offset without its colon (±HHmm), 24:00 for the end of a day, and a
// day past the month's end (rolled into the next month, up to 31). A date alone is UTC; a time
// without an offset is local time. Anything else is NaN (V8's other legacy forms, such as
// "Dec 27 2026", are not reproduced).
func DateParse(s string) float64 {
	p := dateScanner{s: s}
	nan := math.NaN()
	sign := 1
	var year int
	switch {
	case p.peek('+') || p.peek('-'):
		if p.s[p.i] == '-' {
			sign = -1
		}
		p.i++
		y, ok := p.digits(6)
		if !ok || (sign == -1 && y == 0) {
			return nan
		}
		year = sign * y
	default:
		y, ok := p.digits(4)
		if !ok {
			return nan
		}
		year = y
	}
	month, day := 1, 1
	if p.eat('-') {
		m, ok := p.digits(2)
		if !ok || m < 1 || m > 12 {
			return nan
		}
		month = m
		if p.eat('-') {
			d, ok := p.digits(2)
			if !ok || d < 1 || d > 31 {
				return nan
			}
			day = d
		}
	}
	if p.i == len(p.s) {
		return clip(float64(time.Date(year, time.Month(month), day, 0, 0, 0, 0, time.UTC).UnixMilli()))
	}
	if !(p.eat('T') || p.eat('t') || p.eat(' ')) {
		return nan
	}
	hour, ok := p.digits(2)
	if !ok || !p.eat(':') {
		return nan
	}
	minute, ok := p.digits(2)
	if !ok {
		return nan
	}
	sec, ms := 0, 0
	if p.eat(':') {
		if sec, ok = p.digits(2); !ok {
			return nan
		}
		if p.eat('.') {
			start := p.i
			for p.i < len(p.s) && p.s[p.i] >= '0' && p.s[p.i] <= '9' {
				p.i++
			}
			frac := p.s[start:p.i]
			if frac == "" {
				return nan
			}
			for k := 0; k < 3; k++ {
				ms *= 10
				if k < len(frac) {
					ms += int(frac[k] - '0')
				}
			}
		}
	}
	if minute > 59 || sec > 59 || hour > 24 || (hour == 24 && (minute|sec|ms) != 0) {
		return nan
	}
	loc := time.Local
	offset := 0
	switch {
	case p.i == len(p.s):
	case p.eat('Z') || p.eat('z'):
		loc = time.UTC
	case p.peek('+') || p.peek('-'):
		sg := 1
		if p.s[p.i] == '-' {
			sg = -1
		}
		p.i++
		oh, ok := p.digits(2)
		if !ok {
			return nan
		}
		p.eat(':')
		om, ok := p.digits(2)
		if !ok || oh > 23 || om > 59 {
			return nan
		}
		loc = time.UTC
		offset = sg * (oh*60 + om)
	default:
		return nan
	}
	if p.i != len(p.s) {
		return nan
	}
	t := time.Date(year, time.Month(month), day, hour, minute, sec, ms*1e6, loc)
	return clip(float64(t.UnixMilli() - int64(offset)*60_000))
}

func clip(t float64) float64 {
	if math.Abs(t) > maxTime {
		return math.NaN()
	}
	return t
}

type dateScanner struct {
	s string
	i int
}

func (p *dateScanner) peek(c byte) bool { return p.i < len(p.s) && p.s[p.i] == c }

func (p *dateScanner) eat(c byte) bool {
	if p.peek(c) {
		p.i++
		return true
	}
	return false
}

// digits reads exactly n decimal digits.
func (p *dateScanner) digits(n int) (int, bool) {
	if len(p.s)-p.i < n {
		return 0, false
	}
	v := 0
	for k := 0; k < n; k++ {
		c := p.s[p.i+k]
		if c < '0' || c > '9' {
			return 0, false
		}
		v = v*10 + int(c-'0')
	}
	p.i += n
	return v, true
}

// ToISOString is new Date(ms).toISOString(): UTC, always three fraction digits and Z, years
// outside 0..9999 as ±YYYYYY. ok is false where JavaScript throws (NaN or out of range).
func ToISOString(ms float64) (s string, ok bool) {
	if math.IsNaN(ms) || math.Abs(ms) > maxTime {
		return "", false
	}
	t := time.UnixMilli(int64(math.Trunc(ms))).UTC()
	y := t.Year()
	var year string
	switch {
	case y >= 0 && y <= 9999:
		year = fmt.Sprintf("%04d", y)
	case y < 0:
		year = fmt.Sprintf("-%06d", -y)
	default:
		year = fmt.Sprintf("+%06d", y)
	}
	return fmt.Sprintf("%s-%02d-%02dT%02d:%02d:%02d.%03dZ", year, t.Month(), t.Day(), t.Hour(),
		t.Minute(), t.Second(), t.Nanosecond()/1e6), true
}

// ISOString is ToISOString for a time known to be valid (an int64 of milliseconds since the
// epoch, as Date.now() gives).
func ISOString(ms int64) string {
	s, ok := ToISOString(float64(ms))
	if !ok {
		panic(fmt.Sprintf("js: invalid time %d", ms))
	}
	return s
}
