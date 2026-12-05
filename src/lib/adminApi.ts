import { getAdminKey } from "./adminKey";
import { isResultStatus, type CompanyWithdrawResult } from "./companyWithdraw";

const API_URL = process.env.NEXT_PUBLIC_API_URL!;

/*
 * Typed client for the backend's /admin/* routes — one function per endpoint,
 * mirroring cowrypay-frontend's src/lib/backendApi.ts, with the shared-secret
 * `x-admin-key` header in place of that file's Supabase bearer token.
 *
 * The response types below are copied field-for-field from the backend's
 * backend/src/domain/admin/repository.ts (AdminOverview / AdminMetrics /
 * AdminSendDiagnostic / AdminMetricsDay). Nothing is renamed on the way in —
 * `tokenSymbol` stays `tokenSymbol`, `sentUsdc` stays `sentUsdc` — so the two
 * files stay diffable when the backend adds a field.
 */

// ---------------------------------------------------------------------------
// Response types — mirrored from backend/src/domain/admin/repository.ts
// ---------------------------------------------------------------------------

export interface AdminOverview {
  users: {
    total: number;
    kycVerified: number;
  };
  wallets: {
    total: number;
    byChain: { chain: string; count: number }[];
    byProvider: { provider: string; count: number }[];
  };
  balances: {
    /** Ledger balances (what users hold), not on-chain treasury balances. */
    byChainAndToken: { chain: string; tokenSymbol: string; totalAvailable: string; totalPending: string }[];
  };
  sends: {
    total: number;
    byState: { state: string; count: number }[];
    byChain: { chain: string; count: number }[];
  };
  deposits: {
    total: number;
    byState: { state: string; count: number }[];
  };
  recipients: {
    total: number;
  };
}

export interface AdminMetrics {
  wallets: {
    totalCreated: number;
  };
  users: {
    total: number;
    activeAllTime: number;
    activeToday: number; // DAU
    activeLast7Days: number; // WAU
    activeLast30Days: number;
  };
  transactions: {
    sends: { total: number; settled: number };
    deposits: { total: number; settled: number };
    byChain: { chain: string; sends: number; deposits: number }[];
  };
  onChainVolume: {
    sentUsdc: string;
    depositedUsdc: string;
    /** Crypto withdrawals — previously invisible to reporting. */
    withdrawnUsdc: string;
    /** Base/Optimism/Solana/Stellar → any other chain, in either direction. */
    crossChainSentUsdc: string;
    byChain: {
      chain: string;
      sentUsdc: string;
      depositedUsdc: string;
      withdrawnUsdc: string;
      crossChainSentUsdc: string;
    }[];
  };
  revenue: {
    totalFeesUsdc: string;
    byChain: { chain: string; feesUsdc: string }[];
  };
}

export interface AdminMetricsDay {
  date: string; // YYYY-MM-DD
  sendsCount: number;
  depositsCount: number;
  sentUsdc: string;
  depositedUsdc: string;
  withdrawnUsdc: string;
  crossChainSentUsdc: string;
  feesUsdc: string;
}

/**
 * Speculative client type for GET /admin/cross-chain-sends. Unlike everything
 * else in this file, this isn't mirrored from a backend source file this
 * dashboard's authors could read — the endpoint (and its manual-refund
 * write, below) is described by the feature ticket only, not a schema. Field
 * names follow the closest real analog, AdminSendDiagnostic's
 * id/chain/amountHuman/state shape, with `chain` split into
 * `sourceChain`/`destinationChain`. Treat every field here as provisional
 * until checked against a real response and correct on mismatch.
 */
export interface AdminCrossChainSend {
  id: string;
  sourceChain: string;
  destinationChain: string;
  amountHuman: string;
  state: string;
  sourceTxHash: string | null;
  destinationTxHash: string | null;
  createdAt: string;
  completedAt: string | null;
}

