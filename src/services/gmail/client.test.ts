import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { GmailClient, GmailRateLimitError } from "./client";
import { createMockFetchResponse } from "@/test/mocks";
import { SignedOutError, useSignedOut } from "../oauth/signedOut";

// Mock dependencies so the constructor works
vi.mock("./auth", () => ({
  refreshAccessToken: vi.fn(),
}));

vi.mock("../db/connection", () => ({
  getDb: vi.fn().mockResolvedValue({ execute: vi.fn(), select: vi.fn() }),
}));

vi.mock("@/utils/crypto", () => ({
  encryptValue: vi.fn().mockResolvedValue("encrypted"),
}));

vi.mock("@/utils/timestamp", () => ({
  getCurrentUnixTimestamp: () => 1000,
}));

describe("GmailClient.request", () => {
  let client: GmailClient;

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  beforeEach(() => {
    vi.restoreAllMocks();
    client = new GmailClient("acc-1", "client-id", {
      accessToken: "test-token",
      refreshToken: "refresh-token",
      expiresAt: 9999999999, // far future so no refresh needed
    });
  });

  it("should handle 204 No Content responses without JSON parse error", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(
      createMockFetchResponse({ status: 204 }),
    ));

    const result = await client.request("/drafts/draft-1", { method: "DELETE" });
    expect(result).toBeUndefined();
  });

  it("should parse JSON for normal 200 responses", async () => {
    const mockData = { id: "draft-1", message: { id: "msg-1" } };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(
      createMockFetchResponse({ status: 200, data: mockData }),
    ));

    const result = await client.request("/drafts");
    expect(result).toEqual(mockData);
  });

  it("should throw on non-ok responses", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(
      createMockFetchResponse({ status: 404, text: "Not Found" }),
    ));

    await expect(client.request("/drafts/bad-id")).rejects.toThrow("Gmail API error: 404 Not Found");
  });

  it("should retry on 429 and succeed", async () => {
    const mockFetch = vi.fn()
      .mockResolvedValueOnce(
        createMockFetchResponse({ status: 429, text: "Rate Limit Exceeded", headers: { "Retry-After": "0" } }),
      )
      .mockResolvedValueOnce(
        createMockFetchResponse({ status: 200, data: { id: "success" } }),
      );
    vi.stubGlobal("fetch", mockFetch);

    const result = await client.request("/threads/t1");
    expect(result).toEqual({ id: "success" });
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it("should respect Retry-After header on 429", async () => {
    const mockFetch = vi.fn()
      .mockResolvedValueOnce(
        createMockFetchResponse({ status: 429, text: "Rate Limit Exceeded", headers: { "Retry-After": "1" } }),
      )
      .mockResolvedValueOnce(
        createMockFetchResponse({ status: 200, data: { id: "ok" } }),
      );
    vi.stubGlobal("fetch", mockFetch);

    const start = Date.now();
    await client.request("/threads/t1");
    const elapsed = Date.now() - start;

    expect(elapsed).toBeGreaterThanOrEqual(900); // ~1s with some tolerance
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it("should throw after max 429 retries exceeded", async () => {
    const mockFetch = vi.fn(async () =>
      createMockFetchResponse({ status: 429, text: "Rate Limit Exceeded", headers: { "Retry-After": "0" } }),
    );
    vi.stubGlobal("fetch", mockFetch);

    await expect(client.request("/threads/t1")).rejects.toThrow(GmailRateLimitError);
    await expect(client.request("/threads/t1")).rejects.toThrow("Gmail API error: 429 Rate Limit Exceeded");
    expect(mockFetch).toHaveBeenCalledTimes(14); // 7 attempts each
  });

  it("should use exponential backoff when no Retry-After header", async () => {
    const mockFetch = vi.fn()
      .mockResolvedValueOnce(
        createMockFetchResponse({ status: 429, text: "Rate Limit Exceeded" }),
      )
      .mockResolvedValueOnce(
        createMockFetchResponse({ status: 200, data: { id: "ok" } }),
      );
    vi.stubGlobal("fetch", mockFetch);

    const start = Date.now();
    await client.request("/threads/t1");
    const elapsed = Date.now() - start;

    // First backoff = 1000ms (INITIAL_BACKOFF_MS * 2^0)
    expect(elapsed).toBeGreaterThanOrEqual(900);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it("should handle 429 after 401 token refresh", async () => {
    const { refreshAccessToken } = await import("./auth");
    vi.mocked(refreshAccessToken).mockResolvedValue({
      access_token: "new-token",
      expires_in: 3600,
      token_type: "Bearer",
      scope: "https://mail.google.com/",
    });

    const mockFetch = vi.fn()
      // Initial request returns 401
      .mockResolvedValueOnce(
        createMockFetchResponse({ status: 401, text: "Unauthorized" }),
      )
      // Post-refresh retry returns 429, then succeeds
      .mockResolvedValueOnce(
        createMockFetchResponse({ status: 429, text: "Rate Limit Exceeded", headers: { "Retry-After": "0" } }),
      )
      .mockResolvedValueOnce(
        createMockFetchResponse({ status: 200, data: { id: "after-429" } }),
      );
    vi.stubGlobal("fetch", mockFetch);

    const result = await client.request("/threads/t1");
    expect(result).toEqual({ id: "after-429" });
    expect(mockFetch).toHaveBeenCalledTimes(3);
  });

  it("marks the account signed out when Google refuses the refresh, and signed in once one works", async () => {
    const { refreshAccessToken } = await import("./auth");
    vi.mocked(refreshAccessToken).mockRejectedValueOnce(new SignedOutError("Google"));
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(createMockFetchResponse({ status: 401, text: "Unauthorized" })));

    await expect(client.request("/threads/t1")).rejects.toThrow(SignedOutError);
    expect(useSignedOut.getState().ids.has("acc-1")).toBe(true);

    vi.mocked(refreshAccessToken).mockResolvedValueOnce({ access_token: "new-token", expires_in: 3600, token_type: "Bearer", scope: "" });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(createMockFetchResponse({ status: 401, text: "Unauthorized" })).mockResolvedValueOnce(createMockFetchResponse({ status: 200, data: {} })));
    await client.request("/threads/t1");
    expect(useSignedOut.getState().ids.has("acc-1")).toBe(false);
  });
});

it("a client closed while its sign-in refreshed keeps the new sign-in's tokens and asks nothing more", async () => {
  const { refreshAccessToken } = await import("./auth");
  const { getDb } = await import("../db/connection");
  const execute = vi.fn();
  vi.mocked(getDb).mockResolvedValue({ execute } as never);
  let answer!: (tokens: unknown) => void;
  vi.mocked(refreshAccessToken).mockImplementationOnce(() => new Promise((resolve) => (answer = resolve as never)));
  const mockFetch = vi.fn();
  vi.stubGlobal("fetch", mockFetch);
  const client = new GmailClient("acc-2", "client-id", { accessToken: "old", refreshToken: "r", expiresAt: 0 });

  const pending = client.request("/profile");
  client.close();
  answer({ access_token: "late", expires_in: 3600 });

  await expect(pending).rejects.toThrow("disconnected");
  expect(execute).not.toHaveBeenCalled();
  expect(mockFetch).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
});

const rateLimit403 = JSON.stringify({
  error: {
    code: 403,
    message: "Quota exceeded for quota metric 'Queries' and limit 'Queries per minute per user'",
    errors: [{ message: "Quota exceeded", domain: "usageLimits", reason: "rateLimitExceeded" }],
    status: "PERMISSION_DENIED",
    details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "RATE_LIMIT_EXCEEDED" }],
  },
});
const forbidden403 = JSON.stringify({
  error: { code: 403, message: "Gmail API has not been used", errors: [{ reason: "accessNotConfigured" }], status: "PERMISSION_DENIED" },
});

