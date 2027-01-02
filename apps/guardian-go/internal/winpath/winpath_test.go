package winpath

import (
	"encoding/json"
	"testing"
)

// Vectors printed by Node 24's path.win32 (cwd C:\cwd\dir for the first resolve set, C:\cwd for
// the UNC set).
const vectors = `
{"r":[["C:\\a\\..\\..\\b","C:\\b"],["C:/x//y/./z/","C:\\x\\y\\z"],["\\server\\share","C:\\server\\share"],["\\server\\share\\a\\..\\..","C:\\server"],["\\.\\pipe\\x","C:\\pipe\\x"],["\\?\\C:\\x","C:\\?\\C:\\x"],["C:","C:\\cwd\\dir"],["C:x","C:\\cwd\\dir\\x"],["D:\\a","D:\\a"],["/abs/x","C:\\abs\\x"],["\\server","C:\\server"],["C:\\a\\b\\..\\..\\..","C:\\"],["C:\\é\\😀\\..","C:\\é"],["c:\\CON:","c:\\CON:"],["rel\\x","C:\\cwd\\dir\\rel\\x"]],"n":[["","."],["/","\\"],["C:","C:."],["C:x\\..\\..","C:.."],["con:",".\\con:."],["x:y:","x:y:"],["a\\..\\..",".."],["\\server\\share","\\server\\share"],["\\server\\share\\x\\","\\server\\share\\x\\"],["\\.\\COM1:x","\\COM1:x"],["C:\\a\\b\\","C:\\a\\b\\"],["CON","CON"],["CON:x",".\\CON:x"],["./c:/x",".\\c:\\x"],["a:b:\\","a:b:\\"],["\\?\\x","\\?\\x"]],"j":[[["C:\\Windows","System32","conhost.exe"],"C:\\Windows\\System32\\conhost.exe"],[["//server","share"],"\\\\server\\share\\"],[["\\\\x","y"],"\\\\x\\y\\"],[["",""],"."],[["a","CON:x"],"a\\CON:x"],[["C:\\home","guardian"],"C:\\home\\guardian"],[["C:\\","..","x"],"C:\\x"]]}
`

const uncVectors = `
[["\\\\server\\share","\\\\server\\share\\","\\\\server\\share\\"],["\\\\server\\share\\a\\..\\..","\\\\server\\share\\","\\\\server\\share\\"],["\\\\.\\pipe\\x","\\\\.\\pipe\\x","\\\\.\\pipe\\x"],["\\\\?\\C:\\x","\\\\?\\C:\\x","\\\\?\\C:\\x"],["\\\\server","C:\\server","\\server"],["\\\\server\\share\\x\\","\\\\server\\share\\x","\\\\server\\share\\x\\"],["\\\\.\\COM1:x","\\\\.\\COM1:x","\\\\?\\COM1:\\x"],["\\\\\\","C:\\","\\"]]
`

func TestAgainstNode(t *testing.T) {
	var v struct {
		R [][2]string          `json:"r"`
		N [][2]string          `json:"n"`
		J [][2]json.RawMessage `json:"j"`
	}
	if err := json.Unmarshal([]byte(vectors), &v); err != nil {
		t.Fatal(err)
	}
	for _, c := range v.R {
		if got := Resolve(`C:\cwd\dir`, c[0]); got != c[1] {
			t.Errorf("resolve(%q) = %q, want %q", c[0], got, c[1])
		}
	}
	for _, c := range v.N {
		if got := Normalize(c[0]); got != c[1] {
			t.Errorf("normalize(%q) = %q, want %q", c[0], got, c[1])
		}
	}
	for _, c := range v.J {
		var args []string
		var want string
		_ = json.Unmarshal(c[0], &args)
		_ = json.Unmarshal(c[1], &want)
		if got := Join(args...); got != want {
			t.Errorf("join(%q) = %q, want %q", args, got, want)
		}
	}
	var u [][3]string
	if err := json.Unmarshal([]byte(uncVectors), &u); err != nil {
		t.Fatal(err)
	}
	for _, c := range u {
		if got := Resolve(`C:\cwd`, c[0]); got != c[1] {
			t.Errorf("resolve(%q) = %q, want %q", c[0], got, c[1])
		}
		if got := Normalize(c[0]); got != c[2] {
			t.Errorf("normalize(%q) = %q, want %q", c[0], got, c[2])
		}
	}
}

func TestResolveUsesCwd(t *testing.T) {
	old := Cwd
	defer func() { Cwd = old }()
	Cwd = func() string { return `D:\work` }
	if got := Resolve(`x\y`); got != `D:\work\x\y` {
		t.Errorf("got %q", got)
	}
	if got := Resolve(""); got != `D:\work` {
		t.Errorf("got %q", got)
	}
}
