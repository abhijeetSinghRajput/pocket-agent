package proc

import (
	"reflect"
	"testing"
)

func TestAncestors(t *testing.T) {
	table := []Row{{Pid: 10, Ppid: 5}, {Pid: 5, Ppid: 1}, {Pid: 1, Ppid: 0}, {Pid: 7, Ppid: 8}, {Pid: 8, Ppid: 7}, {Pid: 3, Ppid: 3}}
	cases := map[int][]int{10: {5, 1}, 1: {}, 7: {8, 7}, 3: {}, 99: {}}
	for pid, want := range cases {
		if got := Ancestors(table, pid, 64); !reflect.DeepEqual(got, want) {
			t.Errorf("Ancestors(%d) = %v, want %v", pid, got, want)
		}
	}
	if got := Ancestors(table, 10, 1); !reflect.DeepEqual(got, []int{5}) {
		t.Errorf("max: %v", got)
	}
}

func TestParsePs(t *testing.T) {
	out := "    1     0 /sbin/launchd\n  412     1 /usr/libexec/logd\n" +
		"98765   412 /opt/homebrew/bin/node /Users/me/Library/Application Support/PocketAgent/supervisor/supervisor.js\n" +
		"  77     1 \n" + // empty command: no match (\s+ then nothing: still matches? see below)
		"  88     1 bad\rline\n" + // \r: JavaScript's `.` stops there and `$` fails
		"garbage\n\n"
	got := ParsePs(out)
	want := []Row{
		{1, 0, "/sbin/launchd"},
		{412, 1, "/usr/libexec/logd"},
		{98765, 412, "/opt/homebrew/bin/node /Users/me/Library/Application Support/PocketAgent/supervisor/supervisor.js"},
		{77, 1, ""},
	}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("ParsePs = %#v", got)
	}
}
