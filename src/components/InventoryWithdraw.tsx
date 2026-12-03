"use client";

import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { Card, CardHeader } from "@/components/ui/Card";
import { EmptyState, ErrorState } from "@/components/ui/States";
import { TableScroll, Td, Th } from "@/components/ui/Table";
import { useAdminQuery } from "@/hooks/useAdminQuery";
import {
  AdminAuthError,
  AdminEndpointMissingError,
  getCompanyWithdrawals,
  getWithdrawDestinations,
  withdrawCompanyInventory,
  type CompanyWithdrawal,
  type CompanyWithdrawalStatus,
  type LiquiditySnapshot,
  type WithdrawDestination,
} from "@/lib/adminApi";
import { compareDecimalStrings, formatUsd } from "@/lib/decimal";
import { explorerUrlFor, truncateHash } from "@/lib/explorer";

/*
 * Withdrawing company stablecoin inventory.
 *
 * Money only goes to addresses the backend has on its approved list
 * (COMPANY_WITHDRAW_DESTINATIONS): the form picks a destination by id and never
 * takes a typed address. The backend debits the inventory first, then sends,
 * and only puts the inventory back when it's certain nothing left.
 */

const FULL_KEY_MESSAGE =
  "Withdrawing needs the full admin key (ADMIN_API_KEY). Log out and sign in with it, then try again.";

function describeError(err: unknown): string {
  if (err instanceof AdminAuthError) return FULL_KEY_MESSAGE;
  if (err instanceof AdminEndpointMissingError) return "Withdrawals aren't deployed on this backend yet.";
  return err instanceof Error ? err.message : String(err);
}

const STATUS: Record<CompanyWithdrawalStatus, { label: string; cls: string }> = {
  PENDING: { label: "Sending", cls: "border-status-warning/40 text-status-warning" },
  BROADCAST: { label: "Confirming", cls: "border-status-warning/40 text-status-warning" },
  CONFIRMED: { label: "Sent", cls: "border-status-good/40 text-status-good" },
  FAILED: { label: "Not sent", cls: "border-status-critical/40 text-status-critical" },
  NEEDS_REVIEW: { label: "Check chain", cls: "border-status-critical/40 text-status-critical" },
};

function StatusBadge({ status }: { status: CompanyWithdrawalStatus }) {
  const s = STATUS[status] ?? { label: status, cls: "border-cowry-border text-cowry-muted" };
  return <span className={`inline-flex rounded-md border px-1.5 py-0.5 text-xs font-medium ${s.cls}`}>{s.label}</span>;
}

/** What each outcome means for the person who just pressed the button. */
function outcomeText(w: CompanyWithdrawal): { tone: "good" | "warning" | "critical"; text: ReactNode } {
  switch (w.status) {
    case "CONFIRMED":
      return { tone: "good", text: "Sent and confirmed on-chain." };
    case "BROADCAST":
    case "PENDING":
      return { tone: "good", text: "Sent. Waiting for the chain to confirm. The history below updates when it does." };
    case "FAILED":
      return { tone: "critical", text: `Nothing was sent and the inventory was put back.${w.error ? ` ${w.error}` : ""}` };
    case "NEEDS_REVIEW":
      return {
        tone: "critical",
        text: `The send failed in a way that may still have moved the coins, so the inventory was NOT put back. Ops has been alerted. Check the chain before trying again.${w.error ? ` (${w.error})` : ""}`,
      };
  }
}

const AMOUNT_RE = /^\d+(\.\d{1,6})?$/;
const input =
  "mt-1 w-full rounded-lg border border-cowry-border bg-cowry-dark px-3 py-2 text-sm text-white outline-none placeholder:text-cowry-muted/60 focus:border-cowry-green";