describe("GmailClient.request on Gmail's quota", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  const make = (id: string) =>
    new GmailClient(id, "client-id", { accessToken: "t", refreshToken: "r", expiresAt: 9999999999 });

  it("retries a 403 rateLimitExceeded with growing waits, then succeeds", async () => {
    vi.useFakeTimers();
    const mockFetch = vi.fn()
      .mockResolvedValueOnce(createMockFetchResponse({ status: 403, text: rateLimit403 }))
      .mockResolvedValueOnce(createMockFetchResponse({ status: 403, text: rateLimit403 }))
      .mockResolvedValueOnce(createMockFetchResponse({ status: 200, data: { id: "ok" } }));
    vi.stubGlobal("fetch", mockFetch);

    const result = make("q-1").request("/threads/t1");
    await vi.advanceTimersByTimeAsync(999);
    expect(mockFetch).toHaveBeenCalledTimes(1); // the first wait is at least 1 s
    await vi.advanceTimersByTimeAsync(1251 + 2500);
    await expect(result).resolves.toEqual({ id: "ok" });
    expect(mockFetch).toHaveBeenCalledTimes(3);
  });

  it("fails a 403 that is not the quota at once, with Gmail's message", async () => {
    const mockFetch = vi.fn().mockResolvedValue(createMockFetchResponse({ status: 403, text: forbidden403 }));
    vi.stubGlobal("fetch", mockFetch);

    const error = await make("q-2").request("/threads/t1").catch((e: unknown) => e);
    expect(error).not.toBeInstanceOf(GmailRateLimitError);
    expect((error as Error).message).toContain("Gmail API error: 403");
    expect((error as Error).message).toContain("accessNotConfigured");
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("throws GmailRateLimitError after the last attempt", async () => {
    vi.useFakeTimers();
    const mockFetch = vi.fn(async () => createMockFetchResponse({ status: 403, text: rateLimit403 }));
    vi.stubGlobal("fetch", mockFetch);

    const result = make("q-3").request("/threads/t1").catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(await result).toBeInstanceOf(GmailRateLimitError);
    expect(mockFetch).toHaveBeenCalledTimes(7);
  });
});

