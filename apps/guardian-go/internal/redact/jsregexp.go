package redact

// A small backtracking matcher for the JavaScript regular expressions redact.ts uses, with
// JavaScript's semantics (ECMA-262, no u flag) rather than Go's RE2: it works on UTF-16 code
// units, has lookahead and lookbehind, \s is JavaScript's white space set, . stops at \n \r
// U+2028 U+2029, \b and \w are ASCII, and /i folds with Canonicalize (toUpperCase of a unit,
// never a non-ASCII unit to ASCII). Supported syntax: alternation, groups (capturing, (?:),
// (?=), (?!), (?<=), (?<!)), the quantifiers * + ? {n} {n,} {n,m} (greedy or lazy), classes
// with ranges and the \d \D \s \S \w \W escapes, ^ $ \b \B, and the usual character escapes.
// Backreferences and named groups are not supported (redact.ts uses none).

import (
	"fmt"
	"strconv"
	"unicode"

	"github.com/abhijeetSinghRajput/pocket-agent/apps/guardian-go/internal/js"
)

type nodeKind int

const (
	nChar nodeKind = iota
	nClass
	nSeq
	nAlt
	nGroup
	nLook
	nRepeat
	nAssert
)

type node struct {
	kind     nodeKind
	unit     uint16     // nChar
	class    *charClass // nClass (also the dot)
	subs     []*node    // nSeq, nAlt
	body     *node      // nGroup, nLook, nRepeat
	capture  int        // nGroup: group number, or -1
	behind   bool       // nLook
	negate   bool       // nLook
	min, max int        // nRepeat (max -1: unbounded)
	greedy   bool       // nRepeat
	assert   byte       // nAssert: '^', '$', 'b', 'B'
	width    [2]int     // min and max width in units (max -1: unbounded), for lookbehind
	// bits: the units a single-unit node (nChar, nClass) matches, flags applied.
	bits *[1024]uint64
	// possessive (nRepeat of a single unit): what follows can never match a unit the body
	// matches, so only the longest (greedy) run can succeed; trying shorter ones is skipped.
	possessive bool
}

func (n *node) matches(u uint16) bool { return n.bits[u>>6]&(1<<(u&63)) != 0 }

type urange struct{ lo, hi uint16 }

type charClass struct {
	ranges []urange
	negate bool
}

func (c *charClass) has(u uint16) bool {
	for _, r := range c.ranges {
		if u >= r.lo && u <= r.hi {
			return true
		}
	}
	return false
}

var (
	digitRanges = []urange{{'0', '9'}}
	wordRanges  = []urange{{'0', '9'}, {'A', 'Z'}, {'_', '_'}, {'a', 'z'}}
	spaceRanges = []urange{{'\t', '\r'}, {' ', ' '}, {0xA0, 0xA0}, {0x1680, 0x1680}, {0x2000, 0x200A},
		{0x2028, 0x2029}, {0x202F, 0x202F}, {0x205F, 0x205F}, {0x3000, 0x3000}, {0xFEFF, 0xFEFF}}
	// dot: anything but the line terminators.
	dotClass = &charClass{ranges: []urange{{'\n', '\n'}, {'\r', '\r'}, {0x2028, 0x2029}}, negate: true}
)

// complement of sorted, non-overlapping ranges over the code units.
func complement(rs []urange) []urange {
	var out []urange
	next := 0
	for _, r := range rs {
		if int(r.lo) > next {
			out = append(out, urange{uint16(next), r.lo - 1})
		}
		next = int(r.hi) + 1
	}
	if next <= 0xFFFF {
		out = append(out, urange{uint16(next), 0xFFFF})
	}
	return out
}

// jsRegexp is a compiled pattern with its flags.
type jsRegexp struct {
	root   *node
	groups int
	icase  bool
	first  []bool // units a match can start with (nil: any position)
}

type parser struct {
	src    []uint16
	i      int
	groups int
}

// compile parses a JavaScript pattern (the text between the slashes). flags: "g", "i", "gi".
func compile(pattern, flags string) (*jsRegexp, error) {
	p := &parser{src: js.ToUTF16(pattern)}
	root, err := p.disjunction()
	if err != nil {
		return nil, err
	}
	if p.i != len(p.src) {
		return nil, fmt.Errorf("redact: unexpected %q at %d in /%s/", rune(p.src[p.i]), p.i, pattern)
	}
	re := &jsRegexp{root: root, groups: p.groups + 1}
	for _, f := range flags {
		switch f {
		case 'i':
			re.icase = true
		case 'g':
		default:
			return nil, fmt.Errorf("redact: flag %q not supported", f)
		}
	}
	computeWidth(root)
	re.prepare(root)
	re.first = re.firstSet()
	return re, nil
}

