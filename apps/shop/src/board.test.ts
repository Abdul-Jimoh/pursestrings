import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Agent, Bounty, Pursestrings, Report, SpendRequest } from "@pursestrings/sdk";
import { describe, expect, it } from "vitest";
import { ReportReviews, Reviews, reviewSubmitted, rules } from "./board.ts";
import { type Facts, linkedTxInvolves } from "./check.ts";
import { scamListFrom } from "./deliver.ts";
import type { Chat } from "./seller.ts";

const KNOWN = ["circle.testnet"];

const facts = (over: Partial<Facts> = {}): Facts => ({
  target: "x.testnet",
  chain: "near",
  network: "NEAR testnet",
  exists: true,
  isContract: false,
  txCount: 1,
  firstSeen: null,
  fullAccessKeys: 1,
  lookalikeOf: null,
  scam: null,
  flaggedByExplorer: false,
  ...over,
});

const bounty = (id: number, work: string | null, status: Bounty["status"] = "Submitted") =>
  [
    id,
    {
      title: "add a scam address",
      asset: "Near",
      reward: "50",
      poster: "council.testnet",
      posted_at: 0,
      status,
      claimant: "alice.testnet",
      work,
      req_id: null,
    },
  ] as [number, Bounty];

const answer = (text: string): Chat => ({
  async chat() {
    return {
      text,
      toolCalls: [],
      usage: { input: 0, output: 0 },
      message: { role: "assistant", content: text },
    };
  },
});

