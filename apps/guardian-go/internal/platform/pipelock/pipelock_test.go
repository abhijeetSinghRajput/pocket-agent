package pipelock

import "testing"

func TestLineIsJSONStringify(t *testing.T) {
	got := string(Line("guardian", 1234, "1.2.0<&>", 1798352311485))
	want := `{"role":"guardian","pid":1234,"version":"1.2.0<&>","since":1798352311485}` + "\n"
	if got != want {
		t.Errorf("Line = %q, want %q", got, want)
	}
}

func TestParseLine(t *testing.T) {
	cases := map[string]State{
		`{"role":"agent","pid":7,"version":"v","since":3}`: Held,
		`{"pid":9,"role":42}`:                              Held, // other fields unchecked, as Node
		`{"pid":1e3}`:                                      Held, // Number.isInteger(1000)
		`{"pid":1.5}`:                                      Unresponsive,
		`{"pid":"5"}`:                                      Unresponsive,
		`{}`:                                               Unresponsive,
		`null`:                                             Unresponsive,
		`[1]`:                                              Unresponsive,
		`5`:                                                Unresponsive,
		`hello`:                                            Unresponsive,
	}
	for line, want := range cases {
		if got := parseLine([]byte(line)); got.State != want {
			t.Errorf("%s: %v, want %v", line, got.State, want)
		}
	}
	s := parseLine([]byte(`{"role":"update","pid":42,"version":"guardian","since":5}`))
	if s.Info.Role != "update" || s.Info.Pid != 42 || s.Info.Version != "guardian" || s.Info.Since != 5 {
		t.Errorf("info = %+v", s.Info)
	}
}
