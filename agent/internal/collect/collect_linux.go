//go:build linux

package collect

import (
	"bufio"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

type Metric struct {
	Name   string
	Value  float64
	Unit   string
	Source string
}

// root is the filesystem root the collectors read from. Tests point it at a
// fake /proc and /sys tree.
var root = "/"

func Read() []Metric {
	var metrics []Metric
	if value, err := cpuPercent(); err == nil {
		metrics = append(metrics, Metric{"cpu_percent", clampPercent(value), "percent", "proc/stat"})
	}
	if value, err := memoryPercent(); err == nil {
		metrics = append(metrics, Metric{"memory_percent", clampPercent(value), "percent", "proc/meminfo"})
	}
	metrics = append(metrics, temperatures()...)
	return metrics
}

// clampPercent keeps a percentage inside [0, 100]; the API rejects values
// outside that range, and counter quirks can push a reading slightly over.
func clampPercent(v float64) float64 {
	if v < 0 {
		return 0
	}
	if v > 100 {
		return 100
	}
	return v
}

// readCPUTimes returns total and idle jiffies from the aggregate "cpu" line
// of /proc/stat.
func readCPUTimes() (total, idle uint64, err error) {
	f, err := os.Open(filepath.Join(root, "proc/stat"))
	if err != nil {
		return 0, 0, err
	}
	defer f.Close()
	s := bufio.NewScanner(f)
	if !s.Scan() {
		if s.Err() != nil {
			return 0, 0, s.Err()
		}
		return 0, 0, os.ErrInvalid
	}
	return parseCPULine(s.Text())
}

// parseCPULine parses "cpu user nice system idle iowait irq softirq steal
// guest guest_nice". The kernel already counts guest and guest_nice inside
// user and nice, so they are left out of the total to avoid counting them
// twice on hosts that run virtual machines.
func parseCPULine(line string) (total, idle uint64, err error) {
	fields := strings.Fields(line)
	if len(fields) < 5 || fields[0] != "cpu" {
		return 0, 0, os.ErrInvalid
	}
	for i, field := range fields[1:] {
		if i >= 8 { // guest, guest_nice
			break
		}
		n, e := strconv.ParseUint(field, 10, 64)
		if e != nil {
			return 0, 0, e
		}
		if total+n < total { // a counter sum that wraps cannot be real
			return 0, 0, os.ErrInvalid
		}
		total += n
		if i == 3 || i == 4 { // idle, iowait
			idle += n
		}
	}
	return total, idle, nil
}

// cpuSample is the previous reading of /proc/stat. CPU use is measured
// between consecutive calls to Read, so each sample covers the whole
// interval since the last one: a burst between samples counts, where a
// short window taken at sample time would miss it.
type cpuSample struct {
	total, idle uint64
	ok          bool
}

var lastCPU cpuSample

// firstCPUWindow is how long the very first reading waits, when there is no
// earlier reading to measure from.
const firstCPUWindow = 100 * time.Millisecond

func cpuPercent() (float64, error) {
	t2, i2, err := readCPUTimes()
	if err != nil {
		lastCPU = cpuSample{}
		return 0, err
	}
	prev := lastCPU
	lastCPU = cpuSample{total: t2, idle: i2, ok: true}
	if prev.ok {
		if busy, err := busyPercent(prev.total, prev.idle, t2, i2); err == nil {
			return busy, nil
		}
		// Counters went backwards or did not move: measure a fresh window.
	}
	time.Sleep(firstCPUWindow)
	t3, i3, err := readCPUTimes()
	if err != nil {
		lastCPU = cpuSample{}
		return 0, err
	}
	lastCPU = cpuSample{total: t3, idle: i3, ok: true}
	return busyPercent(t2, i2, t3, i3)
}

func busyPercent(t1, i1, t2, i2 uint64) (float64, error) {
	if t2 <= t1 || i2 < i1 {
		return 0, os.ErrInvalid
	}
	dt, di := float64(t2-t1), float64(i2-i1)
	return 100 * (dt - di) / dt, nil
}

func memoryPercent() (float64, error) {
	f, err := os.Open(filepath.Join(root, "proc/meminfo"))
	if err != nil {
		return 0, err
	}
	defer f.Close()
	values := map[string]float64{}
	s := bufio.NewScanner(f)
	for s.Scan() {
		p := strings.Fields(s.Text())
		if len(p) >= 2 {
			n, e := strconv.ParseFloat(p[1], 64)
			if e == nil {
				values[strings.TrimSuffix(p[0], ":")] = n
			}
		}
	}
	total := values["MemTotal"]
	if total == 0 {
		return 0, os.ErrInvalid
	}
	available, ok := values["MemAvailable"]
	if !ok {
		// Kernels before 3.14 have no MemAvailable. Without this estimate a
		// missing field read as zero and the host showed 100% memory used.
		available = values["MemFree"] + values["Buffers"] + values["Cached"]
	}
	return clampPercent(100 * (total - available) / total), nil
}

// SensorReport describes one discovered temperature input, whether or not
// it produced a usable reading. It is what --list-sensors prints.
type SensorReport struct {
	Path   string   `json:"path"`
	Kind   string   `json:"kind"`            // "hwmon" or "thermal_zone"
	Chip   string   `json:"chip,omitempty"`  // hwmon "name" or thermal zone "type"
	Label  string   `json:"label,omitempty"` // hwmon tempN_label, when present
	Source string   `json:"source"`          // the source string sent with samples
	Status string   `json:"status"`          // ok | unreadable | parse_error | out_of_range
	Value  *float64 `json:"valueCelsius,omitempty"`
	Unit   string   `json:"unit"`
	Error  string   `json:"error,omitempty"`
}

// DiscoverTemperatures lists every hwmon temp*_input and thermal zone temp
// file with its status. Values are millidegrees Celsius in sysfs; anything
// outside -40..200 C is reported as out_of_range and never sent.
func DiscoverTemperatures() []SensorReport {
	var out []SensorReport
	inputs, _ := filepath.Glob(filepath.Join(root, "sys/class/hwmon/hwmon*/temp*_input"))
	sort.Strings(inputs)
	for _, path := range inputs {
		dir := filepath.Dir(path)
		sensor := strings.TrimSuffix(filepath.Base(path), "_input")
		out = append(out, readSensor(SensorReport{
			Path:   path,
			Kind:   "hwmon",
			Chip:   readTrimmed(filepath.Join(dir, "name")),
			Label:  readTrimmed(filepath.Join(dir, sensor+"_label")),
			Source: hwmonSource(path),
			Unit:   "celsius",
		}))
	}
	zones, _ := filepath.Glob(filepath.Join(root, "sys/class/thermal/thermal_zone*/temp"))
	sort.Strings(zones)
	for _, path := range zones {
		out = append(out, readSensor(SensorReport{
			Path:   path,
			Kind:   "thermal_zone",
			Chip:   readTrimmed(filepath.Join(filepath.Dir(path), "type")),
			Source: thermalZoneSource(path),
			Unit:   "celsius",
		}))
	}
	return out
}

func readSensor(r SensorReport) SensorReport {
	b, err := os.ReadFile(r.Path)
	if err != nil {
		r.Status, r.Error = "unreadable", err.Error()
		return r
	}
	raw, err := strconv.ParseFloat(strings.TrimSpace(string(b)), 64)
	if err != nil {
		r.Status, r.Error = "parse_error", err.Error()
		return r
	}
	c := raw / 1000
	r.Value = &c
	if c < -40 || c > 200 {
		r.Status = "out_of_range"
		return r
	}
	r.Status = "ok"
	return r
}

func temperatures() []Metric {
	var out []Metric
	for _, r := range DiscoverTemperatures() {
		if r.Status == "ok" {
			out = append(out, Metric{"temperature_c", *r.Value, "celsius", r.Source})
		}
	}
	return out
}

// hwmonSource names one sensor of a hwmon chip, e.g. "hwmon1/coretemp/Core 0".
// Several temp*_input files share a chip, so the chip alone cannot tell them
// apart. The kernel's label is used where it exists, else the sensor's file
// stem ("temp2").
func hwmonSource(inputPath string) string {
	dir := filepath.Dir(inputPath)
	sensor := strings.TrimSuffix(filepath.Base(inputPath), "_input")
	if label := readTrimmed(filepath.Join(dir, sensor+"_label")); label != "" {
		sensor = label
	}
	parts := []string{filepath.Base(dir)}
	if chip := readTrimmed(filepath.Join(dir, "name")); chip != "" {
		parts = append(parts, chip)
	}
	return limit(strings.Join(append(parts, sensor), "/"))
}

// thermalZoneSource names a thermal zone with its type, e.g.
// "thermal_zone0/x86_pkg_temp".
func thermalZoneSource(tempPath string) string {
	dir := filepath.Dir(tempPath)
	source := filepath.Base(dir)
	if kind := readTrimmed(filepath.Join(dir, "type")); kind != "" {
		source += "/" + kind
	}
	return limit(source)
}

func readTrimmed(path string) string {
	b, err := os.ReadFile(path)
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(b))
}

// limit keeps a source within the API's 100-character limit. It cuts at a
// character boundary, so a long non-ASCII label never ends in half a
// character (which JSON encoding would turn into U+FFFD).
func limit(s string) string {
	const max = 100
	if len(s) <= max {
		return s
	}
	cut := max
	for cut > 0 && !utf8.RuneStart(s[cut]) {
		cut--
	}
	return s[:cut]
}