func mustCompile(pattern, flags string) *jsRegexp {
	re, err := compile(pattern, flags)
	if err != nil {
		panic(err)
	}
	return re
}

func (p *parser) peek() (uint16, bool) {
	if p.i < len(p.src) {
		return p.src[p.i], true
	}
	return 0, false
}

func (p *parser) disjunction() (*node, error) {
	var alts []*node
	for {
		seq, err := p.alternative()
		if err != nil {
			return nil, err
		}
		alts = append(alts, seq)
		if c, ok := p.peek(); ok && c == '|' {
			p.i++
			continue
		}
		break
	}
	if len(alts) == 1 {
		return alts[0], nil
	}
	return &node{kind: nAlt, subs: alts}, nil
}

func (p *parser) alternative() (*node, error) {
	seq := &node{kind: nSeq}
	for {
		c, ok := p.peek()
		if !ok || c == '|' || c == ')' {
			return seq, nil
		}
		t, err := p.term()
		if err != nil {
			return nil, err
		}
		seq.subs = append(seq.subs, t)
	}
}

func (p *parser) term() (*node, error) {
	c, _ := p.peek()
	switch c {
	case '^', '$':
		p.i++
		return &node{kind: nAssert, assert: byte(c)}, nil
	case '\\':
		if p.i+1 < len(p.src) && (p.src[p.i+1] == 'b' || p.src[p.i+1] == 'B') {
			p.i += 2
			return &node{kind: nAssert, assert: byte(p.src[p.i-1])}, nil
		}
	case '(':
		if p.has("(?=") || p.has("(?!") || p.has("(?<=") || p.has("(?<!") {
			behind := p.src[p.i+2] == '<'
			p.i += 3
			if behind {
				p.i++
			}
			negate := p.src[p.i-1] == '!'
			body, err := p.disjunction()
			if err != nil {
				return nil, err
			}
			if err := p.expect(')'); err != nil {
				return nil, err
			}
			look := &node{kind: nLook, body: body, behind: behind, negate: negate}
			if !behind {
				// A lookahead may be quantified in Annex B syntax; redact.ts never does.
				return look, nil
			}
			return look, nil
		}
	}
	atom, err := p.atom()
	if err != nil {
		return nil, err
	}
	return p.quantifier(atom)
}

func (p *parser) has(s string) bool {
	if len(p.src)-p.i < len(s) {
		return false
	}
	for k := 0; k < len(s); k++ {
		if p.src[p.i+k] != uint16(s[k]) {
			return false
		}
	}
	return true
}

func (p *parser) expect(c uint16) error {
	if x, ok := p.peek(); !ok || x != c {
		return fmt.Errorf("redact: expected %q at %d", rune(c), p.i)
	}
	p.i++
	return nil
}

func (p *parser) atom() (*node, error) {
	c, _ := p.peek()
	switch c {
	case '.':
		p.i++
		return &node{kind: nClass, class: dotClass}, nil
	case '(':
		capture := -1
		if p.has("(?:") {
			p.i += 3
		} else if p.has("(?") {
			return nil, fmt.Errorf("redact: group syntax at %d not supported", p.i)
		} else {
			p.i++
			p.groups++
			capture = p.groups
		}
		body, err := p.disjunction()
		if err != nil {
			return nil, err
		}
		if err := p.expect(')'); err != nil {
			return nil, err
		}
		return &node{kind: nGroup, body: body, capture: capture}, nil
	case '[':
		return p.class()
	case '\\':
		p.i++
		u, cls, err := p.escape(false)
		if err != nil {
			return nil, err
		}
		if cls != nil {
			return &node{kind: nClass, class: cls}, nil
		}
		return &node{kind: nChar, unit: u}, nil
	case '*', '+', '?':
		return nil, fmt.Errorf("redact: nothing to repeat at %d", p.i)
	}
	p.i++
	return &node{kind: nChar, unit: c}, nil
}