function newRequestId(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) return crypto.randomUUID();
  return `wd-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

export function WithdrawDialog({
  snapshot,
  onClose,
  onDone,
}: {
  snapshot: LiquiditySnapshot;
  onClose: () => void;
  onDone: () => void;
}) {
  const [destinations, setDestinations] = useState<WithdrawDestination[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [destinationId, setDestinationId] = useState("");
  const [token, setToken] = useState("");
  const [amount, setAmount] = useState("");
  const [actor, setActor] = useState(() => {
    try {
      return sessionStorage.getItem("cowry-admin-actor") ?? "";
    } catch {
      return "";
    }
  });
  const [note, setNote] = useState("");
  const [step, setStep] = useState<"form" | "confirm" | "result">("form");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [result, setResult] = useState<CompanyWithdrawal | null>(null);
  // One id per dialog: a retry after a network error reuses it, so the
  // backend returns the first attempt's result instead of sending twice.
  const [requestId] = useState(newRequestId);

  useEffect(() => {
    let cancelled = false;
    getWithdrawDestinations()
      .then(({ destinations: list }) => {
        if (cancelled) return;
        setDestinations(list);
        if (list.length === 1) setDestinationId(list[0].id);
      })
      .catch((err) => !cancelled && setLoadError(describeError(err)));
    return () => {
      cancelled = true;
    };
  }, []);

  const destination = destinations?.find((d) => d.id === destinationId) ?? null;
  const tokens = useMemo(
    () =>
      destination
        ? snapshot.companyInventory.filter((r) => r.chain.toLowerCase() === destination.chain.toLowerCase())
        : [],
    [destination, snapshot.companyInventory],
  );
  const row = tokens.find((r) => r.tokenSymbol === token) ?? null;

  useEffect(() => {
    // Default to the token with inventory on the chosen chain.
    if (tokens.length > 0 && !tokens.some((r) => r.tokenSymbol === token)) setToken(tokens[0].tokenSymbol);
  }, [tokens, token]);

  const amountProblem = (() => {
    if (amount === "") return null;
    if (!AMOUNT_RE.test(amount)) return "Use a number with at most 6 decimals.";
    if (compareDecimalStrings(amount, "0") !== 1) return "Enter more than 0.";
    if (row && compareDecimalStrings(amount, row.availableBalance) === 1)
      return `Only ${row.availableBalance} ${row.tokenSymbol} is available on ${row.chain}.`;
    return null;
  })();

  const canReview =
    destination !== null && row !== null && amount !== "" && amountProblem === null && actor.trim() !== "" && note.trim() !== "";

  async function send() {
    if (!destination || !row) return;
    setBusy(true);
    setFailure(null);
    try {
      sessionStorage.setItem("cowry-admin-actor", actor.trim());
    } catch {
      // Only a convenience.
    }
    try {
      const w = await withdrawCompanyInventory({
        requestId,
        destinationId: destination.id,
        tokenSymbol: row.tokenSymbol,
        amount,
        actor: actor.trim(),
        note: note.trim(),
      });
      setResult(w);
      setStep("result");
      onDone();
    } catch (err) {
      setFailure(describeError(err));
    } finally {
      setBusy(false);
    }
  }

  const outcome = result ? outcomeText(result) : null;
  const txUrl = result ? explorerUrlFor(result.chain, result.txHash) : null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="withdraw-title"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4"
      onClick={(e) => {
        if (e.target === e.currentTarget && !busy) onClose();
      }}
    >
      <div className="w-full max-w-md rounded-2xl border border-cowry-border bg-cowry-card p-5">
        <h2 id="withdraw-title" className="text-base font-semibold text-white">
          {step === "result" ? "Withdrawal submitted" : step === "confirm" ? "Confirm withdrawal" : "Withdraw stablecoin inventory"}
        </h2>

        {step === "form" ? (
          <>
            <p className="mt-1 text-sm text-cowry-muted">
              Sends from the company liquidity wallet to an approved company address.
            </p>

            {loadError ? (
              <p className="mt-4 rounded-lg border border-status-critical/30 bg-status-critical/5 p-3 text-xs text-status-critical">
                {loadError}
              </p>
            ) : destinations === null ? (
              <p className="mt-4 text-sm text-cowry-muted">Loading approved addresses…</p>
            ) : destinations.length === 0 ? (
              <p className="mt-4 rounded-lg border border-status-warning/30 bg-status-warning/5 p-3 text-xs text-cowry-muted">
                No approved withdrawal addresses yet. Add them to COMPANY_WITHDRAW_DESTINATIONS on the backend, then
                reopen this.
              </p>
            ) : (
              <>
                <label className="mt-4 block text-xs font-medium text-cowry-muted">
                  Send to
                  <select value={destinationId} onChange={(e) => setDestinationId(e.target.value)} className={input}>
                    <option value="" disabled>
                      Choose an approved address
                    </option>
                    {destinations.map((d) => (
                      <option key={d.id} value={d.id}>
                        {d.label} · {d.chain} · {truncateHash(d.address, 6, 4)}
                      </option>
                    ))}
                  </select>
                </label>

                {destination && tokens.length === 0 ? (
                  <p className="mt-3 text-xs text-status-warning">
                    No inventory is recorded on {destination.chain}, so there&apos;s nothing to send there.
                  </p>
                ) : null}

                {destination && tokens.length > 0 ? (
                  <div className="mt-3 grid grid-cols-[1fr_auto] gap-2">
                    <label className="block text-xs font-medium text-cowry-muted">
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
                          onClick={() => row && setAmount(row.availableBalance)}
                          className="absolute right-2 top-1/2 mt-0.5 -translate-y-1/2 rounded px-1.5 py-0.5 text-xs font-medium text-cowry-green hover:bg-cowry-green/10"
                        >
                          Max
                        </button>
                      </div>
                    </label>
                    <label className="block text-xs font-medium text-cowry-muted">
                      Token
                      <select value={token} onChange={(e) => setToken(e.target.value)} className={input}>
                        {tokens.map((r) => (
                          <option key={r.tokenSymbol} value={r.tokenSymbol}>
                            {r.tokenSymbol}
                          </option>
                        ))}
                      </select>
                    </label>
                  </div>
                ) : null}

                {row ? (
                  <p className="mt-1 text-xs text-cowry-muted">
                    Available on {row.chain}: <span className="tabular text-white">{row.availableBalance} {row.tokenSymbol}</span>
                    {" · "}reserved for open on-ramps can&apos;t be withdrawn
                  </p>
                ) : null}
                {amountProblem ? <p className="mt-1 text-xs text-status-critical">{amountProblem}</p> : null}

                <label className="mt-3 block text-xs font-medium text-cowry-muted">
                  Your name
                  <input value={actor} onChange={(e) => setActor(e.target.value)} className={input} />
                </label>
                <label className="mt-3 block text-xs font-medium text-cowry-muted">
                  Reason
                  <input
                    value={note}
                    onChange={(e) => setNote(e.target.value)}
                    placeholder="e.g. move profits to exchange"
                    className={input}
                  />
                </label>
              </>
            )}
          </>
        ) : null}

        {step === "confirm" && destination && row ? (
          <>
            <dl className="mt-4 space-y-1 rounded-xl border border-cowry-border bg-cowry-dark/50 p-3 text-sm">
              <div className="flex justify-between gap-4">
                <dt className="text-cowry-muted">Amount</dt>
                <dd className="tabular font-semibold text-white">
                  {amount} {row.tokenSymbol}
                </dd>
              </div>
              <div className="flex justify-between gap-4">
                <dt className="text-cowry-muted">Chain</dt>
                <dd className="capitalize text-white">{destination.chain}</dd>
              </div>
              <div className="flex justify-between gap-4">
                <dt className="text-cowry-muted">To</dt>
                <dd className="text-right text-white">{destination.label}</dd>
              </div>
              <div className="flex justify-between gap-4">
                <dt className="text-cowry-muted">Address</dt>
                <dd className="tabular break-all text-right text-xs text-white">{destination.address}</dd>
              </div>
              <div className="flex justify-between gap-4">
                <dt className="text-cowry-muted">Reason</dt>
                <dd className="text-right text-white">{note}</dd>
              </div>
            </dl>
            <p className="mt-3 text-sm text-cowry-muted">
              This sends real {row.tokenSymbol} on-chain and can&apos;t be undone. On-ramp inventory on {destination.chain}{" "}
              drops by the same amount.
            </p>
          </>
        ) : null}

        {step === "result" && result && outcome ? (
          <div
            className={`mt-4 rounded-lg border p-3 text-sm ${
              outcome.tone === "good"
                ? "border-status-good/30 bg-status-good/5"
                : "border-status-critical/30 bg-status-critical/5"
            }`}
          >
            <div className="mb-1 flex items-center gap-2">
              <StatusBadge status={result.status} />
              <span className="tabular text-white">
                {result.amount} {result.tokenSymbol} → {result.destinationLabel}
              </span>
            </div>
            <p className="text-cowry-muted">{outcome.text}</p>
            {txUrl ? (
              <a href={txUrl} target="_blank" rel="noreferrer" className="mt-2 inline-block text-xs text-cowry-green hover:underline">
                View transaction →
              </a>
            ) : null}
          </div>
        ) : null}

        {failure ? (
          <p className="mt-3 rounded-lg border border-status-critical/30 bg-status-critical/5 p-3 text-xs text-status-critical">
            {failure}
          </p>
        ) : null}

        <div className="mt-5 flex justify-end gap-2">
          {step === "result" ? (
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg bg-cowry-green px-3 py-1.5 text-sm font-medium text-black hover:opacity-90"
            >
              Done
            </button>
          ) : (
            <>
              <button
                type="button"
                onClick={step === "confirm" ? () => setStep("form") : onClose}
                disabled={busy}
                className="rounded-lg border border-cowry-border px-3 py-1.5 text-sm text-cowry-muted transition hover:text-white disabled:opacity-50"
              >
                {step === "confirm" ? "Back" : "Cancel"}
              </button>
              {step === "form" ? (
                <button
                  type="button"
                  onClick={() => setStep("confirm")}
                  disabled={!canReview}
                  className="rounded-lg bg-cowry-green px-3 py-1.5 text-sm font-medium text-black transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
                >
                  Review
                </button>
              ) : (
                <button
                  type="button"
                  onClick={send}
                  disabled={busy}
                  className="rounded-lg bg-status-critical px-3 py-1.5 text-sm font-medium text-white transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
                >
                  {busy ? "Sending…" : `Withdraw ${amount} ${row?.tokenSymbol ?? ""}`}
                </button>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}

/** Recent withdrawals. `refreshKey` changes after a new withdrawal so the list reloads. */
export function WithdrawalHistory({ refreshKey }: { refreshKey: number }) {
  const fetcher = useCallback(() => getCompanyWithdrawals(50), []);
  const { data, error, loading, reload } = useAdminQuery(fetcher, [refreshKey]);
  const hasOpen = data?.withdrawals.some((w) => w.status === "PENDING" || w.status === "BROADCAST") ?? false;

  // While an EVM withdrawal is confirming, re-check every 15s.
  useEffect(() => {
    if (!hasOpen) return;
    const t = setInterval(reload, 15_000);
    return () => clearInterval(t);
  }, [hasOpen, reload]);

  // Not deployed yet: stay out of the way rather than showing an error card.
  if (error instanceof AdminEndpointMissingError) return null;

  return (
    <Card>
      <CardHeader title="Inventory withdrawals" hint="Stablecoin sent out of the company liquidity wallet" />
      {error ? (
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
                <Th>When</Th>
                <Th align="right">Amount</Th>
                <Th>To</Th>
                <Th>Status</Th>
                <Th>By</Th>
                <Th>Transaction</Th>
              </tr>
            </thead>
            <tbody>
              {data.withdrawals.map((w) => {
                const url = explorerUrlFor(w.chain, w.txHash);
                return (
                  <tr key={w.id} className="border-b border-cowry-border/50 last:border-0">
                    <Td className="text-cowry-muted">{new Date(w.createdAt).toLocaleString()}</Td>
                    <Td align="right" numeric className="text-white">
                      {formatUsd(w.amount)} <span className="text-cowry-muted">{w.tokenSymbol}</span>
                    </Td>
                    <Td>
                      <span className="text-white">{w.destinationLabel}</span>
                      <span className="ml-1 capitalize text-cowry-muted">· {w.chain}</span>
                    </Td>
                    <Td>
                      <span title={w.error ?? undefined}>
                        <StatusBadge status={w.status} />
                      </span>
                    </Td>
                    <Td className="text-cowry-muted">
                      <span title={w.note}>{w.actor}</span>
                    </Td>
                    <Td>
                      {url && w.txHash ? (
                        <a href={url} target="_blank" rel="noreferrer" className="tabular text-xs text-cowry-green hover:underline">
                          {truncateHash(w.txHash)}
                        </a>
                      ) : (
                        <span className="text-cowry-muted">—</span>
                      )}
                    </Td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </TableScroll>
      )}
    </Card>
  );
}
