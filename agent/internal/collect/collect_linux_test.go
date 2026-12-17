//go:build linux

package collect

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"unicode/utf8"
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

func TestMemoryPercentWithoutMemAvailable(t *testing.T) {
	fakeRoot(t, map[string]string{
		"proc/meminfo": "MemTotal:       1000 kB\nMemFree:         100 kB\nBuffers:          50 kB\nCached:          150 kB\n",
	})
	got, err := memoryPercent()
	if err != nil {
		t.Fatal(err)
	}
	if got != 70 {
		t.Fatalf("memory = %v, want 70 (free + buffers + cached counted as available)", got)
	}
}

func TestLimitCutsAtACharacterBoundary(t *testing.T) {
	long := strings.Repeat("a", 99) + "é" + "tail" // "é" is two bytes, at bytes 99-100
	got := limit(long)
	if !utf8.ValidString(got) {
		t.Fatalf("limit returned invalid UTF-8: %q", got)
	}
	if got != strings.Repeat("a", 99) {
		t.Fatalf("limit = %q, want the 99 a's before the split character", got)
	}
	if limit("short") != "short" {
		t.Fatal("a short source must be kept as it is")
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

func TestDiscoverTemperaturesReportsEveryInputWithStatus(t *testing.T) {
	fakeRoot(t, map[string]string{
		"sys/class/hwmon/hwmon1/name":          "coretemp\n",
		"sys/class/hwmon/hwmon1/temp1_input":   "45000\n",
		"sys/class/hwmon/hwmon1/temp1_label":   "Package id 0\n",
		"sys/class/hwmon/hwmon1/temp2_input":   "garbage\n",
		"sys/class/hwmon/hwmon1/temp3_input":   "-273150\n", // disconnected probe
		"sys/class/thermal/thermal_zone0/type": "acpitz\n",
		"sys/class/thermal/thermal_zone0/temp": "27800\n",
	})
	// A directory where a file is expected cannot be read.
	if err := os.MkdirAll(filepath.Join(root, "sys/class/hwmon/hwmon1/temp4_input"), 0o755); err != nil {
		t.Fatal(err)
	}

	got := map[string]SensorReport{}
	for _, r := range DiscoverTemperatures() {
		got[filepath.Base(r.Path)+"@"+r.Kind] = r
	}
	cases := []struct{ key, status, source string }{
		{"temp1_input@hwmon", "ok", "hwmon1/coretemp/Package id 0"},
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
	if r := got["temp1_input@hwmon"]; r.Chip != "coretemp" || r.Label != "Package id 0" {
		t.Errorf("temp1 chip/label = %q/%q", r.Chip, r.Label)
	}
	if m := temperatures(); len(m) != 2 {
		t.Fatalf("temperatures() = %+v, want only the two ok sensors", m)
	}
}

func TestNoSensorsIsReportedAsEmptyNotZero(t *testing.T) {
	fakeRoot(t, map[string]string{})
	if r := DiscoverTemperatures(); len(r) != 0 {
		t.Fatalf("DiscoverTemperatures() = %+v, want none", r)
	}
	if m := temperatures(); len(m) != 0 {
		t.Fatalf("temperatures() = %+v; a missing sensor must not become a reading", m)
	}
}

func TestCPUPercentCoversTheWholeIntervalBetweenReads(t *testing.T) {
	fakeRoot(t, map[string]string{"proc/stat": "cpu  100 0 100 800 0 0 0 0 0 0\n"})
	lastCPU = cpuSample{}
	t.Cleanup(func() { lastCPU = cpuSample{} })
	if _, err := cpuPercent(); err == nil {
		t.Fatal("first read with unchanged counters should report no elapsed time")
	}

	// Between two reads, 400 jiffies passed and 300 of them were busy.
	lastCPU = cpuSample{total: 1000, idle: 800, ok: true}
	path := filepath.Join(root, "proc/stat")
	if err := os.WriteFile(path, []byte("cpu  300 0 200 900 0 0 0 0 0 0\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	got, err := cpuPercent()
	if err != nil {
		t.Fatal(err)
	}
	if got != 75 {
		t.Fatalf("busy = %v, want 75 over the whole interval", got)
	}
	if lastCPU.total != 1400 || lastCPU.idle != 900 {
		t.Fatalf("lastCPU = %+v, want the new reading kept for the next sample", lastCPU)
	}
}