// escape reads what follows a backslash: a unit, or a class (\d \s \w and their complements).
func (p *parser) escape(inClass bool) (uint16, *charClass, error) {
	c, ok := p.peek()
	if !ok {
		return 0, nil, fmt.Errorf("redact: pattern ends with a backslash")
	}
	p.i++
	switch c {
	case 'd':
		return 0, &charClass{ranges: digitRanges}, nil
	case 'D':
		return 0, &charClass{ranges: complement(digitRanges)}, nil
	case 's':
		return 0, &charClass{ranges: spaceRanges}, nil
	case 'S':
		return 0, &charClass{ranges: complement(spaceRanges)}, nil
	case 'w':
		return 0, &charClass{ranges: wordRanges}, nil
	case 'W':
		return 0, &charClass{ranges: complement(wordRanges)}, nil
	case 't':
		return '\t', nil, nil
	case 'n':
		return '\n', nil, nil
	case 'r':
		return '\r', nil, nil
	case 'v':
		return '\v', nil, nil
	case 'f':
		return '\f', nil, nil
	case 'b':
		if inClass {
			return '\b', nil, nil
		}
	case '0':
		return 0, nil, nil
	case 'x', 'u':
		n := 2
		if c == 'u' {
			n = 4
		}
		if len(p.src)-p.i >= n {
			if v, err := strconv.ParseUint(string(js.FromUTF16(p.src[p.i:p.i+n])), 16, 16); err == nil {
				p.i += n
				return uint16(v), nil, nil
			}
		}
		return c, nil, nil // Annex B: an identity escape
	}
	if c >= '1' && c <= '9' {
		return 0, nil, fmt.Errorf("redact: backreferences are not supported")
	}
	return c, nil, nil // identity escape
}

func (p *parser) class() (*node, error) {
	p.i++ // [
	cls := &charClass{}
	if c, ok := p.peek(); ok && c == '^' {
		cls.negate = true
		p.i++
	}
	atom := func() (uint16, *charClass, error) {
		c, ok := p.peek()
		if !ok {
			return 0, nil, fmt.Errorf("redact: unterminated class")
		}
		p.i++
		if c == '\\' {
			return p.escape(true)
		}
		return c, nil, nil
	}
	for {
		c, ok := p.peek()
		if !ok {
			return nil, fmt.Errorf("redact: unterminated class")
		}
		if c == ']' {
			p.i++
			break
		}
		lo, loCls, err := atom()
		if err != nil {
			return nil, err
		}
		if loCls != nil {
			cls.ranges = append(cls.ranges, loCls.ranges...)
			continue
		}
		if d, ok := p.peek(); ok && d == '-' && p.i+1 < len(p.src) && p.src[p.i+1] != ']' {
			p.i++
			hi, hiCls, err := atom()
			if err != nil {
				return nil, err
			}
			if hiCls != nil {
				// [a-\d] in Annex B: a, -, and the class.
				cls.ranges = append(cls.ranges, urange{lo, lo}, urange{'-', '-'})
				cls.ranges = append(cls.ranges, hiCls.ranges...)
				continue
			}
			if hi < lo {
				return nil, fmt.Errorf("redact: range out of order in class")
			}
			cls.ranges = append(cls.ranges, urange{lo, hi})
			continue
		}
		cls.ranges = append(cls.ranges, urange{lo, lo})
	}
	return &node{kind: nClass, class: cls}, nil
}

func (p *parser) number() (int, bool) {
	start := p.i
	for p.i < len(p.src) && p.src[p.i] >= '0' && p.src[p.i] <= '9' {
		p.i++
	}
	if p.i == start {
		return 0, false
	}
	n, err := strconv.Atoi(js.FromUTF16(p.src[start:p.i]))
	return n, err == nil
}

func (p *parser) quantifier(atom *node) (*node, error) {
	c, ok := p.peek()
	if !ok {
		return atom, nil
	}
	min, max := 0, 0
	switch c {
	case '*':
		p.i++
		min, max = 0, -1
	case '+':
		p.i++
		min, max = 1, -1
	case '?':
		p.i++
		min, max = 0, 1
	case '{':
		save := p.i
		p.i++
		n, ok := p.number()
		if !ok {
			p.i = save
			return atom, nil // Annex B: a literal {
		}
		min, max = n, n
		if x, _ := p.peek(); x == ',' {
			p.i++
			max = -1
			if m, ok := p.number(); ok {
				max = m
			}
		}
		if x, _ := p.peek(); x != '}' {
			p.i = save
			return atom, nil
		}
		p.i++
		if max != -1 && max < min {
			return nil, fmt.Errorf("redact: numbers out of order in quantifier")
		}
	default:
		return atom, nil
	}
	greedy := true
	if x, ok := p.peek(); ok && x == '?' {
		p.i++
		greedy = false
	}
	return &node{kind: nRepeat, body: atom, min: min, max: max, greedy: greedy}, nil
}

