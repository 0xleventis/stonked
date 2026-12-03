"use client";

import { useEffect, useState } from "react";
import { useWallet, type SendResult } from "./wallet";

export async function apiJson<T>(res: Response): Promise<T> {
  try {
    return (await res.json()) as T;
  } catch {
    throw new Error(res.ok ? "Got an unreadable response from the server — try again." : `Server error (${res.status}) — try again.`);
  }
}

export function TxLink({ sig }: { sig: string }) {
  return (
    <a className="tx-link" href={`https://solscan.io/tx/${sig}`} target="_blank" rel="noopener noreferrer">
      {sig.slice(0, 8)}… ↗
    </a>
  );
}

let botUsernamePromise: Promise<string | null> | null = null;
export function useBotUsername(): string | null {
  const [name, setName] = useState<string | null>(null);
  useEffect(() => {
    botUsernamePromise ??= fetch("/api/bot")
      .then((r) => r.json())
      .then((d: { username?: string | null }) => d.username ?? null)
      .catch(() => null);
    botUsernamePromise.then(setName);
  }, []);
  return name;
}

/** Opens the Telegram bot with a /start payload: a mint/wallet subscribes to its alerts, "premium" starts checkout. */
export function TelegramLink({ payload, children, className = "theme-toggle" }: { payload?: string; children: React.ReactNode; className?: string }) {
  const bot = useBotUsername();
  if (!bot) return null;
  const href = `https://t.me/${bot}${payload ? `?start=${encodeURIComponent(payload)}` : ""}`;
  return (
    <a className={className} href={href} target="_blank" rel="noopener noreferrer" onClick={(e) => e.stopPropagation()}>
      {children}
    </a>
  );
}

function fmtAmount(raw: string, decimals: number): string {
  const n = Number(raw) / 10 ** decimals;
  return n.toLocaleString(undefined, { maximumFractionDigits: n < 1 ? 6 : 4 });
}

interface SwapQuote {
  tx: string;
  inAmountRaw: string;
  outAmountRaw: string;
  minOutRaw: string;
  inDecimals: number;
  outDecimals: number;
  priceImpactPct: number | null;
}

type Status = { kind: "idle" } | { kind: "busy"; msg: string } | { kind: "error"; msg: string } | { kind: "done"; results: SendResult[]; msg: string };

function StatusLine({ status }: { status: Status }) {
  if (status.kind === "idle") return null;
  if (status.kind === "busy") return <div className="action-status">{status.msg}</div>;
  if (status.kind === "error") return <div className="action-status error">{status.msg}</div>;
  return (
    <div className="action-status ok">
      {status.msg}{" "}
      {status.results
        .filter((r) => r.signature)
        .slice(-3)
        .map((r) => (
          <TxLink key={r.signature} sig={r.signature} />
        ))}
    </div>
  );
}

function summarize(results: SendResult[], noun: string): Status {
  const ok = results.filter((r) => r.confirmed).length;
  const failed = results.filter((r) => r.error);
  if (failed.length === results.length) return { kind: "error", msg: `${noun} failed: ${failed[0]?.error ?? "unknown error"}` };
  if (ok === results.length) return { kind: "done", results, msg: `✅ ${noun} confirmed.` };
  if (ok === 0 && failed.length === 0) return { kind: "done", results, msg: `✅ ${noun} sent (${results.length} tx) — confirming on-chain now.` };
  return { kind: "done", results, msg: `${noun} sent — ${ok}/${results.length} confirmed so far${failed.length ? `, ${failed.length} failed` : ""}.` };
}

