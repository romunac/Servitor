//go:build linux

package collect

import (
	"os"
	"path/filepath"
	"testing"
)

func write(t *testing.T, path, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
}

func withSysRoot(t *testing.T) string {
	t.Helper()
	root := t.TempDir()
	old := sysRoot
	sysRoot = root
	t.Cleanup(func() { sysRoot = old })
	return root
}

func TestDiscoverTemperaturesStatusesAndSources(t *testing.T) {
	root := withSysRoot(t)
	hw := filepath.Join(root, "sys/class/hwmon/hwmon1")
	write(t, filepath.Join(hw, "name"), "coretemp\n")
	write(t, filepath.Join(hw, "temp1_input"), "45000\n")
	write(t, filepath.Join(hw, "temp1_label"), "Package id 0\n")
	write(t, filepath.Join(hw, "temp2_input"), "garbage\n")
	write(t, filepath.Join(hw, "temp3_input"), "-273150\n")                      // disconnected probe
	if err := os.MkdirAll(filepath.Join(hw, "temp4_input"), 0o755); err != nil { // read error
		t.Fatal(err)
	}
	tz := filepath.Join(root, "sys/class/thermal/thermal_zone0")
	write(t, filepath.Join(tz, "type"), "acpitz\n")
	write(t, filepath.Join(tz, "temp"), "27800\n")

	got := map[string]SensorReport{}
	for _, r := range DiscoverTemperatures() {
		got[filepath.Base(r.Path)+"@"+r.Kind] = r
	}
	cases := []struct{ key, status, source string }{
		{"temp1_input@hwmon", "ok", "hwmon1/coretemp/temp1:Package id 0"},
		{"temp2_input@hwmon", "parse_error", "hwmon1/coretemp/temp2"},
		{"temp3_input@hwmon", "out_of_range", "hwmon1/coretemp/temp3"},
		{"temp4_input@hwmon", "unreadable", "hwmon1/coretemp/temp4"},
		{"temp@thermal_zone", "ok", "thermal_zone0/acpitz"},
	}
	for _, c := range cases {
		r, ok := got[c.key]
		if !ok {
			t.Fatalf("missing %s in %+v", c.key, got)
		}
		if r.Status != c.status || r.Source != c.source || r.Unit != "celsius" {
			t.Errorf("%s = status %q source %q, want %q %q", c.key, r.Status, r.Source, c.status, c.source)
		}
	}
	if v := got["temp1_input@hwmon"].Value; v == nil || *v != 45 {
		t.Errorf("temp1 value = %v, want 45", v)
	}

	metrics := temperatures()
	if len(metrics) != 2 {
		t.Fatalf("temperatures() = %+v, want only the two ok sensors", metrics)
	}
}

func TestNoSensorsIsReportedAsEmptyNotZero(t *testing.T) {
	withSysRoot(t)
	if r := DiscoverTemperatures(); len(r) != 0 {
		t.Fatalf("DiscoverTemperatures() = %+v, want none", r)
	}
	if m := temperatures(); len(m) != 0 {
		t.Fatalf("temperatures() = %+v; a missing sensor must not become a reading", m)
	}
}