// computeWidth fills node.width (min and max length of a match).
func computeWidth(n *node) [2]int {
	add := func(a, b int) int {
		if a < 0 || b < 0 {
			return -1
		}
		return a + b
	}
	var w [2]int
	switch n.kind {
	case nChar, nClass:
		w = [2]int{1, 1}
	case nSeq:
		for _, s := range n.subs {
			sw := computeWidth(s)
			w = [2]int{w[0] + sw[0], add(w[1], sw[1])}
		}
	case nAlt:
		for k, s := range n.subs {
			sw := computeWidth(s)
			if k == 0 {
				w = sw
				continue
			}
			if sw[0] < w[0] {
				w[0] = sw[0]
			}
			if w[1] >= 0 && (sw[1] < 0 || sw[1] > w[1]) {
				w[1] = sw[1]
			}
		}
	case nGroup:
		w = computeWidth(n.body)
	case nLook:
		computeWidth(n.body)
	case nRepeat:
		bw := computeWidth(n.body)
		w[0] = bw[0] * n.min
		if n.max < 0 || bw[1] < 0 {
			w[1] = -1
			if bw[1] == 0 {
				w[1] = 0
			}
		} else {
			w[1] = bw[1] * n.max
		}
	}
	n.width = w
	return w
}

// ── matching ──

type matcher struct {
	re   *jsRegexp
	in   []uint16
	caps []int // 2 per group: start, end (-1: unset)
	runs map[*node][2]int
}

func (m *matcher) canon(u uint16) uint16 {
	if m.re.icase {
		return js.CanonicalizeUnit(u)
	}
	return u
}

func (m *matcher) classHas(c *charClass, u uint16) bool {
	found := c.has(u)
	if !found && m.re.icase {
		cu := js.CanonicalizeUnit(u)
		for r := unicode.SimpleFold(rune(u)); r != rune(u); r = unicode.SimpleFold(r) {
			if r <= 0xFFFF && js.CanonicalizeUnit(uint16(r)) == cu && c.has(uint16(r)) {
				found = true
				break
			}
		}
	}
	return found != c.negate
}

func isWordUnit(in []uint16, i int) bool {
	if i < 0 || i >= len(in) {
		return false
	}
	u := in[i]
	return (u >= 'a' && u <= 'z') || (u >= 'A' && u <= 'Z') || (u >= '0' && u <= '9') || u == '_'
}

// single: in[i] exists and matches the single-unit node n.
func (m *matcher) single(n *node, i int) bool {
	return i < len(m.in) && n.matches(m.in[i])
}

// prepare computes each single-unit node's bits and marks the possessive repeats.
func (re *jsRegexp) prepare(n *node) {
	m := &matcher{re: re}
	var walk func(n *node)
	walk = func(n *node) {
		switch n.kind {
		case nChar, nClass:
			n.bits = new([1024]uint64)
			set := func(u uint16) { n.bits[u>>6] |= 1 << (u & 63) }
			if n.kind == nChar {
				// The units with the same canonical form are in the unit's case-fold orbit.
				set(n.unit)
				if re.icase {
					c := js.CanonicalizeUnit(n.unit)
					for _, start := range []rune{rune(n.unit), rune(c)} {
						for r := unicode.SimpleFold(start); r != start; r = unicode.SimpleFold(r) {
							if r <= 0xFFFF && js.CanonicalizeUnit(uint16(r)) == c {
								set(uint16(r))
							}
						}
						if js.CanonicalizeUnit(uint16(start)) == c {
							set(uint16(start))
						}
					}
				}
				break
			}
			for u := 0; u <= 0xFFFF; u++ {
				if m.classHas(n.class, uint16(u)) {
					set(uint16(u))
				}
			}
		}
		for _, s := range n.subs {
			walk(s)
		}
		if n.body != nil {
			walk(n.body)
		}
	}
	walk(n)
	var mark func(n *node)
	mark = func(n *node) {
		if n.kind == nSeq {
			for j := 0; j+1 < len(n.subs); j++ {
				r, next := n.subs[j], n.subs[j+1]
				if r.kind != nRepeat || !r.greedy || r.body.bits == nil || next.bits == nil {
					continue
				}
				disjoint := true
				for w := range r.body.bits {
					if r.body.bits[w]&next.bits[w] != 0 {
						disjoint = false
						break
					}
				}
				r.possessive = disjoint
			}
		}
		for _, s := range n.subs {
			mark(s)
		}
		if n.body != nil {
			mark(n.body)
		}
	}
	mark(n)
}

