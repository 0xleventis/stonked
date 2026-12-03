"use client";

import { useCallback, useEffect, useState } from "react";
import { useWallet, shortAddr, WalletButton } from "./wallet";
import { apiJson, TelegramLink, TradeBox, TxLink } from "./actions";

const STONKED_MINT = "CLrYstF4Fpae8JuiBnw4gGFWYBrCktyVuv1t6S5GhNTG";

function ago(iso: string): string {
  const mins = (Date.now() - new Date(iso).getTime()) / 60000;
  if (mins < 60) return `${Math.round(mins)}m ago`;
  const h = mins / 60;
  if (h < 48) return `${h.toFixed(1)}h ago`;
  return `${Math.round(h / 24)}d ago`;
}
function usd(n: number): string {
  return n.toLocaleString(undefined, { style: "currency", currency: "USD", maximumFractionDigits: n < 10 ? 4 : 2 });
}

interface PortfolioEntry {
  mint: string;
  name: string;
  symbol: string;
  quoteSymbol: string;
  balance: number;
  lastPayoutAt: string | null;
  payoutCount: number;
  pendingTaxUsd: number;
  pendingUsd: number;
}

function PortfolioTable({ entries, onTrade }: { entries: PortfolioEntry[]; onTrade?: (mint: string, symbol: string) => void }) {
  if (entries.length === 0) return <div className="state-msg">No stonkfun reward-launch tokens in this wallet.</div>;
  const paid = entries.filter((e) => e.lastPayoutAt).length;
  return (
    <>
      <div className="state-msg" style={{ textAlign: "left", padding: "10px 14px" }}>
        {entries.length} reward-launch token{entries.length === 1 ? "" : "s"} held — {paid} ha{paid === 1 ? "s" : "ve"} paid out at least once
      </div>
      <table>
        <thead>
          <tr>
            <th>Token</th>
            <th>Pays in</th>
            <th>Balance</th>
            <th>Last payout</th>
            <th>Payouts</th>
            <th>Pending</th>
            {onTrade && <th></th>}
          </tr>
        </thead>
        <tbody>
          {entries.map((e) => (
            <tr key={e.mint}>
              <td>
                <div className="token-name">{e.symbol}</div>
                <a className="token-mint" href={`https://www.stonkfun.xyz/token/${e.mint}`} target="_blank" rel="noopener noreferrer">
                  {shortAddr(e.mint)}
                </a>
              </td>
              <td>{e.quoteSymbol}</td>
              <td>{e.balance.toLocaleString(undefined, { maximumFractionDigits: 2 })}</td>
              <td>{e.lastPayoutAt ? ago(e.lastPayoutAt) : <span className="faint">never</span>}</td>
              <td>{e.payoutCount}</td>
              <td>{usd(e.pendingTaxUsd + e.pendingUsd)}</td>
              {onTrade && (
                <td>
                  <button className="chip" onClick={() => onTrade(e.mint, e.symbol)}>
                    Trade
                  </button>
                </td>
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}

function usePortfolio(wallet: string | null) {
  const [entries, setEntries] = useState<PortfolioEntry[] | null>(null);
  const [resolved, setResolved] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const load = useCallback(async () => {
    if (!wallet) return;
    setLoading(true);
    setError(null);
    try {
      const data = await apiJson<{ wallet?: string; entries?: PortfolioEntry[]; error?: string }>(await fetch(`/api/portfolio?wallet=${encodeURIComponent(wallet)}`));
      if (data.error) throw new Error(data.error);
      setEntries(data.entries ?? []);
      setResolved(data.wallet ?? wallet);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [wallet]);
  return { entries, resolved, error, loading, load };
}

interface WalletBalance {
  sol: number;
  tokens: { mint: string; amount: number; symbol: string | null; name: string | null; imageUrl: string | null }[];
}

export function WalletView() {
  const { address, walletName } = useWallet();
  const [balance, setBalance] = useState<WalletBalance | null>(null);
  const [balanceError, setBalanceError] = useState<string | null>(null);
  const portfolio = usePortfolio(address);
  // Defaults to the site's own token, so "buy $STONKED" is one click from connecting.
  const [tradeMint, setTradeMint] = useState(STONKED_MINT);
  const [tradeSymbol, setTradeSymbol] = useState<string | undefined>("STONKED");
  const [copied, setCopied] = useState(false);

  const loadBalance = useCallback(async () => {
    if (!address) return;
    setBalanceError(null);
    try {
      const data = await apiJson<WalletBalance & { error?: string }>(await fetch(`/api/wallet?owner=${address}`));
      if (data.error) throw new Error(data.error);
      setBalance(data);
    } catch (err) {
      setBalanceError(err instanceof Error ? err.message : String(err));
    }
  }, [address]);

  useEffect(() => {
    setBalance(null);
    loadBalance();
    portfolio.load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [address]);

  if (!address) {
    return (
      <div className="panel empty-hero">
        <div className="hero-title">Trade, harvest and track payouts from your own wallet</div>
        <div className="hero-sub">
          Everything the Stonked bot does, right here — but non-custodial. Your wallet signs every transaction; this site never holds your keys.
        </div>
        <WalletButton />
        <div className="hero-sub faint" style={{ marginTop: 14 }}>
          Prefer Telegram? <TelegramLink className="inline-link">Open the Stonked bot</TelegramLink>
        </div>
      </div>
    );
  }

  const validMint = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(tradeMint.trim());

  return (
    <div className="grid-2">
      <div className="panel pad">
        <div className="panel-head">
          <div>
            <div className="holders-title">Connected · {walletName}</div>
            <button
              className="addr-btn"
              onClick={() => {
                navigator.clipboard?.writeText(address).then(() => {
                  setCopied(true);
                  setTimeout(() => setCopied(false), 1400);
                });
              }}
            >
              {address} <span className="faint">{copied ? "copied ✓" : "copy"}</span>
            </button>
          </div>
          <button className="theme-toggle" onClick={() => { loadBalance(); portfolio.load(); }}>
            ↻ Refresh
          </button>
        </div>
        <div className="stat-value accent" style={{ margin: "10px 0 4px" }}>
          {balance ? `${balance.sol.toLocaleString(undefined, { maximumFractionDigits: 4 })} SOL` : "—"}
        </div>
        {balanceError && <div className="state-msg error">{balanceError}</div>}
        <div className="holders-title" style={{ marginTop: 14 }}>Token holdings</div>
        {!balance ? (
          <div className="state-msg">Loading balances…</div>
        ) : balance.tokens.length === 0 ? (
          <div className="state-msg">No Token-2022 holdings yet.</div>
        ) : (
          <div className="holding-list">
            {balance.tokens.map((t) => (
              <button
                key={t.mint}
                className={`holding ${tradeMint === t.mint ? "on" : ""}`}
                onClick={() => {
                  setTradeMint(t.mint);
                  setTradeSymbol(t.symbol ?? undefined);
                }}
              >
                <span className="token-name">{t.symbol ?? shortAddr(t.mint)}</span>
                <span className="faint">{t.amount.toLocaleString(undefined, { maximumFractionDigits: 2 })}</span>
              </button>
            ))}
          </div>
        )}
      </div>

      <div className="panel pad">
        <div className="holders-title">Trade any token</div>
        <input
          className="search"
          style={{ width: "100%", marginBottom: 10 }}
          placeholder="Paste a token mint, or pick a holding on the left…"
          value={tradeMint}
          onChange={(e) => {
            setTradeMint(e.target.value);
            setTradeSymbol(undefined);
          }}
        />
        {validMint ? (
          <TradeBox mint={tradeMint.trim()} symbol={tradeSymbol} onTraded={() => setTimeout(loadBalance, 2500)} />
        ) : (
          <div className="state-msg">Buy or sell any Solana token through Jupiter. Your wallet shows the exact transaction before you approve.</div>
        )}
      </div>

      <div className="panel span-2">
        <div className="panel-head pad">
          <div className="holders-title" style={{ margin: 0 }}>Payout portfolio — which of your tokens paid you, and in what</div>
        </div>
        {portfolio.loading && !portfolio.entries && <div className="state-msg">Checking every holding against stonkfun — big wallets take a moment…</div>}
        {portfolio.error && <div className="state-msg error">{portfolio.error}</div>}
        {portfolio.entries && (
          <PortfolioTable
            entries={portfolio.entries}
            onTrade={(mint, symbol) => {
              setTradeMint(mint);
              setTradeSymbol(symbol);
              window.scrollTo({ top: 0, behavior: "smooth" });
            }}
          />
        )}
      </div>
    </div>
  );
}

interface CheckResult {
  ok: boolean;
  error?: string;
  held?: boolean;
  balance?: number;
  withheldAmount?: number;
  swept?: boolean;
  mintName?: string;
  mintSymbol?: string;
  lastHarvestAt?: string | null;
  lastWithdrawAt?: string | null;
  lastWithdrawSig?: string | null;
  pendingUsd?: number;
  payoutCount?: number;
}

function SnapshotCheck() {
  const { address } = useWallet();
  const [wallet, setWallet] = useState("");
  const [mint, setMint] = useState("");
  const [result, setResult] = useState<CheckResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (address && !wallet) setWallet(address);
  }, [address, wallet]);

  async function run() {
    setLoading(true);
    setError(null);
    setResult(null);
    try {
      const data = await apiJson<{ result?: CheckResult; error?: string }>(
        await fetch(`/api/check?wallet=${encodeURIComponent(wallet.trim())}&mint=${encodeURIComponent(mint.trim())}`)
      );
      if (data.error) throw new Error(data.error);
      if (data.result && !data.result.ok) throw new Error(data.result.error ?? "Check failed.");
      setResult(data.result ?? null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="panel pad">
      <div className="tool-title">🔍 Was I included in the last harvest?</div>
      <div className="tool-sub">Checks your token account&rsquo;s withheld tax on-chain — zero means it&rsquo;s already been swept into a harvest.</div>
      <input className="search full" placeholder="Wallet address or name.stonk" value={wallet} onChange={(e) => setWallet(e.target.value)} />
      <input className="search full" placeholder="Token mint" value={mint} onChange={(e) => setMint(e.target.value)} onKeyDown={(e) => e.key === "Enter" && run()} />
      <button className="primary-btn" disabled={loading || !wallet.trim() || !mint.trim()} onClick={run}>
        {loading ? "Checking…" : "Check"}
      </button>
      {error && <div className="action-status error">{error}</div>}
      {result && (
        <div className="result-card">
          <div className="token-name">
            {result.mintName} ({result.mintSymbol})
          </div>
          {!result.held ? (
            <div>This wallet doesn&rsquo;t hold this token — nothing to snapshot.</div>
          ) : result.swept ? (
            <div className="ok-text">✅ Included — zero tax sitting withheld on your account. Balance {result.balance?.toLocaleString()}.</div>
          ) : (
            <div className="warn-text">
              ⏳ Not yet included — {result.withheldAmount?.toLocaleString()} tokens of withheld tax still on your account. Hit &ldquo;Harvest now&rdquo; on this token in
              the scanner to sweep it.
            </div>
          )}
          <div className="faint" style={{ marginTop: 6 }}>
            Last harvest: {result.lastHarvestAt ? ago(result.lastHarvestAt) : "none in recent history"} · last withdraw+swap:{" "}
            {result.lastWithdrawAt ? ago(result.lastWithdrawAt) : "none in recent history"}
            {result.lastWithdrawSig && (
              <>
                {" "}
                <TxLink sig={result.lastWithdrawSig} />
              </>
            )}
          </div>
          <div className="faint">
            Pending platform-wide: {usd(result.pendingUsd ?? 0)} · payouts so far: {result.payoutCount}
          </div>
        </div>
      )}
    </div>
  );
}

function PortfolioLookup() {
  const [input, setInput] = useState("");
  const [query, setQuery] = useState<string | null>(null);
  const portfolio = usePortfolio(query);
  useEffect(() => {
    if (query) portfolio.load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query]);
  return (
    <div className="panel pad span-2">
      <div className="tool-title">📄 Payout portfolio for any wallet</div>
      <div className="tool-sub">Every stonkfun reward-launch token a wallet holds, what it pays out in, and when it last paid.</div>
      <div className="row-inline">
        <input className="search" placeholder="Wallet address or name.stonk" value={input} onChange={(e) => setInput(e.target.value)} onKeyDown={(e) => e.key === "Enter" && setQuery(input.trim())} />
        <button className="primary-btn" disabled={!input.trim() || portfolio.loading} onClick={() => (query === input.trim() ? portfolio.load() : setQuery(input.trim()))}>
          {portfolio.loading ? "Loading…" : "Look up"}
        </button>
      </div>
      {portfolio.error && <div className="action-status error">{portfolio.error}</div>}
      {portfolio.resolved && portfolio.resolved !== query && <div className="faint">{query} → {portfolio.resolved}</div>}
      {portfolio.entries && (
        <div style={{ marginTop: 10 }}>
          <PortfolioTable entries={portfolio.entries} />
        </div>
      )}
    </div>
  );
}

interface DomainInfo {
  name: string;
  registered: boolean;
  owner?: string;
  available?: boolean | null;
  priceSol?: number | null;
}

function StonkNames() {
  const { address, signAndSend } = useWallet();
  const [name, setName] = useState("");
  const [info, setInfo] = useState<DomainInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [done, setDone] = useState<{ sig: string; confirmed: boolean } | null>(null);

  async function lookup() {
    setError(null);
    setInfo(null);
    setDone(null);
    setBusy("Looking up…");
    try {
      const data = await apiJson<DomainInfo & { error?: string }>(await fetch(`/api/domain?name=${encodeURIComponent(name.trim())}`));
      if (data.error) throw new Error(data.error);
      setInfo(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  }

  async function register() {
    if (!info || !address) return;
    setError(null);
    setBusy("Reserving…");
    try {
      const res = await fetch("/api/domain/reserve", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: info.name, owner: address }) });
      const data = await apiJson<{ tx?: string; priceSol?: number; error?: string }>(res);
      if (data.error || !data.tx) throw new Error(data.error ?? "Couldn't reserve that name.");
      setBusy(`Approve the ${data.priceSol} SOL payment in your wallet…`);
      const [r] = await signAndSend([data.tx], () => setBusy("Confirming payment…"));
      if (!r || r.error) throw new Error(r?.error ?? "Payment failed.");
      setDone({ sig: r.signature, confirmed: r.confirmed });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="panel pad">
      <div className="tool-title">💠 .stonk names</div>
      <div className="tool-sub">A self-owned Solana name. Use it anywhere on this site (and in the bot) instead of pasting a wallet address.</div>
      <div className="row-inline">
        <input className="search" placeholder="yourname" value={name} onChange={(e) => setName(e.target.value.toLowerCase())} onKeyDown={(e) => e.key === "Enter" && lookup()} />
        <span className="faint">.stonk</span>
        <button className="primary-btn" disabled={!name.trim() || !!busy} onClick={lookup}>
          Search
        </button>
      </div>
      {info &&
        (info.registered ? (
          <div className="result-card">
            <b>{info.name}.stonk</b> is taken → <span className="mono">{info.owner}</span>
          </div>
        ) : info.available === false ? (
          <div className="result-card">
            <b>{info.name}.stonk</b> isn&rsquo;t available right now (it may be reserved).
          </div>
        ) : (
          <div className="result-card">
            <div>
              <b>{info.name}.stonk</b> is available{info.priceSol != null ? ` — ${info.priceSol} SOL` : ""}
            </div>
            {address ? (
              <button className="primary-btn" style={{ marginTop: 8 }} disabled={!!busy || !!done} onClick={register}>
                Register to {shortAddr(address)}
              </button>
            ) : (
              <div className="faint" style={{ marginTop: 6 }}>Connect a wallet to register it.</div>
            )}
          </div>
        ))}
      {busy && <div className="action-status">{busy}</div>}
      {error && <div className="action-status error">{error}</div>}
      {done && (
        <div className="action-status ok">
          ✅ Payment {done.confirmed ? "confirmed" : "sent"} <TxLink sig={done.sig} /> — {name}.stonk will point at your wallet within a couple of minutes.
        </div>
      )}
    </div>
  );
}

function TelegramCard() {
  return (
    <div className="panel pad span-2">
      <div className="tool-title">🤖 Stonked bot — alerts & premium</div>
      <div className="tool-sub">
        Get a Telegram ping the moment a token you watch is harvested and swapped. Use &ldquo;🔔 Alert me on Telegram&rdquo; on any token in the scanner to subscribe in one tap.
      </div>
      <ul className="perk-list">
        <li>Harvest + payout alerts for up to 10 tokens or wallets</li>
        <li>
          <b>Premium</b> ($10/mo in $STONKED): 100 watches, no harvest cooldown, auto-harvest on your tokens, per-token $ alert thresholds
        </li>
      </ul>
      <div className="row-inline">
        <TelegramLink className="primary-btn">Open the bot</TelegramLink>
        <TelegramLink payload="premium" className="theme-toggle">
          💎 Get premium
        </TelegramLink>
      </div>
    </div>
  );
}

export function ToolsView() {
  return (
    <div className="grid-2">
      <SnapshotCheck />
      <StonkNames />
      <PortfolioLookup />
      <TelegramCard />
    </div>
  );
}
