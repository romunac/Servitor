import test from 'node:test';
import assert from 'node:assert/strict';
import { Counter, Histogram, requestIdFrom, telemetryResult } from './metrics.js';

test('counter: pre-declared label values start at 0 and only go up', () => {
  const c = new Counter('x_total', 'Help.', { name: 'result', values: ['ok', 'bad'] });
  c.inc('ok');
  c.inc('ok', 2);
  assert.deepEqual(c.render(), ['# HELP x_total Help.', '# TYPE x_total counter', 'x_total{result="ok"} 3', 'x_total{result="bad"} 0']);
  assert.throws(() => c.inc('other'), /unknown label value/);
  assert.throws(() => c.inc('ok', -1), /only go up/);
  const plain = new Counter('y_total', 'Help.');
  plain.inc('', 4);
  assert.equal(plain.render().at(-1), 'y_total 4');
});

test('histogram: buckets are cumulative, with sum and count', () => {
  const h = new Histogram('d_seconds', 'Help.', [0.1, 1]);
  h.observe(0.05);
  h.observe(0.5);
  h.observe(3);
  h.observe(Number.NaN); // ignored
  assert.deepEqual(h.render().slice(2), [
    'd_seconds_bucket{le="0.1"} 1',
    'd_seconds_bucket{le="1"} 2',
    'd_seconds_bucket{le="+Inf"} 3',
    'd_seconds_sum 3.55',
    'd_seconds_count 3'
  ]);
  assert.throws(() => new Histogram('bad', 'Help.', [1, 1]), /must increase/);
});

test('telemetry result labels', () => {
  assert.equal(telemetryResult(202, false), 'accepted');
  assert.equal(telemetryResult(202, true), 'duplicate');
  assert.equal(telemetryResult(400, false), 'invalid');
  assert.equal(telemetryResult(413, false), 'invalid');
  assert.equal(telemetryResult(429, false), 'rate_limited');
  assert.equal(telemetryResult(401, false), 'unauthorized');
  assert.equal(telemetryResult(403, false), 'forbidden');
  assert.equal(telemetryResult(500, false), 'error');
});

test('request ids: short opaque tokens are kept, anything else is replaced', () => {
  const gen = () => 'generated';
  assert.equal(requestIdFrom('abc-123_X.y', gen), 'abc-123_X.y');
  assert.equal(requestIdFrom(undefined, gen), 'generated');
  assert.equal(requestIdFrom('', gen), 'generated');
  assert.equal(requestIdFrom('someone@example.com', gen), 'generated');
  assert.equal(requestIdFrom('a b', gen), 'generated');
  assert.equal(requestIdFrom('x'.repeat(65), gen), 'generated');
  assert.equal(requestIdFrom('line\nbreak', gen), 'generated');
});