export interface AdminSendDiagnostic {
  id: string;
  chain: string;
  amountHuman: string;
  feeAmount: string | null;
  treasuryAddress: string | null;
  state: string;
  withdrawTxHash: string | null;
  createdAt: string;
  provider: string;
  completedAt: string | null;
  settlementTrigger: string | null;
  /**
   * Most recent transition whose trigger mentions the fee sweep — the backend
   * logs "fee_swept:<hash>" or "fee_sweep_failed: <error>". `null` means the
   * fee-sweep step was never reached at all, which is a different failure from
   * a sweep that ran and failed. The Sends table flags these distinctly.
   */
  feeSweepTrigger: string | null;
  /*
   * Receipt fields — present on GET /admin/sends/:id's `send` today, and
   * requested for the list too. Optional so the list renders with or without
   * them; the Off-ramps page shows them in the table once the list has them.
   */
  fiatCurrency?: string;
  fiatAmount?: string | null;
  rate?: string | null;
  recipient?: SendRecipient;
  bankSessionId?: string | null;
}

/**
 * One wallet's live on-chain balance. Mirrors the backend's `WalletBalance`
 * in domain/admin/treasury.ts.
 *
 * Every field except `chain` is nullable because the backend isolates per-chain
 * failures rather than failing the whole snapshot: a chain whose RPC is down or
 * whose address isn't configured comes back with `error` set and balances null,
 * while every other chain still reports. The UI has to render that per card.
 */
export interface TreasuryWalletBalance {
  chain: string;
  address: string | null;
  /**
   * Stablecoin balances keyed by symbol ("USDC", "USDT", …), decimal strings.
   * Only the tokens configured for that chain appear. Null when the read failed.
   * The backend renamed this from a single `usdc` field when USDT support
   * landed; getTreasury() maps the old shape onto this one.
   */
  tokens: Record<string, string> | null;
  /** Gas balance. Null for fee-treasury wallets, which don't pay gas. */
  native: { symbol: string; amount: string } | null;
  error: string | null;
}

