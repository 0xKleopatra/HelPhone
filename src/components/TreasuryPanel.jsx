import { useEffect, useState } from "react";
import { STROOPS, disbursementUsage } from "../lib/treasury";
import { formatStroopsFloor } from "../lib/treasuryMath";
import { reconcileCascadeStatus } from "../lib/grantCascade";

const card = {
  background: "var(--hp-forest)",
  borderRadius: "16px",
  border: "1px solid rgba(255,255,255,0.08)",
  padding: "20px",
  marginBottom: "12px",
  color: "var(--hp-cream-soft)",
};
const muted = { color: "rgba(242,236,220,0.5)", fontSize: "12px" };

function shortAddr(a) {
  return a.length > 12 ? `${a.slice(0, 5)}…${a.slice(-4)}` : a;
}

function costTrend(summary) {
  if (!summary || !summary.totalEntries) return { label: "No snapshot data", tone: "rgba(242,236,220,0.5)" };
  const exhausted = summary.exhaustedSubsidyEntries || 0;
  const ratio = exhausted / Math.max(1, summary.totalEntries);
  if (ratio >= 0.5) return { label: "Rising (subsidy pressure)", tone: "var(--hp-coral)" };
  if (ratio > 0) return { label: "Watch (some exhausted)", tone: "#f2c26b" };
  return { label: "Stable", tone: "var(--hp-teal)" };
}

/** Real-time multi-asset treasury reserves with daily disbursement usage. */
const CASCADE_STEPS = ["proposed", "executing", "released", "disbursed", "fee-settled"];

export function CascadeStatusCard({ proposalId, historyEvents = [], txState = "idle", error = null, ops = null }) {
  const indexed = reconcileCascadeStatus(historyEvents);
  const pending = txState === "submitted" || txState === "pending";
  const failed = txState === "failed" || Boolean(error);
  const status = failed ? "failed" : pending && indexed === "proposed" ? "executing" : indexed;
  return (
    <section aria-label="Grant cascade status" style={card} data-testid="cascade-status">
      <h2 style={{ margin: "0 0 12px", fontSize: "16px" }}>Grant cascade</h2>
      <p style={muted}>Proposal {proposalId ?? "—"}</p>
      <ol style={{ margin: "8px 0", paddingLeft: "18px" }}>
        {CASCADE_STEPS.map((step) => (
          <li key={step} data-active={status === step} style={{ color: status === step ? "#ECE0CC" : "rgba(242,236,220,0.5)" }}>
            {step}
          </li>
        ))}
      </ol>
      {pending && <p role="status">Cascade submitted; waiting for on-chain confirmation. Not marked disbursed yet.</p>}
      {failed && (
        <p role="alert" style={{ color: "var(--hp-coral)" }}>
          {error?.hop ? `Failed at ${error.hop}: ` : ""}
          {error?.message || "Cascade transaction failed."}
        </p>
      )}
      {ops?.rpc && !ops.rpc.healthy && (
        <p style={muted}>RPC is degraded. This is temporary network state, not a permanent grant failure.</p>
      )}
    </section>
  );
}