describe("bounty review rules", () => {
  it("accepts a lookalike or a linked report and says why", () => {
    expect(
      rules(
        "scam:circ1e.testnet posing as Circle in DMs",
        facts({ lookalikeOf: "circle.testnet" }),
        [],
        KNOWN,
      ),
    ).toEqual({ accepted: true, reasons: ["It imitates circle.testnet."] });
    const drain = "scam:drain.testnet took a deposit https://testnet.nearblocks.io/txns/abc";
    expect(rules(drain, facts(), [], KNOWN, true)).toEqual({
      accepted: true,
      reasons: ["The linked transaction involves the address."],
    });
    expect(rules(drain, facts(), [], KNOWN).accepted, "a link alone proves nothing").toBe(false);
  });

  it("refuses a report of a different kind of address than the bounty pays for", () => {
    const lookalike = facts({ lookalikeOf: "circle.testnet" });
    const evmBounty =
      "Report a Base Sepolia address used for address poisoning: scam:<0x address> <tx link>";
    const nearBounty =
      "Report an account imitating a testnet name people pay: scam:<account> <evidence>";
    const near = "scam:circ1e.testnet posing as Circle in DMs";
    expect(rules(near, lookalike, [], KNOWN, false, evmBounty).reasons[0]).toMatch(/0x address/);
    expect(rules(near, lookalike, [], KNOWN, false, nearBounty).accepted).toBe(true);
    const evm = `scam:0x${"ab".repeat(20)} poisoned my history`;
    expect(
      rules(evm, facts({ flaggedByExplorer: true }), [], KNOWN, false, nearBounty).reasons[0],
    ).toMatch(/NEAR account/);
  });

  it("checks that a linked transaction involves the reported address", async () => {
    const HASH = "9xQd5Ux1bUxZtLjZGSWvuZJSxMJgv1vKbTVPXgJ5Rrqe";
    const EVM = `0x${"ab".repeat(32)}`;
    const calls: string[] = [];
    const sources = (body: (url: string, req: Record<string, unknown>) => unknown) => ({
      nearRpc: "https://rpc",
      nearTx: "https://tx",
      blockscout: "https://bs",
      known: [],
      fetch: (async (url: string, init?: { body?: string }) => {
        calls.push(url);
        const out = body(url, init?.body ? JSON.parse(init.body) : {});
        return out === undefined
          ? new Response("{}", { status: 404 })
          : new Response(JSON.stringify(out));
      }) as typeof fetch,
    });
    const indexed = sources((url) =>
      url === "https://tx/v0/transactions"
        ? { transactions: [{ transaction: { receiver_id: "drain.testnet" } }] }
        : undefined,
    );
    const link = `https://testnet.nearblocks.io/txns/${HASH}`;
    expect(await linkedTxInvolves(`see ${link}`, "drain.testnet", "me.testnet", indexed)).toBe(
      true,
    );
    expect(await linkedTxInvolves(`see ${link}`, "other.testnet", "me.testnet", indexed)).toBe(
      false,
    );
    expect(
      await linkedTxInvolves(`see ${link}`, "rain.testnet", "me.testnet", indexed),
      "a name inside another name",
    ).toBe(false);
    const inLogs = sources((url) =>
      url === "https://tx/v0/transactions"
        ? {
            transactions: [
              {
                transaction: { signer_id: "me.testnet", receiver_id: "me.testnet" },
                logs: ["drain.testnet"],
              },
            ],
          }
        : undefined,
    );
    expect(
      await linkedTxInvolves(`see ${link}`, "drain.testnet", "me.testnet", inLogs),
      "only named in a log or memo",
    ).toBe(false);
    calls.length = 0;
    expect(
      await linkedTxInvolves(
        "see https://testnet.nearblocks.io/address/drain.testnet",
        "drain.testnet",
        "me.testnet",
        indexed,
      ),
      "an address page",
    ).toBe(false);
    expect(calls, "nothing to look up").toEqual([]);
    const byRpc = sources((url, req) =>
      url === "https://rpc" &&
      (req.params as { sender_account_id: string }).sender_account_id === "me.testnet"
        ? { result: { transaction: { signer_id: "me.testnet", receiver_id: "drain.testnet" } } }
        : undefined,
    );
    expect(
      await linkedTxInvolves(link, "drain.testnet", "me.testnet", byRpc),
      "the reporter's own transaction, found by RPC",
    ).toBe(true);
    const poisoner = `0x${"Cd".repeat(20)}`;
    const evm = sources((url) =>
      url === `https://bs/api/v2/transactions/${EVM}` ? { to: { hash: poisoner } } : undefined,
    );
    expect(
      await linkedTxInvolves(
        `https://sepolia.basescan.org/tx/${EVM}`,
        poisoner.toLowerCase(),
        "me.testnet",
        evm,
      ),
    ).toBe(true);
  });

  it("refuses bad format, protected names, duplicates, thin evidence and unbacked claims", () => {
    const no = (
      work: string,
      listed = [] as { address: string; evidence: string; bounty: number }[],
    ) => rules(work, facts(), listed, KNOWN);
    expect(no("circ1e.testnet is a scam").accepted).toBe(false);
    expect(no("scam:circle.testnet it's fake, trust me").reasons[0]).toMatch(/protects/);
    expect(
      no("scam:circ1e.testnet https://example.com/proof", [
        { address: "circ1e.testnet", evidence: "x", bounty: 1 },
      ]).reasons[0],
    ).toMatch(/already/);
    expect(no("scam:circ1e.testnet bad").reasons[0]).toMatch(/too short/);
    expect(no("scam:someone.testnet I just don't like them").reasons[0]).toMatch(/Nothing backs/);
    expect(no("scam:someone.testnet see https://example.com/proof").reasons[0]).toMatch(
      /Nothing backs/,
    );
  });
});

