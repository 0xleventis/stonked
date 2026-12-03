"use client";

import { useEffect, useState } from "react";
import { useWallet, shortAddr } from "./wallet";
import { apiJson, TxLink } from "./actions";

interface WalletAmount {
  owner: string;
  amount: number | null;
}
interface FeeEvent {
  signature: string;
  blockTime: string | null;
  type: "harvest" | "withdraw";
  triggeredBy: string | null;
  triggeredByBot: boolean;
  sweptWallets?: WalletAmount[];
  sweptCount?: number;
  recipient?: string | null;
  withdrawnAmount?: number | null;
}
interface PayoutTx {
  signature: string;
  blockTime: string | null;
  recipients: WalletAmount[];
  recipientCount: number;
}
interface Report {
  priceUsd: number | null;
  transferFeeBps: number | null;
  onchain: {
    withheldInAccounts: number;
    accountsWithWithheld: number;
    totalAccounts: number;
    withheldInMint: number;
    heldByDistributor: number;
    totalPending: number;
    totalPendingUsd: number | null;
    topPending: WalletAmount[];
  };
  stonkfun: {
    pendingTaxUsd: number;
    pendingUsd: number;
    distributedUsd: number;
    payoutCount: number;
    lastPayoutAt: string | null;
    quoteSymbol: string;
  } | null;
  stonkfunStatus: "ok" | "not-reward-launch" | "unavailable";
  events: FeeEvent[];
  distributor: string | null;
  payouts: PayoutTx[];
  generatedAt: string;
}

function ago(iso: string | null): string {
  if (!iso) return "unknown time";
  const mins = (Date.now() - new Date(iso).getTime()) / 60000;
  if (mins < 60) return `${Math.max(0, Math.round(mins))}m ago`;
  const h = mins / 60;
  if (h < 48) return `${h.toFixed(1)}h ago`;
  return `${Math.round(h / 24)}d ago`;
}
function usd(n: number | null | undefined): string {
  if (n == null) return "—";
  return n.toLocaleString(undefined, { style: "currency", currency: "USD", maximumFractionDigits: n < 10 ? 4 : 2 });
}
function amt(n: number | null | undefined): string {
  if (n == null) return "—";
  return n.toLocaleString(undefined, { maximumFractionDigits: n < 1 ? 6 : 2 });
}

function Who({ addr, me, bot }: { addr: string | null; me: string | null; bot?: boolean }) {
  if (!addr) return <span className="faint">unknown</span>;
  return (
    <a className="who" href={`https://solscan.io/account/${addr}`} target="_blank" rel="noopener noreferrer" title={addr}>
      {shortAddr(addr)}
      {me === addr && <span className="tag you">you</span>}
      {bot && <span className="tag bot">Stonked bot</span>}
    </a>
  );
}

function WalletChips({ list, total, me }: { list: WalletAmount[]; total: number; me: string | null }) {
  return (
    <div className="wallet-chips">
      {list.map((w) => (
        <span key={w.owner} className={`wallet-chip ${w.owner === me ? "me" : ""}`}>
          <Who addr={w.owner} me={me} />
          {w.amount != null && <b>{amt(w.amount)}</b>}
        </span>
      ))}
      {total > list.length && <span className="faint">+{(total - list.length).toLocaleString()} more</span>}
    </div>
  );
}

/** Shown when a token row is clicked: live on-chain pending fees, every recent harvest with the wallets it
 * swept, withdraws, and the wallets the distributor paid out to. */
