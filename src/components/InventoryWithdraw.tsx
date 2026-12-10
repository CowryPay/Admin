"use client";

import { useCallback, useState, type ReactNode } from "react";
import { Card, CardHeader } from "@/components/ui/Card";
import { CopyButton } from "@/components/ui/CopyButton";
import { EmptyState, ErrorState } from "@/components/ui/States";
import { TableScroll, Td, Th } from "@/components/ui/Table";
import { useAdminQuery } from "@/hooks/useAdminQuery";
import {
  AdminAuthError,
  AdminEndpointMissingError,
  CompanyWithdrawRefusedError,
  CompanyWithdrawUnclearError,
  getCompanyWithdrawals,
  withdrawCompanyInventory,
  type CompanyWithdrawResult,
  type LiquiditySnapshot,
} from "@/lib/adminApi";
import {
  amountProblem,
  isGasToken,
  maxWithdrawable,
  memoRequired,
  outcomeFor,
  referenceProblem,
  suggestedReference,
  ARC_GAS_BUFFER,
  type OutcomeTone,
} from "@/lib/companyWithdraw";
import { explorerUrlFor, truncateHash } from "@/lib/explorer";

/*
 * Withdrawing company stablecoin inventory to an outside address, e.g. an
 * exchange to rebalance (POST /admin/company-liquidity/withdraw).
 *
 * The backend checks the company withdraw PIN, debits the company ledger, then
 * sends. A reused `reference` is refused, so retrying with the same one can
 * never pay twice. The PIN lives only in this dialog's state: never stored and
 * never put in a URL.
 */

type InventoryRow = LiquiditySnapshot["companyInventory"][number];

const FULL_KEY_MESSAGE =
  "Withdrawing needs the full admin key (ADMIN_API_KEY). Log out and sign in with it, then try again.";

const input =
  "mt-1 w-full rounded-lg border border-cowry-border bg-cowry-dark px-3 py-2 text-sm text-white outline-none placeholder:text-cowry-muted/60 focus:border-cowry-green";

const TONE_BOX: Record<OutcomeTone, string> = {
  good: "border-status-good/30 bg-status-good/5",
  pending: "border-status-warning/30 bg-status-warning/5",
  warning: "border-status-warning/40 bg-status-warning/10",
  critical: "border-status-critical/30 bg-status-critical/5",
};

const TONE_TEXT: Record<OutcomeTone, string> = {
  good: "text-status-good",
  pending: "text-status-warning",
  warning: "text-status-warning",
  critical: "text-status-critical",
};

function TxLink({ chain, txHash }: { chain: string; txHash: string | null }) {
  if (!txHash) return <span className="text-cowry-muted">—</span>;
  const url = explorerUrlFor(chain, txHash);
  return (
    <span className="inline-flex items-center gap-2">
      {url ? (
        <a href={url} target="_blank" rel="noreferrer" className="tabular text-xs text-cowry-green hover:underline">
          {truncateHash(txHash)}
        </a>
      ) : (
        <span className="tabular text-xs text-white">{truncateHash(txHash)}</span>
      )}
      <CopyButton value={txHash} />
    </span>
  );
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex justify-between gap-4">
      <dt className="shrink-0 text-cowry-muted">{label}</dt>
      <dd className="text-right text-white">{children}</dd>
    </div>
  );
}