/** Buy/sell any token through Jupiter with the connected wallet. Two steps: review (server builds tx + quote), then sign. */
export function TradeBox({ mint, symbol, onTraded }: { mint: string; symbol?: string; onTraded?: () => void }) {
  const { address, signAndSend } = useWallet();
  const [side, setSide] = useState<"buy" | "sell">("buy");
  const [amount, setAmount] = useState("0.1");
  const [slippage, setSlippage] = useState("3");
  const [quote, setQuote] = useState<SwapQuote | null>(null);
  const [status, setStatus] = useState<Status>({ kind: "idle" });

  useEffect(() => {
    setQuote(null);
  }, [side, amount, slippage, mint]);

  if (!address) return <div className="state-msg">Connect a wallet (top right) to trade {symbol ?? "this token"}.</div>;

  async function review() {
    setStatus({ kind: "busy", msg: "Getting a quote…" });
    setQuote(null);
    const slippageBps = Math.round(Number(slippage) * 100);
    const body: Record<string, unknown> = { side, owner: address, mint, slippageBps };
    const trimmed = amount.trim();
    if (side === "buy") body.solAmount = Number(trimmed);
    else if (trimmed.endsWith("%")) body.percent = Number(trimmed.slice(0, -1));
    else body.tokenAmount = Number(trimmed);
    try {
      const res = await fetch("/api/tx/swap", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const data = await apiJson<SwapQuote & { error?: string }>(res);
      if (data.error) throw new Error(data.error);
      setQuote(data);
      setStatus({ kind: "idle" });
    } catch (err) {
      setStatus({ kind: "error", msg: err instanceof Error ? err.message : String(err) });
    }
  }

  async function execute() {
    if (!quote) return;
    setStatus({ kind: "busy", msg: "Approve in your wallet…" });
    try {
      const results = await signAndSend([quote.tx], () => setStatus({ kind: "busy", msg: "Confirming on-chain…" }));
      setStatus(summarize(results, side === "buy" ? "Buy" : "Sell"));
      setQuote(null);
      onTraded?.();
    } catch (err) {
      setStatus({ kind: "error", msg: err instanceof Error ? err.message : String(err) });
    }
  }

  const tokenLabel = symbol ?? "tokens";
  return (
    <div className="trade-box" onClick={(e) => e.stopPropagation()}>
      <div className="seg">
        <button className={side === "buy" ? "on buy" : ""} onClick={() => { setSide("buy"); setAmount("0.1"); }}>
          Buy
        </button>
        <button className={side === "sell" ? "on sell" : ""} onClick={() => { setSide("sell"); setAmount("100%"); }}>
          Sell
        </button>
      </div>
      <label className="field">
        <span>{side === "buy" ? "SOL to spend" : `${tokenLabel} to sell (amount or %)`}</span>
        <input className="search" value={amount} onChange={(e) => setAmount(e.target.value)} onKeyDown={(e) => e.key === "Enter" && review()} />
      </label>
      {side === "buy" ? (
        <div className="chips">
          {["0.05", "0.1", "0.5", "1"].map((v) => (
            <button key={v} className="chip" onClick={() => setAmount(v)}>
              {v} SOL
            </button>
          ))}
        </div>
      ) : (
        <div className="chips">
          {["25%", "50%", "100%"].map((v) => (
            <button key={v} className="chip" onClick={() => setAmount(v)}>
              {v}
            </button>
          ))}
        </div>
      )}
      <label className="field narrow">
        <span>Slippage %</span>
        <input className="search" value={slippage} onChange={(e) => setSlippage(e.target.value)} />
      </label>
      {!quote ? (
        <button className="primary-btn" disabled={status.kind === "busy"} onClick={review}>
          Review {side}
        </button>
      ) : (
        <div className="quote">
          <div>
            You pay <b>{fmtAmount(quote.inAmountRaw, quote.inDecimals)} {side === "buy" ? "SOL" : tokenLabel}</b>
          </div>
          <div>
            You get ≈ <b>{fmtAmount(quote.outAmountRaw, quote.outDecimals)} {side === "buy" ? tokenLabel : "SOL"}</b>{" "}
            <span className="faint">(min {fmtAmount(quote.minOutRaw, quote.outDecimals)})</span>
          </div>
          {quote.priceImpactPct != null && (
            <div className={quote.priceImpactPct > 0.05 ? "warn-text" : "faint"}>Price impact {(quote.priceImpactPct * 100).toFixed(2)}%</div>
          )}
          <button className={`primary-btn ${side}`} disabled={status.kind === "busy"} onClick={execute}>
            Sign &amp; {side}
          </button>
        </div>
      )}
      {status.kind === "error" && status.msg.startsWith("NOT_ROUTABLE") ? (
        <div className="action-status error">
          {status.msg.replace("NOT_ROUTABLE: ", "")}{" "}
          <a className="inline-link" href={`https://www.stonkfun.xyz/token/${mint}`} target="_blank" rel="noopener noreferrer">
            Open on stonkfun ↗
          </a>
        </div>
      ) : (
        <StatusLine status={status} />
      )}
    </div>
  );
}

/** Permissionless fee sweep (harvestWithheldTokensToMint) signed and paid by the visitor's own wallet. */
export function HarvestButton({ mint }: { mint: string }) {
  const { address, signAndSend } = useWallet();
  const [status, setStatus] = useState<Status>({ kind: "idle" });

  async function run() {
    if (!address) {
      setStatus({ kind: "error", msg: "Connect a wallet first — harvesting is permissionless, your wallet just pays the tiny network fee." });
      return;
    }
    setStatus({ kind: "busy", msg: "Finding holder accounts…" });
    try {
      const res = await fetch("/api/tx/harvest", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ owner: address, mint }) });
      const data = await apiJson<{ accountCount?: number; txs?: string[]; error?: string }>(res);
      if (data.error) throw new Error(data.error);
      if (!data.txs || data.txs.length === 0) {
        setStatus({ kind: "error", msg: "No Token-2022 holder accounts found — nothing to harvest." });
        return;
      }
      const n = data.txs.length;
      setStatus({ kind: "busy", msg: `${data.accountCount} accounts in ${n} batch${n > 1 ? "es" : ""} (~${(n * 0.000005).toFixed(6)} SOL in fees) — approve in your wallet…` });
      const results = await signAndSend(data.txs, (done, total) => setStatus({ kind: "busy", msg: `Sending batch ${done}/${total}…` }));
      setStatus(summarize(results, "Harvest"));
    } catch (err) {
      setStatus({ kind: "error", msg: err instanceof Error ? err.message : String(err) });
    }
  }

  return (
    <div className="harvest-wrap" onClick={(e) => e.stopPropagation()}>
      <button className="theme-toggle" disabled={status.kind === "busy"} onClick={run} title="Sweep withheld transfer tax into the mint so it can be paid out">
        🌾 Harvest now
      </button>
      <StatusLine status={status} />
    </div>
  );
}

/** Everything you can do with one token — shown in each scanner row's expanded panel. */
export function TokenActions({ mint, symbol }: { mint: string; symbol: string }) {
  return (
    <div className="token-actions">
      <div className="holders-title">Trade {symbol}</div>
      <TradeBox mint={mint} symbol={symbol} />
      <div className="token-actions-row">
        <HarvestButton mint={mint} />
        <TelegramLink payload={mint}>🔔 Alert me on Telegram</TelegramLink>
        <a className="theme-toggle" href={`https://www.stonkfun.xyz/token/${mint}`} target="_blank" rel="noopener noreferrer">
          stonkfun ↗
        </a>
        <a className="theme-toggle" href={`https://solscan.io/token/${mint}`} target="_blank" rel="noopener noreferrer">
          Solscan ↗
        </a>
      </div>
    </div>
  );
}