export interface TreasurySnapshot {
  /** What the platform has earned — the dedicated fee-sweep destinations. */
  feeTreasury: TreasuryWalletBalance[];
  /** What pays out sends and must stay funded with gas. */
  operational: TreasuryWalletBalance[];
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/**
 * A 401 from any /admin/* route — the key is wrong, or was rotated on the
 * backend while this tab was still holding the old one. Its own type so the UI
 * can catch exactly this and bounce to login, instead of string-matching a
 * generic Error message.
 */
export class AdminAuthError extends Error {
  constructor(message = "invalid admin key") {
    super(message);
    this.name = "AdminAuthError";
  }
}

/**
 * The route exists but the backend has no admin key configured at all — it
 * answers 503 "admin endpoint not configured". Distinct from AdminAuthError
 * because no key the user types will fix it; it's a backend deploy problem.
 */
export class AdminNotConfiguredError extends Error {
  constructor(message = "admin endpoint not configured") {
    super(message);
    this.name = "AdminNotConfiguredError";
  }
}

/**
 * The endpoint isn't deployed on this backend yet (404). Only /admin/treasury
 * is expected to hit this — it's the one route this dashboard is built against
 * ahead of the backend shipping it, so the Treasury page can say "not deployed
 * yet" rather than showing a broken-looking error.
 */
export class AdminEndpointMissingError extends Error {
  constructor(message = "endpoint not available on this backend yet") {
    super(message);
    this.name = "AdminEndpointMissingError";
  }
}

/**
 * The endpoint answered 200 but not with the shape this client expects.
 *
 * Worth its own type because the useful response is completely different from
 * a network error: nothing is down, the contract just doesn't match, and the
 * fix is a conversation with whoever owns the endpoint. `received` carries the
 * keys that actually came back so the UI can show them instead of making
 * someone open devtools to find out.
 */
/**
 * The key works, but not on this route.
 *
 * The backend runs two shared secrets: a read-only ADMIN_METRICS_KEY that
 * covers overview/metrics/timeseries/treasury, and the full ADMIN_API_KEY that
 * also covers /admin/sends and the write endpoints. Both failures come back as
 * an identical 401, so this is distinguished by re-probing a route the metrics
 * key is known to cover — see useAdminQuery. Signing the user out for this
 * would be wrong: their key is fine, it just doesn't reach this page.
 */
export class AdminScopeError extends Error {
  constructor(message = "this endpoint needs the full admin key") {
    super(message);
    this.name = "AdminScopeError";
  }
}

export class AdminShapeError extends Error {
  readonly received: string;
  constructor(path: string, received: string) {
    super(`${path} returned an unexpected shape`);
    this.name = "AdminShapeError";
    this.received = received;
  }
}

// ---------------------------------------------------------------------------
// Fetch wrapper
// ---------------------------------------------------------------------------

/**
 * `key` is passed explicitly only by the login screen, which needs to test a
 * candidate key before storing it. Every other call reads the stored one.
 */
async function handleAdminResponse<T>(path: string, res: Response): Promise<T> {
  if (res.status === 401) throw new AdminAuthError();
  if (res.status === 503) throw new AdminNotConfiguredError();
  if (res.status === 404) throw new AdminEndpointMissingError(`${path} is not available on this backend yet`);

  if (!res.ok) {
    const err = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(err.error ?? `${path} failed (${res.status})`);
  }
  return res.json() as Promise<T>;
}

async function adminFetch<T>(path: string, key?: string): Promise<T> {
  const adminKey = key ?? getAdminKey();
  if (!adminKey) throw new AdminAuthError("no admin key");

  const res = await fetch(`${API_URL}${path}`, {
    headers: {
      "Content-Type": "application/json",
      "x-admin-key": adminKey,
    },
    cache: "no-store",
  });

  return handleAdminResponse<T>(path, res);
}

/** POST for the small set of write endpoints (e.g. manual-refund). */
async function adminPost<T>(path: string, body?: unknown): Promise<T> {
  const adminKey = getAdminKey();
  if (!adminKey) throw new AdminAuthError("no admin key");

  const res = await fetch(`${API_URL}${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-admin-key": adminKey,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    cache: "no-store",
  });

  return handleAdminResponse<T>(path, res);
}

// ---------------------------------------------------------------------------
// Endpoints
// ---------------------------------------------------------------------------

/**
 * Doubles as the login check — there is no /admin/auth endpoint to call, so a
 * candidate key is verified by making a real request with it: 200 means the
 * backend accepted it, 401 means it didn't.
 */
export function getOverview(key?: string): Promise<AdminOverview> {
  return adminFetch<AdminOverview>("/admin/overview", key);
}

export function getMetrics(): Promise<AdminMetrics> {
  return adminFetch<AdminMetrics>("/admin/metrics");
}

/** Day-by-day settled activity. `days` is clamped to [1, 365] by the backend. */
export function getMetricsTimeseries(days: number): Promise<{ days: number; timeseries: AdminMetricsDay[] }> {
  return adminFetch<{ days: number; timeseries: AdminMetricsDay[] }>(`/admin/metrics/timeseries?days=${days}`);
}

/** `limit` defaults to 20 backend-side and is capped there at 100. `provider` filters backend-side (e.g. "nomba"). */
export function getSends(params: {
  chain?: string;
  provider?: string;
  limit?: number;
}): Promise<{ sends: AdminSendDiagnostic[] }> {
  const query = new URLSearchParams();
  if (params.chain) query.set("chain", params.chain);
  if (params.provider) query.set("provider", params.provider);
  if (params.limit) query.set("limit", String(params.limit));
  const qs = query.toString();
  return adminFetch<{ sends: AdminSendDiagnostic[] }>(`/admin/sends${qs ? `?${qs}` : ""}`);
}

/** `limit` defaults to 20 backend-side and is capped there at 100, matching getSends. */
export function getCrossChainSends(params: {
  sourceChain?: string;
  destinationChain?: string;
  limit?: number;
}): Promise<{ crossChainSends: AdminCrossChainSend[] }> {
  const query = new URLSearchParams();
  if (params.sourceChain) query.set("sourceChain", params.sourceChain);
  if (params.destinationChain) query.set("destinationChain", params.destinationChain);
  if (params.limit) query.set("limit", String(params.limit));
  const qs = query.toString();
  return adminFetch<{ crossChainSends: AdminCrossChainSend[] }>(`/admin/cross-chain-sends${qs ? `?${qs}` : ""}`);
}

/**
 * Chain-agnostic on the backend per the feature ticket, so this should work
 * the same for a Stellar-sourced STUCK row as for any other chain — nothing
 * chain-specific belongs on this call.
 */
export function manualRefundCrossChainSend(id: string): Promise<unknown> {
  return adminPost(`/admin/cross-chain-sends/${id}/manual-refund`);
}

/** Describes what came back, for an AdminShapeError message. */
function describeShape(value: unknown): string {
  if (value === null) return "null"; // typeof null is "object" — say what it is
  if (Array.isArray(value)) return `an array of ${value.length}`;
  if (value && typeof value === "object") {
    const keys = Object.keys(value as Record<string, unknown>);
    return keys.length ? `an object with keys: ${keys.join(", ")}` : "an empty object";
  }
  return `a ${typeof value}`;
}

/**
 * Live on-chain balances, in two groups the backend keeps deliberately
 * separate: `feeTreasury` is what the platform has earned (the dedicated
 * fee-sweep addresses), `operational` is what pays out sends and has to stay
 * funded with gas.
 *
 * Validated rather than trusted — this endpoint shipped after the dashboard
 * did, and an unchecked property access on a mismatch takes the page down with
 * a TypeError that tells whoever's looking at it nothing. Everything else here
 * has been stable long enough to take at its word.
 */
export async function getTreasury(): Promise<TreasurySnapshot> {
  const raw = await adminFetch<unknown>("/admin/treasury");

  if (!raw || typeof raw !== "object") throw new AdminShapeError("/admin/treasury", describeShape(raw));

  const snapshot = raw as { feeTreasury?: unknown; operational?: unknown };
  if (!Array.isArray(snapshot.feeTreasury) || !Array.isArray(snapshot.operational)) {
    throw new AdminShapeError("/admin/treasury", describeShape(raw));
  }

  return {
    feeTreasury: snapshot.feeTreasury.map(normalizeWallet),
    operational: snapshot.operational.map(normalizeWallet),
  };
}

/**
 * Accepts the current wallet shape (`tokens`) and the older one (`usdc`), and
 * drops any token value that isn't a string, so one odd field renders as
 * missing instead of crashing the page.
 */
function normalizeWallet(raw: unknown): TreasuryWalletBalance {
  const w = (raw ?? {}) as Partial<TreasuryWalletBalance> & { usdc?: unknown };
  let tokens: Record<string, string> | null = null;
  if (w.tokens && typeof w.tokens === "object") {
    tokens = Object.fromEntries(
      Object.entries(w.tokens).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
    );
  } else if (typeof w.usdc === "string") {
    tokens = { USDC: w.usdc };
  }
  return {
    chain: typeof w.chain === "string" ? w.chain : "unknown",
    address: typeof w.address === "string" ? w.address : null,
    tokens,
    native: w.native && typeof w.native.amount === "string" ? w.native : null,
    error: typeof w.error === "string" ? w.error : null,
  };
}

// ---------------------------------------------------------------------------
// Own liquidity (Nomba)
// ---------------------------------------------------------------------------

/** GET /admin/liquidity — live Nomba float + company inventory + open alerts. */
export interface LiquiditySnapshot {
  nombaFloat: { balanceNgn: number | null; error: string | null };
  companyInventory: {
    chain: string;
    tokenSymbol: string;
    availableBalance: string;
    reservedBalance: string;
    bufferInUserPool: string;
    updatedAt: string;
  }[];
  openAlerts: string[];
  thresholds: {
    nombaFloatLowNgn: number;
    nombaFloatHighNgn: number;
    inventoryLowUsd: number;
    inventoryHighUsd: number;
  };
}

export interface LiquidityRevenue extends LiquiditySnapshot {
  /**
   * Platform fees on settled transactions across EVERY provider and flow, all
   * time — the same figure as /admin/metrics. Not shown on the Liquidity page,
   * which only reports what our own (Nomba) liquidity earns, so not validated.
   */
  revenue?: AdminMetrics["revenue"];
  /**
   * Nomba-only revenue for the `days` window — mirrors LiquidityRevenue in the
   * backend's domain/admin/repository.ts. Optional so a backend that hasn't
   * deployed it yet still renders the rest of the page.
   */
  liquidityRevenue?: NombaLiquidityRevenue;
}

export interface NombaLiquidityRevenueDay {
  date: string; // YYYY-MM-DD, UTC
  offrampVolumeUsdc: string;
  offrampFeesUsdc: string;
  onrampVolumeUsdc: string;
  onrampFeesUsdc: string;
  /** Naira margin on stock-filled on-ramps credited that day. Absent until the backend ships it. */
  onrampMarginNgn?: string;
}

export interface NombaLiquidityRevenue {
  /** Fees on sends where provider = 'nomba' and state = 'COMPLETE'. */
  offrampFeesUsdc: string;
  /** Fees on CREDITED on-ramp orders. */
  onrampFeesUsdc: string;
  totalFeesUsdc: string;
  /**
   * Naira we earn on top of Centiiv's price on on-ramps filled from our own
   * stock: sum of onramp_orders.margin_ngn for CREDITED orders. Kept apart from
   * the fees because it's naira, not USDC. Older orders count as 0. Absent
   * until the backend ships it.
   */
  onrampMarginNgn?: string;
  /** One row per UTC day, oldest first, zero-filled. */
  daily: NombaLiquidityRevenueDay[];
}

export type OnrampDepositStatus =
  | "CREDITED"
  | "UNMATCHED"
  | "REFUND_INITIATED"
  | "REFUNDED"
  | "POSSIBLE_DUPLICATE"
  | "COMPANY_FUNDING";

/** One naira inflow into the Nomba sub-account. Mirrors OnrampDeposit in domain/onramp/repository.ts. */
export interface OnrampDeposit {
  id: string;
  nombaTransactionId: string;
  sessionId: string | null;
  userId: string | null;
  orderId: string | null;
  amount: string;
  senderName: string | null;
  senderAccountNumber: string | null;
  senderBankCode: string | null;
  senderBankName: string | null;
  narration: string | null;
  paidAt: string | null;
  status: OnrampDepositStatus;
  reason: string | null;
  refundReference: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * GET /admin/liquidity/revenue — the /admin/liquidity snapshot plus platform
 * fee revenue (the same computeRevenue() /admin/metrics uses: settled sends,
 * crypto withdrawals and cross-chain sends). Mirrors the route in the
 * backend's routes/admin.ts.
 *
 * Validated rather than trusted, like getTreasury: it's new, and a shape
 * mismatch should read as "unexpected shape", not take the page down.
 */
export async function getLiquidityRevenue(days: number): Promise<LiquidityRevenue> {
  const path = "/admin/liquidity/revenue";
  const raw = await adminFetch<unknown>(`${path}?days=${days}`);
  const body = raw as Partial<LiquidityRevenue> | null;
  if (
    !body ||
    typeof body !== "object" ||
    !body.nombaFloat ||
    !Array.isArray(body.companyInventory) ||
    !Array.isArray(body.openAlerts) ||
    !body.thresholds
  ) {
    throw new AdminShapeError(path, describeShape(raw));
  }
  const lr = body.liquidityRevenue as Partial<NombaLiquidityRevenue> | undefined;
  if (
    lr !== undefined &&
    (typeof lr?.totalFeesUsdc !== "string" ||
      !Array.isArray(lr.daily) ||
      (lr.onrampMarginNgn !== undefined && typeof lr.onrampMarginNgn !== "string"))
  ) {
    throw new AdminShapeError(`${path} (liquidityRevenue)`, describeShape(lr));
  }
  return body as LiquidityRevenue;
}

export function getLiquidity(): Promise<LiquiditySnapshot> {
  return adminFetch<LiquiditySnapshot>("/admin/liquidity");
}

/** Oldest first, capped at 200 backend-side. */
export function getOnrampDeposits(status: OnrampDepositStatus): Promise<{ deposits: OnrampDeposit[] }> {
  return adminFetch<{ deposits: OnrampDeposit[] }>(`/admin/onramp/deposits?status=${status}`);
}

/**
 * Marks an UNMATCHED deposit as company capital (a float top-up): it leaves
 * the refund queue and can no longer be claimed by Session ID. One-way.
 * Needs the full admin key.
 */
export function markDepositCompanyFunding(id: string, actor: string, note: string): Promise<{ ok: true }> {
  return adminPost(`/admin/onramp/deposits/${id}/mark-company-funding`, { actor, note });
}

/**
 * What the refund actually did. The endpoint answers 200 whether or not money
 * went out, so callers must read `status`:
 * - REFUNDED: money sent.
 * - REFUND_INITIATED: Nomba is still processing it (`detail` says why).
 * - UNMATCHED: the transfer failed and nothing was sent; the deposit is
 *   still in the refund queue (`detail` says why).
 */
export interface DepositRefundResult {
  status: "REFUNDED" | "REFUND_INITIATED" | "UNMATCHED";
  detail?: string | null;
}

/**
 * Sends an UNMATCHED deposit back to the account it came from, through Nomba.
 * Real money leaves the float. Fixed reference per deposit backend-side, so a
 * retry can't pay twice. Needs the full admin key.
 *
 * `note` is sent even though the backend only records `actor` today; saving
 * the note is being added backend-side.
 */
export async function refundDeposit(id: string, actor: string, note?: string): Promise<DepositRefundResult> {
  const path = `/admin/onramp/deposits/${id}/refund`;
  const raw = await adminPost<unknown>(path, note ? { actor, note } : { actor });
  const body = raw as Partial<DepositRefundResult> | null;
  if (
    !body ||
    typeof body !== "object" ||
    (body.status !== "REFUNDED" && body.status !== "REFUND_INITIATED" && body.status !== "UNMATCHED")
  ) {
    throw new AdminShapeError(path, describeShape(raw));
  }
  return body as DepositRefundResult;
}

/**
 * GET /admin/nomba/transactions?days= — the Nomba liquidity sub-account's own
 * transaction list (money in and out, including transfers made by hand in
 * Nomba's dashboard), each labelled with what it matches on our side.
 *
 * Validated so a different shape reads as "unexpected shape" rather than
 * crashing the page.
 */
export type NombaTxMatch = "nomba_payout" | "onramp_deposit" | "onramp_refund";

export interface NombaTransaction {
  id: string;
  timeCreated: string;
  amountNgn: string;
  direction: "in" | "out";
  status: string;
  type: string;
  merchantTxRef?: string | null;
  /** null = not in our records — e.g. a manual transfer made in Nomba. */
  matchedTo: NombaTxMatch | null;
  matchedId: string | null;
}

export interface NombaTransactions {
  transactions: NombaTransaction[];
  totals: { inNgn: string; outNgn: string };
}

export async function getNombaTransactions(days: number): Promise<NombaTransactions> {
  const path = "/admin/nomba/transactions";
  const raw = await adminFetch<unknown>(`${path}?days=${days}`);
  const body = raw as Partial<NombaTransactions> | null;
  if (
    !body ||
    typeof body !== "object" ||
    !Array.isArray(body.transactions) ||
    !body.totals ||
    typeof body.totals.inNgn !== "string" ||
    typeof body.totals.outNgn !== "string"
  ) {
    throw new AdminShapeError(path, describeShape(raw));
  }
  return body as NombaTransactions;
}

// ---------------------------------------------------------------------------
// One send, in full — GET /admin/sends/:id
// ---------------------------------------------------------------------------

/** Mirrors SendRecipient in the backend's types.ts. */
export interface SendRecipient {
  institution: string;
  /** Human-readable bank name, e.g. "OPay" for code "OPAYNGPC". */
  institutionName?: string;
  accountIdentifier: string;
  accountName: string;
  memo?: string;
}

/** Mirrors Send in the backend's types.ts. */
export interface AdminSend {
  id: string;
  userId: string;
  tokenSymbol: string;
  chain: string;
  amountHuman: string;
  fiatCurrency: string;
  recipient: SendRecipient;
  rate: string | null;
  feeAmount: string | null;
  provider: string;
  providerOrderId: string | null;
  reference: string;
  withdrawTxHash: string | null;
  state: string;
  createdAt: string;
  updatedAt: string;
  // Nomba sends only — null for every other provider.
  fiatAmount: string | null;
  providerTransferId: string | null;
  bankSessionId: string | null;
  bankRrn: string | null;
  providerRecipientName: string | null;
  providerBankName: string | null;
  providerFee: string | null;
}

export interface AdminSendTransition {
  id: string;
  fromState: string | null;
  toState: string;
  trigger: string;
  actor: string;
  createdAt: string;
}

export function getSendDetail(id: string): Promise<{ send: AdminSend; transitions: AdminSendTransition[] }> {
  return adminFetch<{ send: AdminSend; transitions: AdminSendTransition[] }>(`/admin/sends/${encodeURIComponent(id)}`);
}

// ---------------------------------------------------------------------------
// Company inventory withdrawals — /admin/company-liquidity/*
// ---------------------------------------------------------------------------

export type { CompanyWithdrawResult, CompanyWithdrawStatus } from "./companyWithdraw";

/** Mirrors CompanyWithdrawSchema in the backend's routes/admin.ts. */
export interface CompanyWithdrawInput {
  chain: string;
  tokenSymbol: string;
  amount: string;
  toAddress: string;
  /** Stellar only. */
  memo?: string;
  /** Unique, 4–64 characters. Reusing one is refused (409), so a double send is impossible. */
  reference: string;
  actor: string;
  note: string;
  /** Company withdraw PIN. Sent once in the body, never stored or put in a URL. */
  pin: string;
}

/**
 * A refusal before anything was sent: 400 validation, 403 wrong PIN, 409
 * reused reference, 423 locked after too many wrong PINs.
 */
export class CompanyWithdrawRefusedError extends Error {
  constructor(
    message: string,
    readonly httpStatus: number,
  ) {
    super(message);
    this.name = "CompanyWithdrawRefusedError";
  }
}

/**
 * Sends real stablecoin from a company wallet. Unlike adminPost, a 502 here is
 * an answer, not an error: it carries a FAILED result (nothing sent, stock put
 * back). So 200/202/502 with a result body resolve; anything else throws.
 */
export async function withdrawCompanyInventory(input: CompanyWithdrawInput): Promise<CompanyWithdrawResult> {
  const path = "/admin/company-liquidity/withdraw";
  const adminKey = getAdminKey();
  if (!adminKey) throw new AdminAuthError("no admin key");

  let res: Response;
  try {
    res = await fetch(`${API_URL}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-admin-key": adminKey },
      body: JSON.stringify(input),
      cache: "no-store",
    });
  } catch (err) {
    throw new CompanyWithdrawUnclearError(`No answer from the backend (${err instanceof Error ? err.message : String(err)}).`);
  }

  if (res.status === 401) throw new AdminAuthError();
  if (res.status === 404) throw new AdminEndpointMissingError(`${path} is not available on this backend yet`);
  const body = (await res.json().catch(() => null)) as (Partial<CompanyWithdrawResult> & { error?: string }) | null;

  if (isResultStatus(res.status) && body && typeof body.status === "string") {
    return body as CompanyWithdrawResult;
  }
  if (res.status === 502 || res.status === 503) {
    // A gateway error without a result body: the backend may still have sent.
    throw new CompanyWithdrawUnclearError(`The backend answered ${res.status} without a result.`);
  }
  throw new CompanyWithdrawRefusedError(body?.error ?? `${path} failed (${res.status})`, res.status);
}

