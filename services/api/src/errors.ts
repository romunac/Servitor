import type { NextFunction, Request, Response } from 'express';

/**
 * The HTTP status carried by an error that Express middleware raised for a
 * bad request, such as malformed JSON (400) or an oversized body (413).
 * Returns undefined for anything else, which is a server fault.
 */
export function clientErrorStatus(err: unknown): number | undefined {
  if (typeof err !== 'object' || err === null) return undefined;
  const { status, statusCode } = err as { status?: unknown; statusCode?: unknown };
  const value = typeof status === 'number' ? status : statusCode;
  return typeof value === 'number' && Number.isInteger(value) && value >= 400 && value < 500 ? value : undefined;
}

/**
 * Last error handler. Client errors keep their own status; every other error
 * is a server fault and answers 500, so it is not mistaken for a bad request
 * by clients, proxies or error tracking. The response never echoes the error.
 */
export function finalErrorHandler(err: unknown, _req: Request, res: Response, next: NextFunction): void {
  const requestId = String(res.locals?.requestId ?? '-');
  if (res.headersSent) {
    // Express closes the connection when a response is already under way.
    next(err);
    return;
  }
  const message = err instanceof Error ? err.message : String(err);
  const status = clientErrorStatus(err);
  if (status !== undefined) {
    console.warn('request_rejected', requestId, status, message);
    res.status(status).json({ error: 'invalid_request' });
    return;
  }
  console.error('request_failed', requestId, message);
  res.status(500).json({ error: 'internal_error' });
}