describe("bounty agent", () => {
  const sources = {
    nearRpc: "https://rpc",
    nearTx: "https://tx",
    blockscout: "https://bs",
    known: KNOWN,
    fetch: (async () => new Response("{}", { status: 404 })) as typeof fetch,
  };

  function setup(list: [number, Bounty][]) {
    const requests: SpendRequest[] = [];
    const board = { recentBounties: async () => list } as unknown as Pursestrings;
    const agent = {
      async requestSpend(r: SpendRequest) {
        requests.push(r);
        return {
          ok: true,
          value: { NeedsCouncil: { req_id: 4, expires_at: 9 } },
          logs: [],
          txHash: "RTX",
        };
      },
    } as unknown as Agent;
    const reviews = new Reviews(join(mkdtempSync(join(tmpdir(), "board-")), "reviews.jsonl"));
    return { board, agent, reviews, requests };
  }

  it("asks the contract to pay the claimant the reward, once per submission", async () => {
    const s = setup([
      bounty(2, "scam:clrcle.testnet posing as Circle in DMs"),
      bounty(1, "scam:circ1e.testnet https://example.com", "Paid"),
      bounty(0, null, "Open"),
    ]);
    const d = { ...s, model: answer('{"veto": false, "note": "A clear lookalike."}'), sources };
    const [review] = await reviewSubmitted(d);
    expect(s.requests).toEqual([
      expect.objectContaining({
        asset: "Near",
        amount: "50",
        dest: { Near: { account: "alice.testnet" } },
        bounty: 2,
      }),
    ]);
    expect(review).toMatchObject({
      accepted: true,
      reqId: 4,
      note: "A clear lookalike.",
      tx: "RTX",
    });
    expect(await reviewSubmitted(d)).toEqual([]);
    expect(s.requests).toHaveLength(1);
  });

  it("lets the model veto a submission but never approve one the rules refuse", async () => {
    const vetoed = setup([bounty(3, "scam:clrcle.testnet buy my course at a discount")]);
    const [v] = await reviewSubmitted({
      ...vetoed,
      model: answer('{"veto": true, "note": "Spam."}'),
      sources,
    });
    expect(v).toMatchObject({ accepted: false, note: "Spam." });
    expect(vetoed.requests).toEqual([]);

    const refused = setup([bounty(4, "scam:someone.testnet I just don't like them")]);
    let asked = false;
    const eager: Chat = {
      async chat() {
        asked = true;
        throw new Error("unreachable");
      },
    };
    const [r] = await reviewSubmitted({ ...refused, model: eager, sources });
    expect(r?.accepted).toBe(false);
    expect(asked).toBe(false);
    expect(refused.requests).toEqual([]);
  });

  const report = (id: number, work: string, status: Report["status"] = "Pending") =>
    [id, { reporter: "bob.testnet", work, at: 0, status, reviewed_by: null, bond: "0" }] as [
      number,
      Report,
    ];

  it("reviews a report filed without a bounty once, as advice, and never asks for money", async () => {
    const s = setup([bounty(1, "scam:circ1e.testnet https://example.com", "Paid")]);
    const reports = [
      report(2, "scam:clrcle.testnet posing as Circle in DMs"),
      report(1, "scam:circ1e.testnet same one again, already listed"),
      report(0, "scam:usdc-circle.testnet https://example.com", "Listed"),
    ];
    const board = { ...s.board, recentReports: async () => reports } as unknown as Pursestrings;
    const reportReviews = new ReportReviews(
      join(mkdtempSync(join(tmpdir(), "reports-")), "reports.jsonl"),
    );
    const d = {
      ...s,
      board,
      reportReviews,
      model: answer('{"veto": false, "note": "A clear lookalike."}'),
      sources,
    };
    await reviewSubmitted(d);
    expect(s.requests).toEqual([]);
    expect(reportReviews.get(2)).toMatchObject({ accepted: true, reporter: "bob.testnet" });
    expect(reportReviews.get(1)).toMatchObject({
      accepted: false,
      reasons: ["It's already on the scam list."],
    });
    expect(reportReviews.get(0)).toBeUndefined();
    await reviewSubmitted(d);
    expect(reportReviews.all()).toHaveLength(2);
  });

  it("puts listed reports on the scam list beside paid bounties", () => {
    const list = scamListFrom(
      [bounty(1, "scam:circ1e.testnet paid bounty evidence", "Paid")],
      [
        report(3, "scam:clrcle.testnet listed by the council", "Listed"),
        report(2, "scam:other.testnet still pending"),
        report(1, "scam:gone.testnet taken back", "Retracted"),
      ],
    );
    expect(list).toEqual([
      { address: "circ1e.testnet", evidence: "paid bounty evidence", bounty: 1 },
      { address: "clrcle.testnet", evidence: "listed by the council", report: 3 },
    ]);
  });
});