export function TreasuryPanel({ rows, loading = false, stateCostSummary = null, cascade = null, ops = null }) {
  const trend = costTrend(stateCostSummary);
  const [historyEvents, setHistoryEvents] = useState(cascade?.historyEvents ?? []);

  useEffect(() => {
    if (!cascade?.proposalId) return undefined;
    let cancelled = false;
    const base = "";
    fetch(`${base}/api/history/cascade/${cascade.proposalId}`, { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((body) => {
        if (!cancelled && body?.events) setHistoryEvents(body.events);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [cascade?.proposalId]);

  return (
    <section aria-label="Treasury reserves" style={card}>
      {cascade && (
        <CascadeStatusCard
          proposalId={cascade.proposalId}
          historyEvents={historyEvents}
          txState={cascade.txState}
          error={cascade.error}
          ops={ops}
        />
      )}
      <h2 style={{ margin: "0 0 12px", fontSize: "16px" }}>Treasury reserves</h2>
      {loading && rows.length === 0 ? (
        <p style={muted} role="status">Loading treasury…</p>
      ) : rows.length === 0 ? (
        <p style={muted}>No treasury assets yet.</p>
      ) : (
        <ul style={{ listStyle: "none", margin: 0, padding: 0 }}>
          {rows.map((row) => {
            const usage = disbursementUsage(row.dailyLimit, row.spentToday);
            return (
              <li key={row.asset} data-testid="treasury-row" style={{ marginBottom: "14px" }}>
                <div style={{ display: "flex", justifyContent: "space-between" }}>
                  <strong title={row.asset}>{shortAddr(row.asset)}</strong>
                  <span>{formatStroopsFloor(row.reserve)}</span>
                </div>
                <div
                  role="progressbar"
                  aria-label={`Daily disbursement used for ${shortAddr(row.asset)}`}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={usage.pct}
                  style={{ height: "6px", background: "rgba(255,255,255,0.1)", borderRadius: "3px", margin: "6px 0" }}
                >
                  <div
                    style={{
                      width: `${usage.pct}%`,
                      height: "100%",
                      borderRadius: "3px",
                      background: usage.exhausted ? "var(--hp-coral)" : "var(--hp-teal)",
                    }}
                  />
                </div>
                <div style={muted}>
                  {usage.unlimited
                    ? "No daily cap"
                    : `${formatStroopsFloor(row.spentToday)} / ${formatStroopsFloor(row.dailyLimit)} today`}
                  {usage.exhausted && " · daily limit reached"}
                  {row.targetWeightBps > 0 && ` · target ${(row.targetWeightBps / 100).toFixed(1)}%`}
                </div>
              </li>
            );
          })}
        </ul>
      )}
      <div style={{ marginTop: "12px", paddingTop: "12px", borderTop: "1px solid rgba(255,255,255,0.08)" }}>
        <div style={{ display: "flex", justifyContent: "space-between", gap: "8px", alignItems: "baseline" }}>
          <strong style={{ fontSize: "13px" }}>State storage cost trend</strong>
          <span data-testid="state-cost-trend" style={{ fontSize: "12px", color: trend.tone }}>{trend.label}</span>
        </div>
        <div style={muted}>
          {stateCostSummary
            ? `${stateCostSummary.totalEntries} entries · ${stateCostSummary.totalRentUnits} rent units · ${stateCostSummary.exhaustedSubsidyEntries} subsidy-exhausted`
            : "No snapshot cost summary available."}
        </div>
      </div>
    </section>
  );
}

/** Oracle-backed conversion quote (e.g. XLM -> USDC). */
export function OracleQuoteForm({ getQuote }) {
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [amount, setAmount] = useState("");
  const [result, setResult] = useState(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function submit(e) {
    e.preventDefault();
    setResult(null);
    setError("");
    const units = Math.round(parseFloat(amount) * STROOPS);
    if (!from.trim() || !to.trim() || !(units > 0)) {
      setError("Enter both token addresses and a positive amount.");
      return;
    }
    setBusy(true);
    try {
      setResult(await getQuote(from.trim(), to.trim(), units));
    } catch (err) {
      setError(err?.message || "Could not fetch a conversion quote.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} aria-label="Oracle conversion quote" style={card}>
      <h2 style={{ margin: "0 0 12px", fontSize: "16px" }}>Live conversion quote</h2>
      <input aria-label="From token" placeholder="From token (C…)" value={from} onChange={(e) => setFrom(e.target.value)} style={{ width: "100%", marginBottom: "8px" }} />
      <input aria-label="To token" placeholder="To token (C…)" value={to} onChange={(e) => setTo(e.target.value)} style={{ width: "100%", marginBottom: "8px" }} />
      <input aria-label="Amount" placeholder="Amount" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} style={{ width: "100%", marginBottom: "8px" }} />
      <button type="submit" disabled={busy}>{busy ? "Quoting…" : "Get quote"}</button>
      {result && (
        <p role="status" style={{ marginBottom: 0 }}>
          {formatStroopsFloor(result.amountIn)} → <strong>{formatStroopsFloor(result.amountOut)}</strong>
        </p>
      )}
      {error && <p role="alert" style={{ color: "var(--hp-coral)", marginBottom: 0 }}>{error}</p>}
    </form>
  );
}
