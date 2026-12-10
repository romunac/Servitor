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
)

type Metric struct {
	Name   string
	Value  float64
	Unit   string
	Source string
}

func Read() []Metric {
	var metrics []Metric
	if value, err := cpuPercent(); err == nil {
		metrics = append(metrics, Metric{"cpu_percent", value, "percent", "proc/stat"})
	}
	if value, err := memoryPercent(); err == nil {
		metrics = append(metrics, Metric{"memory_percent", value, "percent", "proc/meminfo"})
	}
	metrics = append(metrics, temperatures()...)
	return metrics
}

func cpuPercent() (float64, error) {
	read := func() (uint64, uint64, error) {
		f, err := os.Open("/proc/stat")
		if err != nil {
			return 0, 0, err
		}
		defer f.Close()
		s := bufio.NewScanner(f)
		if !s.Scan() {
			return 0, 0, s.Err()
		}
		fields := strings.Fields(s.Text())
		if len(fields) < 5 {
			return 0, 0, os.ErrInvalid
		}
		var total, idle uint64
		for i, field := range fields[1:] {
			n, e := strconv.ParseUint(field, 10, 64)
			if e != nil {
				return 0, 0, e
			}
			total += n
			if i == 3 || i == 4 {
				idle += n
			}
		}
		return total, idle, nil
	}
	t1, i1, err := read()
	if err != nil {
		return 0, err
	}
	time.Sleep(100 * time.Millisecond)
	t2, i2, err := read()
	if err != nil {
		return 0, err
	}
	dt, di := float64(t2-t1), float64(i2-i1)
	if dt <= 0 {
		return 0, os.ErrInvalid
	}
	return 100 * (dt - di) / dt, nil
}

func memoryPercent() (float64, error) {
	f, err := os.Open("/proc/meminfo")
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
	total, available := values["MemTotal"], values["MemAvailable"]
	if total == 0 {
		return 0, os.ErrInvalid
	}
	return 100 * (total - available) / total, nil
}

// sysRoot is the filesystem root for sysfs lookups; tests point it at a
// fake tree.
var sysRoot = "/"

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

func readTrimmed(path string) string {
	b, err := os.ReadFile(path)
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(b))
}

func truncate(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return s[:n]
}

// DiscoverTemperatures lists every hwmon temp*_input and thermal zone temp
// file with its status. Values are millidegrees Celsius in sysfs; anything
// outside -40..200 C is reported as out_of_range and never sent.
func DiscoverTemperatures() []SensorReport {
	var out []SensorReport
	hwmon, _ := filepath.Glob(filepath.Join(sysRoot, "sys/class/hwmon/hwmon*/temp*_input"))
	sort.Strings(hwmon)
	for _, path := range hwmon {
		dir := filepath.Dir(path)
		base := strings.TrimSuffix(filepath.Base(path), "_input")
		r := SensorReport{
			Path:  path,
			Kind:  "hwmon",
			Chip:  readTrimmed(filepath.Join(dir, "name")),
			Label: readTrimmed(filepath.Join(dir, base+"_label")),
			Unit:  "celsius",
		}
		src := filepath.Base(dir)
		if r.Chip != "" {
			src += "/" + r.Chip
		}
		src += "/" + base
		if r.Label != "" {
			src += ":" + r.Label
		}
		r.Source = truncate(src, 100)
		out = append(out, readSensor(r))
	}
	zones, _ := filepath.Glob(filepath.Join(sysRoot, "sys/class/thermal/thermal_zone*/temp"))
	sort.Strings(zones)
	for _, path := range zones {
		dir := filepath.Dir(path)
		r := SensorReport{Path: path, Kind: "thermal_zone", Chip: readTrimmed(filepath.Join(dir, "type")), Unit: "celsius"}
		src := filepath.Base(dir)
		if r.Chip != "" {
			src += "/" + r.Chip
		}
		r.Source = truncate(src, 100)
		out = append(out, readSensor(r))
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
