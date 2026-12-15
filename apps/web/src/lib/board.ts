import type { Asset, Policy } from "./policy";
import { BOARD_ACCOUNT, fetchPolicy, NEAR_RPC, view } from "./policy";
import type { Request } from "./purse";
import { call } from "./range";

/** Mirrors `contracts/pursestrings/src/bounty.rs`. */
export type BountyStatus =
  | "Open"
  | "Claimed"
  | "Submitted"
  | "Paying"
  | "Paid"
  | "Closed"
  | "Retracted";

export interface Bounty {
  title: string;
  asset: Asset;
  reward: string;
  poster: string;
  posted_at: number;
  status: BountyStatus;
  claimant: string | null;
  work: string | null;
  req_id: number | null;
}

/** The bounty agent's review of one submission (`apps/shop/src/board.ts`). */
export interface Review {
  bountyId: number;
  work: string;
  accepted: boolean;
  reasons: string[];
  note: string | null;
  reqId?: number;
  tx?: string;
}

/** Mirrors `contracts/pursestrings/src/reports.rs`. */
export type ReportStatus = "Pending" | "Listed" | "Rejected" | "Withdrawn" | "Retracted";

export interface Report {
  reporter: string;
  work: string;
  at: number;
  status: ReportStatus;
  reviewed_by: string | null;
  bond: string;
}

/** A reporter's track record, for the council to weigh a report. */
export interface Reporter {
  points: number;
  listed: number;
  decided: number;
}

/** The agent's advice on a report; the agent key can't list or reject one. */
export interface ReportReview {
  reportId: number;
  work: string;
  accepted: boolean;
  reasons: string[];
  note: string | null;
}

/** 0.06 NEAR: the 0.05 NEAR bond plus more than a report's storage; the rest comes back. */
export const REPORT_DEPOSIT = "60000000000000000000000";

export interface Contributor {
  account: string;
  points: number;
  bounties: number[];
}

export interface Board {
  owner: string;
  policy: Policy;
  balance: string;
  bounties: { id: number; bounty: Bounty; request: Request | null }[];
  /** Null while the board runs code from before reports. */
  reports: { id: number; report: Report }[] | null;
  reporters: Map<string, Reporter>;
  contributors: Contributor[];
}

async function balanceOf(account: string): Promise<string> {
  const res = await fetch(NEAR_RPC, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 0,
      method: "query",
      params: { request_type: "view_account", finality: "final", account_id: account },
    }),
  });
  return ((await res.json()) as { result?: { amount: string } }).result?.amount ?? "0";
}

/** Everything on the board comes from the chain; only the agent's reviews come from our server. */
export async function loadBoard(account = BOARD_ACCOUNT): Promise<Board> {
  const [owner, policy, balance, list, requests, reports] = await Promise.all([
    view<string>(account, "owner"),
    fetchPolicy(account),
    balanceOf(account),
    view<[number, Bounty][]>(account, "recent_bounties", { limit: 100 }),
    view<[number, Request][]>(account, "recent_requests", { limit: 100 }),
    view<[number, Report][]>(account, "recent_reports", { limit: 100 }).catch(() => null),
  ]);
  const byReq = new Map(requests);
  const claimants = [
    ...new Set(list.flatMap(([, b]) => (b.status === "Paid" && b.claimant ? [b.claimant] : []))),
  ];
  const records = await Promise.all(
    claimants.map(async (a) => ({
      account: a,
      ...(await view<{ points: number; bounties: number[] }>(account, "record", { account: a })),
    })),
  );
  const reporters = new Map<string, Reporter>();
  for (const [, r] of reports ?? []) {
    const rec = reporters.get(r.reporter) ?? { points: 0, listed: 0, decided: 0 };
    if (r.status === "Listed" || r.status === "Retracted") rec.listed += 1;
    if (r.status !== "Pending" && r.status !== "Withdrawn") rec.decided += 1;
    reporters.set(r.reporter, rec);
  }
  const waiting = [
    ...new Set((reports ?? []).flatMap(([, r]) => (r.status === "Pending" ? [r.reporter] : []))),
  ];
  await Promise.all(
    waiting.map(async (a) => {
      const rec = reporters.get(a);
      if (rec)
        rec.points = (await view<{ points: number }>(account, "record", { account: a })).points;
    }),
  );
  return {
    owner,
    policy,
    balance,
    reporters,
    bounties: list.map(([id, bounty]) => ({
      id,
      bounty,
      request: bounty.req_id === null ? null : (byReq.get(bounty.req_id) ?? null),
    })),
    reports: reports?.map(([id, report]) => ({ id, report })) ?? null,
    contributors: records.sort((a, b) => b.points - a.points),
  };
}

export const reviews = () =>
  call<{ reviews: Review[]; reportReviews?: ReportReview[] }>("/api/board/reviews").then((r) => ({
    reviews: r.reviews,
    reportReviews: r.reportReviews ?? [],
  }));

export function parseWork(work: string): { address: string; evidence: string } | null {
  const m = /^scam:(\S+)\s+([\s\S]+)$/.exec(work.trim());
  return m ? { address: m[1] as string, evidence: (m[2] as string).trim() } : null;
}

/** Forgives a capital S or a space after "scam:"; the contract and the agent read it strictly. */
export const tidyWork = (work: string) => work.trim().replace(/^scam:\s*/i, "scam:");

/** What a form still needs before its report can be sent, or null when it's ready. */
export function workProblem(work: string): string | null {
  const w = tidyWork(work);
  if (!w.startsWith("scam:")) return "Start with scam: and then the address.";
  const rest = w.slice("scam:".length);
  if (!rest) return "Add the address right after scam:";
  if (!/\s/.test(rest)) {
    return "Add a space after the address, then your evidence: what it imitates, or a link to a transaction it made.";
  }
  if (new TextEncoder().encode(w).length > 256) return "Keep it to 256 bytes.";
  return parseWork(w) ? null : "Write it as scam:<address> <evidence>.";
}

export const statusText: Record<BountyStatus, string> = {
  Open: "Open",
  Claimed: "Claimed",
  Submitted: "Under review",
  Paying: "Payout pending",
  Paid: "Paid",
  Closed: "Closed",
  Retracted: "Retracted by the DAO",
};

export const reportStatusText: Record<ReportStatus, string> = {
  Pending: "Waiting for the council",
  Listed: "On the list",
  Rejected: "Not listed",
  Withdrawn: "Withdrawn",
  Retracted: "Retracted by the DAO",
};

/** Paid bounties and listed reports, as the shop's checks read them. */
export function scamList(board: Board): { address: string; evidence: string; source: string }[] {
  return [
    ...board.bounties.flatMap(({ id, bounty }) => {
      const w = bounty.status === "Paid" ? parseWork(bounty.work ?? "") : null;
      return w ? [{ ...w, source: `Bounty #${id}` }] : [];
    }),
    ...(board.reports ?? []).flatMap(({ id, report }) => {
      const w = report.status === "Listed" ? parseWork(report.work) : null;
      return w ? [{ ...w, source: `Report #${id}` }] : [];
    }),
  ];
}
