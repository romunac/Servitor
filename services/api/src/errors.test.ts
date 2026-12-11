import test from 'node:test';
import assert from 'node:assert/strict';
import type { NextFunction, Request, Response } from 'express';
import { clientErrorStatus, finalErrorHandler } from './errors.js';

interface Recorded {
  status?: number;
  body?: unknown;
  nextCalledWith?: unknown;
}

function run(err: unknown, headersSent = false): Recorded {
  const recorded: Recorded = {};
  const res = {
    headersSent,
    status(code: number) {
      recorded.status = code;
      return this;
    },
    json(body: unknown) {
      recorded.body = body;
      return this;
    }
  } as unknown as Response;
  const next: NextFunction = (value?: unknown) => {
    recorded.nextCalledWith = value;
  };
  finalErrorHandler(err, {} as Request, res, next);
  return recorded;
}

function quietly<T>(fn: () => T): T {
  const { error, warn } = console;
  console.error = () => undefined;
  console.warn = () => undefined;
  try {
    return fn();
  } finally {
    console.error = error;
    console.warn = warn;
  }
}

test('clientErrorStatus accepts only 4xx statuses', () => {
  assert.equal(clientErrorStatus(Object.assign(new Error('bad json'), { status: 400 })), 400);
  assert.equal(clientErrorStatus({ statusCode: 413 }), 413);
  assert.equal(clientErrorStatus(Object.assign(new Error('boom'), { status: 503 })), undefined);
  assert.equal(clientErrorStatus(new Error('plain')), undefined);
  assert.equal(clientErrorStatus({ status: '400' }), undefined);
  assert.equal(clientErrorStatus(null), undefined);
  assert.equal(clientErrorStatus('text'), undefined);
});

test('malformed JSON keeps answering 400 invalid_request', () => {
  const err = Object.assign(new SyntaxError('Unexpected token'), { status: 400, type: 'entity.parse.failed' });
  const out = quietly(() => run(err));
  assert.equal(out.status, 400);
  assert.deepEqual(out.body, { error: 'invalid_request' });
});

test('an oversized body answers 413', () => {
  const out = quietly(() => run(Object.assign(new Error('request entity too large'), { status: 413 })));
  assert.equal(out.status, 413);
  assert.deepEqual(out.body, { error: 'invalid_request' });
});

test('an unexpected error answers 500 and does not leak its message', () => {
  const out = quietly(() => run(new Error('connection to database lost: secret-host:5432')));
  assert.equal(out.status, 500);
  assert.deepEqual(out.body, { error: 'internal_error' });
});

test('a non-Error throw answers 500', () => {
  const out = quietly(() => run('something odd'));
  assert.equal(out.status, 500);
});

test('an error after the response started is passed on to Express', () => {
  const err = new Error('late');
  const out = run(err, true);
  assert.equal(out.status, undefined);
  assert.equal(out.nextCalledWith, err);
});
