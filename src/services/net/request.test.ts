import { afterEach, describe, expect, it, vi } from "vitest";
import { classifyError } from "@/utils/networkErrors";
import { NetworkError, request } from "./request";

const silent = () => new Promise<Response>(() => {});

describe("request", () => {
  afterEach(() => vi.useRealTimers());

  it("gives the whole answer, an error status and an empty one included", async () => {
    const ok = await request(async () => new Response("mail", { status: 200, headers: { "Retry-After": "7" } }), "https://x.test/a");
    expect([ok.ok, await ok.text(), ok.headers.get("Retry-After")]).toEqual([true, "mail", "7"]);
    expect((await request(async () => new Response("no", { status: 404 }), "https://x.test/a")).status).toBe(404);
    expect((await request(async () => new Response(null, { status: 204 }), "https://x.test/a")).status).toBe(204);
  });

  it.each([
    ["an answer that never comes", silent],
    ["a body that never ends", async () => new Response(new ReadableStream())],
  ])("ends %s, as a network failure a send is never repeated after", async (_what, fetcher) => {
    vi.useFakeTimers();
    const result = request(fetcher, "https://x.test/a", {}, { silenceMs: 1000 }).catch((err: unknown) => err);
    await vi.advanceTimersByTimeAsync(1000);
    const error = await result;
    expect(error).toBeInstanceOf(NetworkError);
    expect(classifyError(error).type).toBe("network");
  });

  it("waits for a slow answer that is still arriving, however long it takes", async () => {
    vi.useFakeTimers();
    let sent = 0;
    const slow = new ReadableStream({
      async pull(body) {
        await new Promise((next) => setTimeout(next, 900));
        body.enqueue(new TextEncoder().encode("."));
        if (++sent === 5) body.close();
      },
    });
    const result = request(async () => new Response(slow), "https://x.test/a", {}, { silenceMs: 1000 });
    await vi.advanceTimersByTimeAsync(5000);
    expect(await (await result).text()).toBe(".....");
  });

  it("ends at once when the account is disconnected, and asks nothing more", async () => {
    const session = new AbortController();
    const pending = request(silent, "https://x.test/a", {}, { signal: session.signal });
    session.abort();
    await expect(pending).rejects.toBeInstanceOf(NetworkError);
    const fetcher = vi.fn(silent);
    await expect(request(fetcher, "https://x.test/a", {}, { signal: session.signal })).rejects.toBeInstanceOf(NetworkError);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("a fetcher's failure keeps its cause", async () => {
    const cause = new TypeError("Load failed");
    await expect(request(() => Promise.reject(cause), "https://x.test/a")).rejects.toMatchObject({ name: "NetworkError", cause });
  });
});
