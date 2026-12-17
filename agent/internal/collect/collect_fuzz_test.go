//go:build linux

package collect

import (
	"strings"
	"testing"
)

// FuzzParseCPULine checks that any /proc/stat first line, however mangled,
// either fails to parse or yields idle time that fits inside the total.
// `go test` runs the seeds below; `go test -fuzz=FuzzParseCPULine` explores.
func FuzzParseCPULine(f *testing.F) {
	for _, seed := range []string{
		"cpu  4705 356 584 3699 23 23 0 0 0 0",
		"cpu 1 2 3 4",
		"cpu0 1 2 3 4 5",
		"cpu 18446744073709551615 1 1 1 1",
		"cpu 9223372036854775808 9223372036854775808 0 0 0",
		"cpu 18446744073709551615 0 0 5 0",
		"cpu -1 2 3 4 5",
		"",
		"cpu",
	} {
		f.Add(seed)
	}
	f.Fuzz(func(t *testing.T, line string) {
		total, idle, err := parseCPULine(line)
		if err != nil {
			return
		}
		if idle > total {
			t.Fatalf("parseCPULine(%q) = total %d, idle %d: idle exceeds total", line, total, idle)
		}
		if !strings.HasPrefix(strings.TrimSpace(line), "cpu") {
			t.Fatalf("parseCPULine(%q) accepted a line that is not the cpu line", line)
		}
	})
}

// FuzzBusyPercent checks that two readings either give an error or a
// percentage the caller can clamp, never NaN or infinity.
func FuzzBusyPercent(f *testing.F) {
	f.Add(uint64(1000), uint64(800), uint64(1100), uint64(875))
	f.Add(uint64(0), uint64(0), uint64(0), uint64(0))
	f.Add(uint64(1), uint64(0), uint64(18446744073709551615), uint64(18446744073709551615))
	f.Fuzz(func(t *testing.T, t1, i1, t2, i2 uint64) {
		got, err := busyPercent(t1, i1, t2, i2)
		if err != nil {
			return
		}
		if got != got || got > 1e308 || got < -1e308 {
			t.Fatalf("busyPercent(%d, %d, %d, %d) = %v", t1, i1, t2, i2, got)
		}
	})
}