export function TokenFees({ mint, symbol }: { mint: string; symbol: string }) {
  const { address } = useWallet();
  const [report, setReport] = useState<Report | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [nonce, setNonce] = useState(0);
  const [onlyMine, setOnlyMine] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setError(null);
    fetch(`/api/token-fees?mint=${mint}`)
      .then((r) => apiJson<Report & { error?: string }>(r))
      .then((d) => {
        if (cancelled) return;
        if (d.error) setError(d.error);
        else setReport(d);
      })
      .catch((e) => !cancelled && setError(String(e)));
    return () => {
      cancelled = true;
    };
  }, [mint, nonce]);

  if (error) return <div className="state-msg error">Couldn&rsquo;t load fee data: {error}</div>;
  if (!report) return <div className="state-msg">Reading every holder account on-chain for live pending fees…</div>;

  const o = report.onchain;
  const sf = report.stonkfun;
  const mine = address ? report.events.filter((e) => e.triggeredBy === address) : [];
  const events = onlyMine ? mine : report.events;
  const myPending = address ? o.topPending.find((p) => p.owner === address) : undefined;

  return (
    <div className="fees">
      <div className="fees-head">
        <div className="holders-title" style={{ margin: 0 }}>
          {symbol} fees · live from chain
        </div>
        <button className="chip" onClick={() => setNonce((n) => n + 1)}>
          ↻ refresh
        </button>
      </div>

      <div className="fee-cards">
        <div className="fee-card big">
          <div className="fee-label">Pending right now</div>
          <div className="fee-value">{usd(o.totalPendingUsd)}</div>
          <div className="fee-note">
            {amt(o.totalPending)} {symbol}
            {report.priceUsd != null ? <> · @ {usd(report.priceUsd)}</> : <> · no USD price (no Jupiter route)</>}
          </div>
        </div>
        <div className="fee-card">
          <div className="fee-label">Still on holder accounts</div>
          <div className="fee-value sm">{amt(o.withheldInAccounts)}</div>
          <div className="fee-note">
            across {o.accountsWithWithheld.toLocaleString()} of {o.totalAccounts.toLocaleString()} accounts · needs a harvest
          </div>
        </div>
        <div className="fee-card">
          <div className="fee-label">Harvested into mint</div>
          <div className="fee-value sm">{amt(o.withheldInMint)}</div>
          <div className="fee-note">swept, waiting for stonkfun to withdraw + pay</div>
        </div>
        <div className="fee-card">
          <div className="fee-label">With distributor</div>
          <div className="fee-value sm">{amt(o.heldByDistributor)}</div>
          <div className="fee-note">withdrawn, waiting to be swapped &amp; paid out</div>
        </div>
        <div className="fee-card">
          <div className="fee-label">stonkfun says</div>
          <div className="fee-value sm">{usd(sf?.pendingTaxUsd)}</div>
          {sf && o.totalPendingUsd != null && Math.abs(sf.pendingTaxUsd - o.totalPendingUsd) > Math.max(1, o.totalPendingUsd * 0.25) && (
            <div className="fee-note warn-text">≠ on-chain — stonkfun&rsquo;s figure looks stale</div>
          )}
          <div className="fee-note">
            {sf ? (
              <>
                + {usd(Math.max(0, sf.pendingUsd - sf.pendingTaxUsd))} on its way · {usd(sf.distributedUsd)} paid in {sf.payoutCount} payouts ({sf.quoteSymbol})
              </>
            ) : report.stonkfunStatus === "unavailable" ? (
              "stonkfun's API didn't answer — hit refresh"
            ) : (
              "not a reward launch"
            )}
          </div>
        </div>
      </div>
      {report.transferFeeBps != null && <div className="faint fee-foot">Transfer tax {(report.transferFeeBps / 100).toFixed(2)}% · updated {ago(report.generatedAt)}</div>}
      {myPending && (
        <div className="action-status warn-text">
          Your wallet has {amt(myPending.amount)} {symbol} of tax sitting unharvested — hit &ldquo;Harvest now&rdquo; below to sweep it.
        </div>
      )}

      {o.topPending.length > 0 && (
        <div className="fee-section">
          <div className="fee-section-title">Biggest unharvested piles</div>
          <WalletChips list={o.topPending} total={o.accountsWithWithheld} me={address} />
        </div>
      )}

      <div className="fee-section">
        <div className="fee-section-title">
          Harvests &amp; withdraws <span className="faint">(last 25 mint txs)</span>
          {address && (
            <button className={`chip ${onlyMine ? "on" : ""}`} style={{ marginLeft: 8 }} onClick={() => setOnlyMine((v) => !v)}>
              {onlyMine ? "✓ " : ""}only mine ({mine.length})
            </button>
          )}
        </div>
        {events.length === 0 ? (
          <div className="faint">{onlyMine ? "You haven't harvested this token recently." : "No harvest or withdraw in this token's recent transactions."}</div>
        ) : (
          <div className="event-list">
            {events.map((e) => (
              <div key={e.signature} className={`event ${e.triggeredBy === address ? "mine" : ""}`}>
                <div className="event-top">
                  <span className={`badge ${e.type === "withdraw" ? "yes" : "no"}`}>{e.type}</span>
                  <span>{ago(e.blockTime)}</span>
                  <span className="faint">by</span>
                  <Who addr={e.triggeredBy} me={address} bot={e.triggeredByBot} />
                  <TxLink sig={e.signature} />
                </div>
                {e.type === "harvest" && e.sweptWallets && (
                  <>
                    <div className="faint event-sub">Swept withheld tax from {e.sweptCount} wallet{e.sweptCount === 1 ? "" : "s"}:</div>
                    <WalletChips list={e.sweptWallets} total={e.sweptCount ?? 0} me={address} />
                  </>
                )}
                {e.type === "withdraw" && (
                  <div className="event-sub">
                    Sent {e.withdrawnAmount != null ? <b>{amt(e.withdrawnAmount)} {symbol}</b> : "the harvested tax"} to <Who addr={e.recipient ?? null} me={address} />
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="fee-section">
        <div className="fee-section-title">
          Wallets that received payouts <span className="faint">(current holders paid by the distributor, last 25 txs)</span>
        </div>
        {!report.distributor ? (
          <div className="faint">No withdraw in recent history, so there&rsquo;s no distributor to trace payouts from yet.</div>
        ) : report.payouts.length === 0 ? (
          <div className="faint">
            Distributor <Who addr={report.distributor} me={address} /> hasn&rsquo;t paid {sf?.quoteSymbol ?? "the payout asset"} to any current holder in its last 25 transactions.
          </div>
        ) : (
          <div className="event-list">
            {report.payouts.map((p) => (
              <div key={p.signature} className="event">
                <div className="event-top">
                  <span className="badge fresh">payout</span>
                  <span>{ago(p.blockTime)}</span>
                  <span className="faint">
                    {p.recipientCount} wallet{p.recipientCount === 1 ? "" : "s"} paid in {sf?.quoteSymbol}
                  </span>
                  <TxLink sig={p.signature} />
                </div>
                <WalletChips list={p.recipients} total={p.recipientCount} me={address} />
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
