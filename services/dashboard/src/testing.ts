// Test helpers: an in-memory Storage and a scripted fetch.

export class MemoryStorage {
  private readonly items = new Map<string, string>();
  getItem(key: string): string | null {
    return this.items.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.items.set(key, value);
  }
  removeItem(key: string): void {
    this.items.delete(key);
  }
}

export function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

export interface Call {
  url: string;
  method: string;
  authorization: string | null;
  body: unknown;
  signal: AbortSignal | null;
}

/** A fetch that records calls and answers with `route(call)`. */
export function scriptedFetch(route: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetchImpl = async (input: string, init?: RequestInit): Promise<Response> => {
    const headers = new Headers(init?.headers);
    const call: Call = {
      url: input,
      method: init?.method ?? 'GET',
      authorization: headers.get('authorization'),
      body: typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined,
      signal: init?.signal ?? null
    };
    calls.push(call);
    return route(call);
  };
  return { calls, fetchImpl };
}

/**
 * A text/event-stream response that sends `chunks` and then ends, or stays
 * open until `signal` aborts when `keepOpen` is set (like a live stream).
 */
export function sseResponse(chunks: string[], options: { keepOpen?: boolean; signal?: AbortSignal | null } = {}): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      if (!options.keepOpen) {
        controller.close();
        return;
      }
      options.signal?.addEventListener('abort', () => controller.error(new DOMException('aborted', 'AbortError')), {
        once: true
      });
    }
  });
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}
