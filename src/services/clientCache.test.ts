import { expect, it, vi } from "vitest";
import { clientCache } from "./clientCache";

it("shares one client per account, builds again after a failure, and closes the one removed", async () => {
  const build = vi.fn(async (id: string) => ({ id, close: vi.fn() }));
  build.mockRejectedValueOnce(new Error("no tokens"));
  const clients = clientCache(build);

  await expect(clients.get("a")).rejects.toThrow("no tokens");
  const [first, same] = await Promise.all([clients.get("a"), clients.get("a")]);
  expect(same).toBe(first);

  clients.remove("a");
  await vi.waitFor(() => expect(first.close).toHaveBeenCalled());
  expect(await clients.get("a")).not.toBe(first);
});