/**
 * The request may have reached the backend but no result came back (network
 * error or a gateway 502). The withdrawal may or may not have gone out.
 * Retrying with the SAME reference is safe: the backend refuses a reused one.
 */
export class CompanyWithdrawUnclearError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CompanyWithdrawUnclearError";
  }
}

/**
 * One past withdrawal, as GET /admin/company-liquidity/withdrawals is asked to
 * return it (issue #8): the `withdraw:` ledger debits, with their reversals.
 */
export interface CompanyWithdrawalRecord {
  reference: string;
  chain: string;
  tokenSymbol: string;
  amount: string;
  toAddress: string | null;
  memo?: string | null;
  /**
   * CONFIRMED / BROADCAST / UNKNOWN / FAILED from the send, or REVERSED when a
   * company_withdrawal_reversed entry put the stock back. Shown as-is if the
   * backend sends something else.
   */
  status: string;
  txHash: string | null;
  actor?: string | null;
  note?: string | null;
  createdAt: string;
}

/** Newest first. A 404 (not deployed yet) is thrown as AdminEndpointMissingError. */
export async function getCompanyWithdrawals(limit = 50): Promise<{ withdrawals: CompanyWithdrawalRecord[] }> {
  const path = "/admin/company-liquidity/withdrawals";
  const raw = await adminFetch<unknown>(`${path}?limit=${limit}`);
  const body = raw as { withdrawals?: unknown } | null;
  if (!body || typeof body !== "object" || !Array.isArray(body.withdrawals)) {
    throw new AdminShapeError(path, describeShape(raw));
  }
  return body as { withdrawals: CompanyWithdrawalRecord[] };
}
