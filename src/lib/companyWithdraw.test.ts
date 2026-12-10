import { test } from "node:test";
import assert from "node:assert/strict";
import {
  amountProblem,
  maxWithdrawable,
  memoRequired,
  outcomeFor,
  referenceProblem,
  suggestedReference,
  type CompanyWithdrawResult,
} from "./companyWithdraw.ts";

const base: CompanyWithdrawResult = { status: "CONFIRMED", txHash: "0xabc", chain: "base", tokenSymbol: "USDC", amount: "10", toAddress: "0x1" };

test("Max is the available stock, truncated to 6 decimals", () => {
  assert.equal(maxWithdrawable("base", "USDC", "123.4567899"), "123.456789");
  assert.equal(maxWithdrawable("stellar", "USDC", "50"), "50");
  assert.equal(maxWithdrawable("base", "USDC", "0"), "0");
});

test("Max on Arc USDC keeps 0.05 back for gas", () => {
  assert.equal(maxWithdrawable("arc", "USDC", "10"), "9.95");
  assert.equal(maxWithdrawable("Arc", "usdc", "0.05"), "0");
  assert.equal(maxWithdrawable("arc", "USDC", "0.01"), "0");
});

test("amount checks", () => {
  assert.equal(amountProblem("", "10", "base", "USDC"), null);
  assert.match(amountProblem("1.1234567", "10", "base", "USDC")!, /6 decimals/);
  assert.match(amountProblem("abc", "10", "base", "USDC")!, /6 decimals/);
  assert.match(amountProblem("0", "10", "base", "USDC")!, /more than 0/);
  assert.match(amountProblem("10.000001", "10", "base", "USDC")!, /Only 10 USDC/);
  assert.equal(amountProblem("10", "10", "base", "USDC"), null);
  assert.match(amountProblem("9.99", "10", "arc", "USDC")!, /gas/);
  assert.equal(amountProblem("9.95", "10", "arc", "USDC"), null);
});

test("memo is required on Stellar only", () => {
  assert.equal(memoRequired("stellar"), true);
  assert.equal(memoRequired("Stellar"), true);
  assert.equal(memoRequired("base"), false);
});

test("suggested reference is withdraw-<chain>-<YYYYMMDD>-<HHmm>", () => {
  assert.equal(suggestedReference("Base", new Date(2026, 11, 4, 9, 5)), "withdraw-base-20261204-0905");
  assert.equal(referenceProblem(suggestedReference("stellar")), null);
  assert.match(referenceProblem("abc")!, /4/);
  assert.match(referenceProblem("x".repeat(65))!, /64/);
});

test("each withdraw status maps to the right outcome", () => {
  const confirmed = outcomeFor(base);
  assert.equal(confirmed.tone, "good");
  assert.equal(confirmed.canRetryWithNewReference, false);

  const broadcast = outcomeFor({ ...base, status: "BROADCAST" });
  assert.equal(broadcast.tone, "pending");
  assert.match(broadcast.title, /waiting for confirmation/);

  const unknown = outcomeFor({ ...base, status: "UNKNOWN", txHash: null });
  assert.equal(unknown.tone, "warning");
  assert.equal(unknown.canRetryWithNewReference, false, "UNKNOWN must never offer a retry");
  assert.match(unknown.text, /credited back by hand/);

  const failed = outcomeFor({ ...base, status: "FAILED", txHash: null, detail: "insufficient gas" });
  assert.equal(failed.tone, "critical");
  assert.equal(failed.canRetryWithNewReference, true);
  assert.match(failed.text, /insufficient gas/);

  const odd = outcomeFor({ ...base, status: "PENDING_REVIEW" } as unknown as CompanyWithdrawResult);
  assert.equal(odd.tone, "warning");
  assert.equal(odd.canRetryWithNewReference, false, "an unknown status must never offer a retry");
  assert.match(odd.title, /PENDING_REVIEW/);
  assert.match(odd.text, /[Cc]heck the chain/);
  assert.match(failed.text, /new reference/);
});
