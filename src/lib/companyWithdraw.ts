/*
 * Pure rules for the company inventory withdraw form (POST
 * /admin/company-liquidity/withdraw). Kept free of React and of other modules
 * so `npm test` can run it directly with Node.
 */

/** The four outcomes the backend returns as a result body (200, 202, 202, 502). */
export type CompanyWithdrawStatus = "CONFIRMED" | "BROADCAST" | "UNKNOWN" | "FAILED";

/** Mirrors CompanyWithdrawResult in the backend's domain/companyLedger/withdraw.ts. */
export interface CompanyWithdrawResult {
  status: CompanyWithdrawStatus;
  txHash: string | null;
  chain: string;
  tokenSymbol: string;
  amount: string;
  toAddress: string;
  detail?: string;
}

// Same as the backend's AMOUNT_RE: up to 6 decimals.
export const AMOUNT_RE = /^\d+(\.\d{1,6})?$/;

/** USDC pays Arc's gas, so Max keeps this much back for the next send. */
export const ARC_GAS_BUFFER = "0.05";

const SCALE = 1_000_000n;

/** "12.5" → 12_500_000n (6-decimal fixed point). Null when it isn't a plain decimal. */
function toMicro(value: string): bigint | null {
  const m = /^(\d+)(?:\.(\d+))?$/.exec(value.trim());
  if (!m) return null;
  // Truncate past 6 decimals: Max must never round up past what's available.
  const frac = (m[2] ?? "").slice(0, 6).padEnd(6, "0");
  return BigInt(m[1]) * SCALE + BigInt(frac);
}

function fromMicro(micro: bigint): string {
  const whole = micro / SCALE;
  const frac = (micro % SCALE).toString().padStart(6, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : whole.toString();
}

/** True when USDC on this chain is also the gas token. */
export function isGasToken(chain: string, tokenSymbol: string): boolean {
  return chain.toLowerCase() === "arc" && tokenSymbol.toUpperCase() === "USDC";
}

/**
 * What the Max button fills in: the available stock, at most 6 decimals,
 * minus the gas buffer on Arc. "0" when nothing can be sent.
 */
export function maxWithdrawable(chain: string, tokenSymbol: string, available: string): string {
  const avail = toMicro(available);
  if (avail === null || avail <= 0n) return "0";
  const buffer = isGasToken(chain, tokenSymbol) ? (toMicro(ARC_GAS_BUFFER) ?? 0n) : 0n;
  const max = avail - buffer;
  return max > 0n ? fromMicro(max) : "0";
}

/** Why an amount can't be sent, or null when it's fine. Empty input is not an error yet. */
export function amountProblem(amount: string, available: string, chain: string, tokenSymbol: string): string | null {
  if (amount === "") return null;
  if (!AMOUNT_RE.test(amount)) return "Use a number with at most 6 decimals.";
  const value = toMicro(amount)!;
  if (value <= 0n) return "Enter more than 0.";
  const avail = toMicro(available) ?? 0n;
  if (value > avail) return `Only ${available} ${tokenSymbol} is available on ${chain}.`;
  if (isGasToken(chain, tokenSymbol) && avail - value < (toMicro(ARC_GAS_BUFFER) ?? 0n)) {
    return `Leave at least ${ARC_GAS_BUFFER} USDC on Arc for gas. Max is ${maxWithdrawable(chain, tokenSymbol, available)}.`;
  }
  return null;
}

/** Stellar needs a memo: exchanges share one address and use it to find the deposit. */
export function memoRequired(chain: string): boolean {
  return chain.toLowerCase() === "stellar";
}

const pad = (n: number) => String(n).padStart(2, "0");

/** withdraw-<chain>-<YYYYMMDD>-<HHmm>, in the admin's local time. */
export function suggestedReference(chain: string, now: Date = new Date()): string {
  const date = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
  const time = `${pad(now.getHours())}${pad(now.getMinutes())}`;
  return `withdraw-${chain.toLowerCase()}-${date}-${time}`;
}

/** The backend accepts 4–64 characters. */
export function referenceProblem(reference: string): string | null {
  const r = reference.trim();
  if (r.length < 4) return "At least 4 characters.";
  if (r.length > 64) return "At most 64 characters.";
  return null;
}

export type OutcomeTone = "good" | "pending" | "warning" | "critical";

export interface WithdrawOutcome {
  tone: OutcomeTone;
  title: string;
  text: string;
  /** FAILED only: nothing left, so sending again with a NEW reference is safe. */
  canRetryWithNewReference: boolean;
}

/** What each result means for the person who pressed Send (the issue's Responses table). */
export function outcomeFor(result: CompanyWithdrawResult): WithdrawOutcome {
  switch (result.status) {
    case "CONFIRMED":
      return { tone: "good", title: "Sent", text: "Landed on-chain.", canRetryWithNewReference: false };
    case "BROADCAST":
      return {
        tone: "pending",
        title: "Sent, waiting for confirmation",
        text: "The transaction is on the network but has no receipt yet. Check the hash below.",
        canRetryWithNewReference: false,
      };
    case "UNKNOWN":
      return {
        tone: "warning",
        title: "Check the chain before retrying",
        text: "It may or may not have been sent, and the inventory stays debited. Look for the transaction on-chain. If it didn't go out, the stock must be credited back by hand.",
        canRetryWithNewReference: false,
      };
    case "FAILED":
      return {
        tone: "critical",
        title: "Not sent",
        text: `Nothing left the wallet and the stock was put back.${result.detail ? ` ${result.detail}` : ""} It's safe to try again with a new reference.`,
        canRetryWithNewReference: true,
      };
    default: {
      // A status this page doesn't know (a newer backend, or a bad body): never
      // render nothing, and never offer a retry when we can't tell what happened.
      const raw = String((result as { status: unknown }).status);
      return {
        tone: "warning",
        title: `Unrecognised status: ${raw}`,
        text: "This page doesn't know what that status means, so it may or may not have been sent. Check the chain and the history below before doing anything else.",
        canRetryWithNewReference: false,
      };
    }
  }
}

/** HTTP status for each result body, as the backend sends it. */
export function isResultStatus(httpStatus: number): boolean {
  return httpStatus === 200 || httpStatus === 202 || httpStatus === 502;
}