export function WithdrawDialog({
  row,
  onClose,
  onDone,
}: {
  /**
   * The inventory row the Withdraw button was pressed on: fixes chain and token.
   * Pass the row from the latest snapshot, so Available and Max follow page refreshes.
   */
  row: InventoryRow;
  onClose: () => void;
  /** Called once a request got an answer that may have moved stock, so the page refreshes. */
  onDone: () => void;
}) {
  const { chain, tokenSymbol, availableBalance } = row;
  const needsMemo = memoRequired(chain);
  const gas = isGasToken(chain, tokenSymbol);

  const [amount, setAmount] = useState("");
  const [toAddress, setToAddress] = useState("");
  const [memo, setMemo] = useState("");
  const [reference, setReference] = useState(() => suggestedReference(chain));
  const [actor, setActor] = useState(() => {
    try {
      return sessionStorage.getItem("cowry-admin-actor") ?? "";
    } catch {
      return "";
    }
  });
  const [note, setNote] = useState("");
  const [pin, setPin] = useState("");
  const [step, setStep] = useState<"form" | "confirm" | "result">("form");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<{ text: string; tone: "critical" | "warning" } | null>(null);
  const [result, setResult] = useState<CompanyWithdrawResult | null>(null);

  const amountErr = amountProblem(amount, availableBalance, chain, tokenSymbol);
  const referenceErr = referenceProblem(reference);
  const max = maxWithdrawable(chain, tokenSymbol, availableBalance);

  const canReview =
    amount !== "" &&
    amountErr === null &&
    toAddress.trim() !== "" &&
    (!needsMemo || memo.trim() !== "") &&
    referenceErr === null &&
    actor.trim() !== "" &&
    note.trim() !== "";

  async function send() {
    setBusy(true);
    setFailure(null);
    try {
      sessionStorage.setItem("cowry-admin-actor", actor.trim());
    } catch {
      // Only a convenience.
    }
    try {
      const r = await withdrawCompanyInventory({
        chain,
        tokenSymbol,
        amount,
        toAddress: toAddress.trim(),
        ...(needsMemo ? { memo: memo.trim() } : {}),
        reference: reference.trim(),
        actor: actor.trim(),
        note: note.trim(),
        pin,
      });
      setResult(r);
      setStep("result");
      onDone();
    } catch (err) {
      if (err instanceof CompanyWithdrawRefusedError) {
        // Nothing was sent. A wrong PIN is cleared so it isn't resent by accident.
        if (err.httpStatus === 403 || err.httpStatus === 423) setPin("");
        const hint =
          err.httpStatus === 409
            ? " Go back and change the reference. If you didn't send this one before, check the history first."
            : "";
        setFailure({ tone: "critical", text: `${err.message}${hint}` });
      } else if (err instanceof CompanyWithdrawUnclearError) {
        setFailure({
          tone: "warning",
          text: `${err.message} The withdrawal may or may not have gone out. Check the history below before doing anything else. Sending again with this same reference is safe: the backend refuses a reference it has already used.`,
        });
        onDone();
      } else if (err instanceof AdminAuthError) {
        setFailure({ tone: "critical", text: FULL_KEY_MESSAGE });
      } else if (err instanceof AdminEndpointMissingError) {
        setFailure({ tone: "critical", text: "Withdrawals aren't available on this backend." });
      } else {
        setFailure({ tone: "critical", text: err instanceof Error ? err.message : String(err) });
      }
    } finally {
      setBusy(false);
    }
  }

  /** After a FAILED result: back to the form with a fresh reference and no PIN. */
  function retryWithNewReference() {
    setReference(suggestedReference(chain));
    setPin("");
    setResult(null);
    setFailure(null);
    setStep("form");
  }

  const outcome = result ? outcomeFor(result) : null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="withdraw-title"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4"
      onClick={(e) => {
        // Only the result step closes on a backdrop click: on the form and
        // confirm steps a stray click would throw away the address, memo and PIN.
        if (e.target === e.currentTarget && step === "result") onClose();
      }}
    >
      <div className="max-h-[92vh] w-full max-w-md overflow-y-auto rounded-2xl border border-cowry-border bg-cowry-card p-5">
        <h2 id="withdraw-title" className="text-base font-semibold text-white">
          {step === "result" ? "Withdrawal result" : step === "confirm" ? "Confirm withdrawal" : `Withdraw ${tokenSymbol} on ${chain}`}
        </h2>

        {step === "form" ? (
          <>
            <p className="mt-1 text-sm text-cowry-muted">Sends company stock from the company wallet to an outside address.</p>

            <dl className="mt-4 space-y-1 rounded-xl border border-cowry-border bg-cowry-dark/50 p-3 text-sm">
              <Row label="Chain">
                <span className="capitalize">{chain}</span>
              </Row>
              <Row label="Token">{tokenSymbol}</Row>
              <Row label="Available">
                <span className="tabular">{availableBalance}</span>
              </Row>
            </dl>
            <p className="mt-1 text-xs text-cowry-muted">Reserved stock (held for open on-ramps) can&apos;t be withdrawn.</p>

            <label className="mt-4 block text-xs font-medium text-cowry-muted">
              Amount
              <div className="relative">
                <input
                  value={amount}
                  onChange={(e) => setAmount(e.target.value.trim())}
                  inputMode="decimal"
                  placeholder="0.00"
                  className={`${input} pr-14`}
                />
                <button
                  type="button"
                  onClick={() => setAmount(max)}
                  disabled={max === "0"}
                  className="absolute right-2 top-1/2 mt-0.5 -translate-y-1/2 rounded px-1.5 py-0.5 text-xs font-medium text-cowry-green hover:bg-cowry-green/10 disabled:opacity-40"
                >
                  Max
                </button>
              </div>
            </label>
            {gas ? (
              <p className="mt-1 text-xs text-cowry-muted">
                USDC pays gas on Arc, so Max leaves {ARC_GAS_BUFFER} USDC behind for the next send.
              </p>
            ) : null}
            {amountErr ? <p className="mt-1 text-xs text-status-critical">{amountErr}</p> : null}

            <label className="mt-3 block text-xs font-medium text-cowry-muted">
              To address
              <input
                value={toAddress}
                onChange={(e) => setToAddress(e.target.value)}
                placeholder={chain.toLowerCase() === "stellar" ? "G…" : chain.toLowerCase() === "solana" ? "Solana address" : "0x…"}
                spellCheck={false}
                autoComplete="off"
                className={`${input} tabular`}
              />
            </label>

            {needsMemo ? (
              <label className="mt-3 block text-xs font-medium text-cowry-muted">
                Memo <span className="text-status-critical">(required on Stellar)</span>
                <input
                  value={memo}
                  onChange={(e) => setMemo(e.target.value)}
                  placeholder="The exchange's deposit memo"
                  spellCheck={false}
                  autoComplete="off"
                  className={input}
                />
                <span className="mt-1 block text-cowry-muted">
                  Exchanges share one Stellar address and find your deposit by its memo. Without it the funds can be lost.
                </span>
              </label>
            ) : null}

            <label className="mt-3 block text-xs font-medium text-cowry-muted">
              Reference
              <input value={reference} onChange={(e) => setReference(e.target.value)} spellCheck={false} className={`${input} tabular`} />
              <span className="mt-1 block text-cowry-muted">Unique per withdrawal. A reference that was already used is refused.</span>
            </label>
            {referenceErr ? <p className="mt-1 text-xs text-status-critical">{referenceErr}</p> : null}

            <label className="mt-3 block text-xs font-medium text-cowry-muted">
              Your name
              <input value={actor} onChange={(e) => setActor(e.target.value)} className={input} />
            </label>
            <label className="mt-3 block text-xs font-medium text-cowry-muted">
              Reason
              <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="e.g. rebalance to exchange" className={input} />
            </label>
          </>
        ) : null}

        {step === "confirm" ? (
          <>
            <p className="mt-1 text-sm text-cowry-muted">Check every detail. This sends real {tokenSymbol} on-chain and can&apos;t be undone.</p>
            <dl className="mt-4 space-y-1 rounded-xl border border-cowry-border bg-cowry-dark/50 p-3 text-sm">
              <Row label="Amount">
                <span className="tabular font-semibold">
                  {amount} {tokenSymbol}
                </span>
              </Row>
              <Row label="Chain">
                <span className="capitalize">{chain}</span>
              </Row>
              <Row label="To address">
                <span className="tabular break-all text-xs">{toAddress.trim()}</span>
              </Row>
              {needsMemo ? (
                <Row label="Memo">
                  <span className="tabular break-all">{memo.trim()}</span>
                </Row>
              ) : null}
              <Row label="Reference">
                <span className="tabular break-all text-xs">{reference.trim()}</span>
              </Row>
              <Row label="Reason">{note.trim()}</Row>
            </dl>
            {amountErr ? (
              <p className="mt-2 text-xs text-status-critical">
                {amountErr} The balance changed since you reviewed. Go back and fix the amount.
              </p>
            ) : null}

            <label className="mt-4 block text-xs font-medium text-cowry-muted">
              Company withdraw PIN
              <input
                type="password"
                value={pin}
                onChange={(e) => setPin(e.target.value)}
                autoComplete="off"
                inputMode="numeric"
                name="company-withdraw-pin"
                className={input}
                autoFocus
              />
            </label>
          </>
        ) : null}

        {step === "result" && result && outcome ? (
          <div className={`mt-4 rounded-lg border p-3 text-sm ${TONE_BOX[outcome.tone]}`}>
            <p className={`font-semibold ${TONE_TEXT[outcome.tone]}`}>{outcome.title}</p>
            <p className="mt-1 tabular text-white">
              {result.amount} {result.tokenSymbol} on <span className="capitalize">{result.chain}</span>
            </p>
            <p className="mt-1 text-cowry-muted">{outcome.text}</p>
            {result.txHash ? (
              <div className="mt-2">
                <TxLink chain={result.chain} txHash={result.txHash} />
              </div>
            ) : null}
          </div>
        ) : null}

        {failure ? (
          <p
            className={`mt-3 rounded-lg border p-3 text-xs ${
              failure.tone === "warning"
                ? "border-status-warning/40 bg-status-warning/10 text-status-warning"
                : "border-status-critical/30 bg-status-critical/5 text-status-critical"
            }`}
          >
            {failure.text}
          </p>
        ) : null}

        <div className="mt-5 flex justify-end gap-2">
          {step === "result" ? (
            <>
              {outcome?.canRetryWithNewReference ? (
                <button
                  type="button"
                  onClick={retryWithNewReference}
                  className="rounded-lg border border-cowry-border px-3 py-1.5 text-sm text-cowry-muted transition hover:text-white"
                >
                  Try again with a new reference
                </button>
              ) : null}
              <button
                type="button"
                onClick={onClose}
                className="rounded-lg bg-cowry-green px-3 py-1.5 text-sm font-medium text-black hover:opacity-90"
              >
                Done
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                onClick={
                  step === "confirm"
                    ? () => {
                        setPin("");
                        setFailure(null);
                        setStep("form");
                      }
                    : onClose
                }
                disabled={busy}
                className="rounded-lg border border-cowry-border px-3 py-1.5 text-sm text-cowry-muted transition hover:text-white disabled:opacity-50"
              >
                {step === "confirm" ? "Back" : "Cancel"}
              </button>
              {step === "form" ? (
                <button
                  type="button"
                  onClick={() => {
                    setFailure(null);
                    setStep("confirm");
                  }}
                  disabled={!canReview}
                  className="rounded-lg bg-cowry-green px-3 py-1.5 text-sm font-medium text-black transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
                >
                  Review
                </button>
              ) : (
                <button
                  type="button"
                  onClick={send}
                  disabled={busy || pin === "" || amountErr !== null}
                  className="rounded-lg bg-status-critical px-3 py-1.5 text-sm font-medium text-white transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
                >
                  {busy ? "Sending…" : `Withdraw ${amount} ${tokenSymbol}`}
                </button>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}

const HISTORY_STATUS: Record<string, { label: string; cls: string }> = {
  CONFIRMED: { label: "Sent", cls: "border-status-good/40 text-status-good" },
  BROADCAST: { label: "Confirming", cls: "border-status-warning/40 text-status-warning" },
  UNKNOWN: { label: "Check chain", cls: "border-status-critical/40 text-status-critical" },
  FAILED: { label: "Not sent", cls: "border-cowry-border text-cowry-muted" },
  REVERSED: { label: "Reversed", cls: "border-cowry-border text-cowry-muted" },
};

function HistoryBadge({ status }: { status: string }) {
  const s = HISTORY_STATUS[status.toUpperCase()] ?? { label: status, cls: "border-cowry-border text-cowry-muted" };
  return <span className={`inline-flex rounded-md border px-1.5 py-0.5 text-xs font-medium ${s.cls}`}>{s.label}</span>;
}

/** Past withdrawals, reversed ones included. `refreshKey` changes after a send so the list reloads. */
export function WithdrawalHistory({ refreshKey }: { refreshKey: number }) {
  const fetcher = useCallback(() => getCompanyWithdrawals(50), []);
  const { data, error, loading, reload } = useAdminQuery(fetcher, [refreshKey]);

  return (
    <Card>
      <CardHeader title="Inventory withdrawals" hint="Company stock sent out of the company wallets, newest first" />
      {error instanceof AdminEndpointMissingError ? (
        <p className="text-sm text-cowry-muted">
          Withdrawal history isn&apos;t on this backend yet (GET /admin/company-liquidity/withdrawals). It will show here once
          deployed.
        </p>
      ) : error ? (
        <ErrorState error={error} onRetry={reload} />
      ) : loading && !data ? (
        <p className="text-sm text-cowry-muted">Loading…</p>
      ) : !data || data.withdrawals.length === 0 ? (
        <EmptyState label="No withdrawals yet" />
      ) : (
        <TableScroll>
          <table className="w-full">
            <thead>
              <tr>
                <Th>Date</Th>
                <Th>Chain</Th>
                <Th align="right">Amount</Th>
                <Th>Address</Th>
                <Th>Reference</Th>
                <Th>Status</Th>
                <Th>Transaction</Th>
              </tr>
            </thead>
            <tbody>
              {data.withdrawals.map((w, i) => (
                <tr key={`${w.reference}-${i}`} className="border-b border-cowry-border/50 last:border-0">
                  <Td className="text-cowry-muted">{new Date(w.createdAt).toLocaleString()}</Td>
                  <Td className="capitalize text-white">{w.chain}</Td>
                  <Td align="right" numeric className="text-white">
                    {w.amount} <span className="text-cowry-muted">{w.tokenSymbol}</span>
                  </Td>
                  <Td>
                    {w.toAddress ? (
                      <span className="tabular text-xs text-white" title={w.memo ? `${w.toAddress} · memo ${w.memo}` : w.toAddress}>
                        {truncateHash(w.toAddress, 6, 4)}
                        {w.memo ? <span className="text-cowry-muted"> · memo {w.memo}</span> : null}
                      </span>
                    ) : (
                      <span className="text-cowry-muted">—</span>
                    )}
                  </Td>
                  <Td className="tabular text-xs text-cowry-muted">
                    <span title={w.note ?? undefined}>{w.reference}</span>
                  </Td>
                  <Td>
                    <HistoryBadge status={w.status} />
                  </Td>
                  <Td>
                    <TxLink chain={w.chain} txHash={w.txHash} />
                  </Td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableScroll>
      )}
    </Card>
  );
}
