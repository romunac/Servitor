import { describe, expect, it } from 'vitest';
import type { HistoryPoint } from './api';
import { chartGeometry, segments, yDomain } from './chart';

const point = (minute: number, avg: number, min = avg, max = avg): HistoryPoint => ({
  start: new Date(Date.UTC(2026, 11, 13, 0, minute)).toISOString(),
  avg,
  min,
  max,
  count: 1
});

describe('segments', () => {
  it('keeps consecutive buckets together and splits at a missing bucket', () => {
    const runs = segments([point(0, 1), point(1, 2), point(3, 3), point(4, 4), point(9, 5)], 60);
    expect(runs.map((run) => run.map((p) => p.avg))).toEqual([[1, 2], [3, 4], [5]]);
  });

  it('returns nothing for no points', () => {
    expect(segments([], 60)).toEqual([]);
  });
});

describe('yDomain', () => {
  it('pins percentages to 0–100', () => {
    expect(yDomain([point(0, 140)], true)).toEqual([0, 100]);
  });

  it('pads temperatures around their min and max', () => {
    const [low, high] = yDomain([point(0, 50, 40, 60)], false);
    expect(low).toBeLessThan(40);
    expect(high).toBeGreaterThan(60);
  });

  it('widens a flat series so it does not divide by zero', () => {
    const [low, high] = yDomain([point(0, 50), point(1, 50)], false);
    expect(high).toBeGreaterThan(low);
  });
});

describe('chartGeometry', () => {
  const from = new Date(Date.UTC(2026, 11, 13, 0, 0));
  const to = new Date(Date.UTC(2026, 11, 13, 0, 10));
  const box = { width: 100, height: 100 };

  it('draws one line and band per run and a dot for a lone bucket', () => {
    const geometry = chartGeometry([point(0, 10), point(1, 20), point(5, 50)], 60, from, to, box, true);
    expect(geometry.lines).toHaveLength(1);
    expect(geometry.bands).toHaveLength(1);
    expect(geometry.dots).toEqual([{ x: 55, y: 50 }]);
  });

  it('plots buckets at their middle and higher values higher up', () => {
    const geometry = chartGeometry([point(0, 0), point(1, 100)], 60, from, to, box, true);
    expect(geometry.lines[0]).toBe('M5 100 L15 0');
  });

  it('closes the band from max forward and back along min', () => {
    const geometry = chartGeometry([point(0, 50, 40, 60), point(1, 50, 40, 60)], 60, from, to, box, true);
    expect(geometry.bands[0]).toBe('M5 40 L15 40 L15 60 L5 60 Z');
  });
});
