/** Nothing is wrong with the account or with the work: done again later, the same work can succeed. */
export class TryAgainError extends Error {
  constructor(
    message: string,
    readonly cause?: unknown,
  ) {
    super(message);
    this.name = new.target.name;
  }
}

/** The request got no whole answer: no network, a server that went silent, or an account disconnected meanwhile. */
export class NetworkError extends TryAgainError {}

const SILENCE_MS = 60_000;
/** For a send: nothing tells how far an upload got, so the server is silent for as long as it takes. */
export const UPLOAD_SILENCE_MS = 5 * 60_000;

/** Statuses the Response constructor refuses a body for. */
const NO_BODY = new Set([204, 205, 304]);

/**
 * Every HTTP request of the app goes through here, with the webview's `fetch` or the HTTP plugin's. It always ends:
 * with the whole answer, its body already read, or with a `NetworkError` once the server has been silent for
 * `silenceMs` or `signal` aborts. A connection that died while the Mac slept never answers and never fails by itself,
 * and whatever waits on it would wait forever; a slow answer still arriving is not silence. An HTTP error status is an
 * answer, for the caller to read.
 */
export async function request(
  fetcher: typeof fetch,
  url: string,
  init: Omit<RequestInit, "signal"> = {},
  { silenceMs = SILENCE_MS, signal }: { silenceMs?: number; signal?: AbortSignal } = {},
): Promise<Response> {
  const { host } = new URL(url);
  const disconnected = `Request to ${host} aborted: the account was disconnected`;
  if (signal?.aborted) throw new NetworkError(disconnected);

  const stop = new AbortController();
  let end!: (message: string) => void;
  // Raced, not only aborted: that the wait ends does not depend on how a fetcher treats its signal.
  const ended = new Promise<never>((_, reject) => {
    end = (message) => {
      reject(new NetworkError(message));
      stop.abort();
    };
  });
  const onAbort = () => end(disconnected);
  signal?.addEventListener("abort", onAbort);
  let silence: ReturnType<typeof setTimeout>;
  const heard = () => {
    clearTimeout(silence);
    silence = setTimeout(() => end(`Timed out: ${host} was silent for ${silenceMs / 1000} seconds`), silenceMs);
  };
  const answer = async () => {
    const response = await fetcher(url, { ...init, signal: stop.signal });
    const { status, statusText, headers } = response;
    const arriving = response.body?.pipeThrough(
      new TransformStream<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>>({
        start: heard,
        transform(part, whole) {
          heard();
          whole.enqueue(part);
        },
      }),
    );
    const body = await new Response(arriving).arrayBuffer();
    return new Response(NO_BODY.has(status) ? null : body, { status, statusText, headers });
  };
  heard();
  try {
    return await Promise.race([ended, answer()]);
  } catch (err) {
    throw err instanceof NetworkError ? err : new NetworkError(`Network request to ${host} failed`, err);
  } finally {
    clearTimeout(silence!);
    signal?.removeEventListener("abort", onAbort);
  }
}