func (m *matcher) match(n *node, i int, k func(int) bool) bool {
	switch n.kind {
	case nChar, nClass:
		return m.single(n, i) && k(i+1)
	case nSeq:
		return m.seq(n.subs, i, k)
	case nAlt:
		saved := append([]int(nil), m.caps...)
		for _, a := range n.subs {
			if m.match(a, i, k) {
				return true
			}
			copy(m.caps, saved)
		}
		return false
	case nGroup:
		if n.capture < 0 {
			return m.match(n.body, i, k)
		}
		s0, e0 := m.caps[2*n.capture], m.caps[2*n.capture+1]
		ok := m.match(n.body, i, func(j int) bool {
			ps, pe := m.caps[2*n.capture], m.caps[2*n.capture+1]
			m.caps[2*n.capture], m.caps[2*n.capture+1] = i, j
			if k(j) {
				return true
			}
			m.caps[2*n.capture], m.caps[2*n.capture+1] = ps, pe
			return false
		})
		if !ok {
			m.caps[2*n.capture], m.caps[2*n.capture+1] = s0, e0
		}
		return ok
	case nLook:
		saved := append([]int(nil), m.caps...)
		var found bool
		if n.behind {
			found = m.behind(n.body, i)
		} else {
			found = m.match(n.body, i, func(int) bool { return true })
		}
		if found == n.negate {
			copy(m.caps, saved)
			return false
		}
		if n.negate {
			copy(m.caps, saved)
		}
		if k(i) {
			return true
		}
		copy(m.caps, saved)
		return false
	case nRepeat:
		return m.repeat(n, i, k)
	case nAssert:
		ok := false
		switch n.assert {
		case '^':
			ok = i == 0
		case '$':
			ok = i == len(m.in)
		case 'b':
			ok = isWordUnit(m.in, i-1) != isWordUnit(m.in, i)
		case 'B':
			ok = isWordUnit(m.in, i-1) == isWordUnit(m.in, i)
		}
		return ok && k(i)
	}
	return false
}

// behind: some match of body ends exactly at i.
func (m *matcher) behind(body *node, i int) bool {
	lo := i - body.width[0]
	stop := 0
	if body.width[1] >= 0 {
		stop = i - body.width[1]
		if stop < 0 {
			stop = 0
		}
	}
	for s := lo; s >= stop; s-- {
		if m.match(body, s, func(j int) bool { return j == i }) {
			return true
		}
	}
	return false
}

func (m *matcher) seq(subs []*node, i int, k func(int) bool) bool {
	if len(subs) == 0 {
		return k(i)
	}
	return m.match(subs[0], i, func(j int) bool { return m.seq(subs[1:], j, k) })
}

func (m *matcher) repeat(n *node, i int, k func(int) bool) bool {
	if b := n.body; b.kind == nChar || b.kind == nClass {
		// One unit per iteration: count the run, then try the continuation from the longest
		// (greedy) or the shortest (lazy).
		run := m.run(b, i, n.max)
		if run < n.min {
			return false
		}
		if n.possessive {
			return k(i + run)
		}
		if n.greedy {
			for c := run; c >= n.min; c-- {
				if k(i + c) {
					return true
				}
			}
			return false
		}
		for c := n.min; c <= run; c++ {
			if k(i + c) {
				return true
			}
		}
		return false
	}
	return m.repeatFrom(n, 0, i, k)
}

// run is how many units from i the single-unit node b matches in a row (at most max, unless
// max is -1). The last unbounded run is remembered per node: a later start inside it ends at the
// same place, so scanning a long run again from every start is not quadratic.
func (m *matcher) run(b *node, i, max int) int {
	end := -1
	if c, ok := m.runs[b]; ok && i >= c[0] && i <= c[1] {
		end = c[1]
	} else {
		end = i
		for end < len(m.in) && b.matches(m.in[end]) {
			end++
		}
		if m.runs == nil {
			m.runs = map[*node][2]int{}
		}
		m.runs[b] = [2]int{i, end}
	}
	n := end - i
	if max >= 0 && n > max {
		n = max
	}
	return n
}

