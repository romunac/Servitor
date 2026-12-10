//go:build linux

package collect

import (
	"os"
	"path/filepath"
	"testing"
)

func fakeRoot(t *testing.T, files map[string]string) {
	t.Helper()
	dir := t.TempDir()
	for name, content := range files {
		path := filepath.Join(dir, name)
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	old := root
	root = dir
	t.Cleanup(func() { root = old })
}

func TestParseCPULineExcludesGuestTime(t *testing.T) {
	// user nice system idle iowait irq softirq steal guest guest_nice
	total, idle, err := parseCPULine("cpu  100 0 50 800 50 0 0 0 90 10")
	if err != nil {
		t.Fatal(err)
	}
	if total != 1000 {
		t.Fatalf("total = %d, want 1000 (guest time must not be counted twice)", total)
	}
	if idle != 850 {
		t.Fatalf("idle = %d, want 850", idle)
	}
}

func TestParseCPULineRejectsBadInput(t *testing.T) {
	for _, line := range []string{"", "cpu 1 2", "intr 1 2 3 4 5", "cpu 1 x 3 4 5"} {
		if _, _, err := parseCPULine(line); err == nil {
			t.Errorf("parseCPULine(%q) succeeded, want error", line)
		}
	}
}

func TestBusyPercent(t *testing.T) {
	got, err := busyPercent(1000, 800, 1200, 950)
	if err != nil {
		t.Fatal(err)
	}
	if got != 25 {
		t.Fatalf("busy = %v, want 25", got)
	}
	if _, err := busyPercent(1000, 800, 1000, 800); err == nil {
		t.Fatal("no elapsed time should be an error")
	}
}

func TestMemoryPercent(t *testing.T) {
	fakeRoot(t, map[string]string{
		"proc/meminfo": "MemTotal:       1000 kB\nMemFree:         100 kB\nMemAvailable:    250 kB\n",
	})
	got, err := memoryPercent()
	if err != nil {
		t.Fatal(err)
	}
	if got != 75 {
		t.Fatalf("memory = %v, want 75", got)
	}
}

func TestTemperaturesGiveEachSensorItsOwnSource(t *testing.T) {
	fakeRoot(t, map[string]string{
		"sys/class/hwmon/hwmon0/name":          "coretemp\n",
		"sys/class/hwmon/hwmon0/temp1_input":   "55000\n",
		"sys/class/hwmon/hwmon0/temp1_label":   "Package id 0\n",
		"sys/class/hwmon/hwmon0/temp2_input":   "52000\n",
		"sys/class/hwmon/hwmon0/temp2_label":   "Core 0\n",
		"sys/class/hwmon/hwmon1/temp1_input":   "40500\n",  // no name, no label
		"sys/class/hwmon/hwmon1/temp2_input":   "999999\n", // out of range: dropped
		"sys/class/thermal/thermal_zone0/temp": "48000\n",
		"sys/class/thermal/thermal_zone0/type": "x86_pkg_temp\n",
	})
	got := map[string]float64{}
	for _, m := range temperatures() {
		if m.Name != "temperature_c" || m.Unit != "celsius" {
			t.Fatalf("unexpected metric %+v", m)
		}
		if _, dup := got[m.Source]; dup {
			t.Fatalf("duplicate source %q", m.Source)
		}
		got[m.Source] = m.Value
	}
	want := map[string]float64{
		"hwmon0/coretemp/Package id 0": 55,
		"hwmon0/coretemp/Core 0":       52,
		"hwmon1/temp1":                 40.5,
		"thermal_zone0/x86_pkg_temp":   48,
	}
	if len(got) != len(want) {
		t.Fatalf("got %v, want %v", got, want)
	}
	for source, value := range want {
		if got[source] != value {
			t.Errorf("source %q = %v, want %v (all: %v)", source, got[source], value, got)
		}
	}
}

func TestLimitKeepsSourceWithinAPIBound(t *testing.T) {
	long := make([]byte, 150)
	for i := range long {
		long[i] = 'a'
	}
	if n := len(limit(string(long))); n != 100 {
		t.Fatalf("len = %d, want 100", n)
	}
}
