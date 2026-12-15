import { describe, expect, it } from "vitest";
import { withRpcFallback } from "./fallback.ts";

const P = "https://primary";
const B1 = "https://backup-1";
const B2 = "https://backup-2";

function fake(answers: Record<string, (number | "down")[]>) {
  const calls: string[] = [];
  const f = (async (input: Parameters<typeof fetch>[0]) => {
    const url = String(input);
    calls.push(url);
    const next = answers[url]?.shift() ?? 200;
    if (next === "down") throw new TypeError("fetch failed");
    return new Response(JSON.stringify({ from: url }), { status: next });
  }) as typeof fetch;
  return { f, calls };
}

const post = { method: "POST", body: "{}" };

describe("withRpcFallback", () => {
  it("uses the primary while it answers", async () => {
    const { f, calls } = fake({});
    const wrapped = withRpcFallback(f, { [P]: [B1, B2] });
    expect((await wrapped(P, post)).status).toBe(200);
    expect(calls).toEqual([P]);
  });

  it("moves on when the primary rate limits, errors or is unreachable", async () => {
    for (const bad of [429, 502, 503, 408, "down"] as const) {
      const { f, calls } = fake({ [P]: [bad] });
      const res = await withRpcFallback(f, { [P]: [B1] })(P, post);
      expect(await res.json()).toEqual({ from: B1 });
      expect(calls).toEqual([P, B1]);
    }
  });

  it("never retries a contract error, which NEAR returns as a 200", async () => {
    const { f, calls } = fake({});
    const base = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      await f(input, init);
      return new Response('{"result":{"error":"MethodNotFound"}}', { status: 200 });
    }) as typeof fetch;
    await withRpcFallback(base, { [P]: [B1] })(P, post);
    expect(calls).toEqual([P]);
  });

  it("rests a failed primary, then tries it again", async () => {
    let t = 0;
    const { f, calls } = fake({ [P]: [429] });
    const wrapped = withRpcFallback(f, { [P]: [B1] }, 60_000, () => t);
    await wrapped(P, post);
    await wrapped(P, post);
    t = 60_000;
    await wrapped(P, post);
    expect(calls).toEqual([P, B1, B1, P]);
  });

  it("returns the last answer when every endpoint is busy, and throws when none can be reached", async () => {
    const busy = fake({ [P]: [429], [B1]: [503] });
    expect((await withRpcFallback(busy.f, { [P]: [B1] })(P, post)).status).toBe(503);
    const down = fake({ [P]: ["down"], [B1]: ["down"] });
    await expect(withRpcFallback(down.f, { [P]: [B1] })(P, post)).rejects.toThrow("fetch failed");
  });

  it("leaves other URLs and non-string bodies alone", async () => {
    const { f, calls } = fake({ [P]: [429], "https://model": [429] });
    const wrapped = withRpcFallback(f, { [P]: [B1] });
    expect((await wrapped("https://model", post)).status).toBe(429);
    expect((await wrapped(P, { method: "POST", body: new Uint8Array([1]) })).status).toBe(429);
    expect(calls).toEqual(["https://model", P]);
  });
});