func (m *matcher) repeatFrom(n *node, count, i int, k func(int) bool) bool {
	more := func() bool {
		if n.max >= 0 && count >= n.max {
			return false
		}
		saved := append([]int(nil), m.caps...)
		ok := m.match(n.body, i, func(j int) bool {
			if j == i && count >= n.min {
				return false // an empty iteration ends the loop (ECMA-262 RepeatMatcher)
			}
			return m.repeatFrom(n, count+1, j, k)
		})
		if !ok {
			copy(m.caps, saved)
		}
		return ok
	}
	if count < n.min {
		return more()
	}
	if n.greedy {
		return more() || k(i)
	}
	return k(i) || more()
}

// firstSet: the units a non-empty match can start with, or nil when a match may be empty (or
// start anywhere).
func (re *jsRegexp) firstSet() []bool {
	set := make([]bool, 0x10000)
	var first func(n *node) (empty bool)
	first = func(n *node) bool {
		switch n.kind {
		case nChar, nClass:
			for u := 0; u <= 0xFFFF; u++ {
				if n.matches(uint16(u)) {
					set[u] = true
				}
			}
			return false
		case nSeq:
			for _, s := range n.subs {
				if !first(s) {
					return false
				}
			}
			return true
		case nAlt:
			empty := false
			for _, s := range n.subs {
				if first(s) {
					empty = true
				}
			}
			return empty
		case nGroup:
			return first(n.body)
		case nRepeat:
			e := first(n.body)
			return e || n.min == 0
		}
		return true // assertions and lookarounds are zero-width
	}
	if first(re.root) {
		return nil
	}
	return set
}

// exec finds the first match at or after from: the captures (2 per group, group 0 the whole
// match; -1 unset), or nil.
func (re *jsRegexp) exec(in []uint16, from int) []int {
	m := &matcher{re: re, in: in, caps: make([]int, 2*re.groups)}
	for start := from; start <= len(in); start++ {
		if re.first != nil && (start == len(in) || !re.first[in[start]]) {
			continue
		}
		for k := range m.caps {
			m.caps[k] = -1
		}
		end := -1
		if m.match(re.root, start, func(j int) bool { end = j; return true }) {
			m.caps[0], m.caps[1] = start, end
			return m.caps
		}
	}
	return nil
}

// test is re.test(s) for a non-global pattern.
func (re *jsRegexp) test(s string) bool { return re.exec(js.ToUTF16(s), 0) != nil }

// replaceAll is s.replace(re, replacement) for a global re: every match, left to right, an empty
// match advancing one unit. replacement gets the match and its groups (nil for undefined).
func (re *jsRegexp) replaceAll(s string, replacement func(match []uint16, groups [][]uint16) []uint16) string {
	in := js.ToUTF16(s)
	var out []uint16
	next, last := 0, 0
	for last <= len(in) {
		caps := re.exec(in, last)
		if caps == nil {
			break
		}
		start, end := caps[0], caps[1]
		groups := make([][]uint16, re.groups-1)
		for g := 1; g < re.groups; g++ {
			if caps[2*g] >= 0 {
				groups[g-1] = in[caps[2*g]:caps[2*g+1]]
			}
		}
		out = append(out, in[next:start]...)
		out = append(out, replacement(in[start:end], groups)...)
		next = end
		last = end
		if end == start {
			last++
		}
	}
	out = append(out, in[next:]...)
	return js.FromUTF16(out)
}

// template is a replacement string with JavaScript's $ patterns ($$, $&, $1..$99; $` and $'
// are not needed by redact.ts and are written as they are).
func template(t string) func(match []uint16, groups [][]uint16) []uint16 {
	tu := js.ToUTF16(t)
	return func(match []uint16, groups [][]uint16) []uint16 {
		var out []uint16
		for i := 0; i < len(tu); i++ {
			c := tu[i]
			if c != '$' || i+1 >= len(tu) {
				out = append(out, c)
				continue
			}
			d := tu[i+1]
			switch {
			case d == '$':
				out = append(out, '$')
				i++
			case d == '&':
				out = append(out, match...)
				i++
			case d >= '0' && d <= '9':
				// Two digits when that names a group, else one (ECMA-262 GetSubstitution).
				n1 := int(d - '0')
				if i+2 < len(tu) && tu[i+2] >= '0' && tu[i+2] <= '9' {
					if n2 := n1*10 + int(tu[i+2]-'0'); n2 >= 1 && n2 <= len(groups) {
						out = append(out, groups[n2-1]...)
						i += 2
						continue
					}
				}
				if n1 >= 1 && n1 <= len(groups) {
					out = append(out, groups[n1-1]...)
					i++
					continue
				}
				out = append(out, c)
			default:
				out = append(out, c)
			}
		}
		return out
	}
}
