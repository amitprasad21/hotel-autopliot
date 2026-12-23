const BASE = process.env.HOTEL_URL!;
const KEY = process.env.HOTEL_KEY!;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let queue: Promise<unknown> = Promise.resolve();
let lastStart = 0;

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

/** One request at a time, never more than 4 per second (limit is 5), with retries: the hotel system is old. */
export function call<T = any>(path: string, body?: object): Promise<T> {
  const run = async (): Promise<T> => {
    let last: unknown;
    for (let attempt = 0; attempt < 4; attempt++) {
      await sleep(Math.max(0, lastStart + 250 - Date.now()));
      lastStart = Date.now();
      try {
        const res = await fetch(BASE + path, {
          method: body ? 'POST' : 'GET',
          headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' },
          body: body ? JSON.stringify(body) : undefined,
          signal: AbortSignal.timeout(8000),
        });
        const text = await res.text();
        if (res.ok) return JSON.parse(text) as T;
        last = new ApiError(res.status, `${res.status} ${path} ${text.slice(0, 200)}`);
        if (res.status < 500 && res.status !== 429) break;
      } catch (e) { last = e; }
      await sleep(500 * (attempt + 1));
    }
    throw last;
  };
  const next = queue.then(run, run);
  queue = next.catch(() => {});
  return next;
}
