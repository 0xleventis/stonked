import { getWalletHoldings } from "./solana";
import { fetchRewards, fetchPoolByMint } from "./stonkfunApi";
import { mapWithConcurrency } from "./concurrency";

export interface PortfolioEntry {
  mint: string;
  name: string;
  symbol: string;
  quoteSymbol: string; // what it pays out in — the "which stock just paid" part
  balance: number;
  lastPayoutAt: string | null;
  payoutCount: number;
  pendingTaxUsd: number;
  pendingUsd: number; // "awaiting delivery" — already harvested+swapped, not yet paid out
}

/** For a wallet holding potentially 100+ tokens, works out which of them are actual stonk.fun reward
 * launches and what each one's payout state looks like — the direct answer to "which of my 100+ tokens
 * just paid me, and in what". Bounded concurrency since this can mean 100+ parallel-ish lookups; non-
 * reward-launch and dust/quote-asset holdings are silently dropped, not shown as noise. */
export async function getPortfolioSummary(wallet: string): Promise<PortfolioEntry[]> {
  const holdings = await getWalletHoldings(wallet);
  const results = await mapWithConcurrency(holdings, 10, async (h): Promise<PortfolioEntry | null> => {
    const rewards = await fetchRewards(h.mint).catch(() => undefined);
    if (!rewards) return null;
    const pool = await fetchPoolByMint(h.mint).catch(() => undefined);
    return {
      mint: h.mint,
      name: pool?.name ?? h.mint,
      symbol: pool?.symbol ?? "?",
      quoteSymbol: rewards.quoteSymbol,
      balance: h.amount,
      lastPayoutAt: rewards.lastPayoutAt,
      payoutCount: rewards.payoutCount,
      pendingTaxUsd: rewards.pendingTaxUsd,
      pendingUsd: rewards.pendingUsd,
    };
  });

  return results
    .filter((r): r is PortfolioEntry => r !== null)
    .sort((a, b) => {
      // Most-recently-paid first (what the "which one just paid me" question actually wants); tokens
      // that have never paid out sort after every token that has, ordered among themselves by pending
      // value so the ones closest to a real payout show up before pure dust.
      const at = a.lastPayoutAt ? new Date(a.lastPayoutAt).getTime() : -1;
      const bt = b.lastPayoutAt ? new Date(b.lastPayoutAt).getTime() : -1;
      if (at !== bt) return bt - at;
      return b.pendingTaxUsd + b.pendingUsd - (a.pendingTaxUsd + a.pendingUsd);
    });
}

function agoStr(iso: string): string {
  const mins = (Date.now() - new Date(iso).getTime()) / 60000;
  if (mins < 60) return `${Math.round(mins)}m ago`;
  const hours = mins / 60;
  if (hours < 48) return `${hours.toFixed(1)}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

const MAX_ROWS_SHOWN = 30;

export function formatPortfolio(wallet: string, entries: PortfolioEntry[]): string {
  if (entries.length === 0) {
    return `<code>${wallet}</code>\n\nNo stonkfun reward-launch tokens found in this wallet's holdings.`;
  }

  const paid = entries.filter((e) => e.lastPayoutAt);
  const neverPaid = entries.filter((e) => !e.lastPayoutAt);

  const lines = [`<code>${wallet}</code>`, `${entries.length} reward-launch token(s) held — ${paid.length} have paid out at least once`, ""];

  const shown = entries.slice(0, MAX_ROWS_SHOWN);
  for (const e of shown) {
    const status = e.lastPayoutAt ? `paid ${agoStr(e.lastPayoutAt)}` : "never paid";
    const pending = e.pendingTaxUsd + e.pendingUsd;
    lines.push(`• <b>${e.symbol}</b> → ${e.quoteSymbol} — ${status}${pending >= 1 ? ` · $${pending.toFixed(2)} pending` : ""}`);
  }

  if (entries.length > MAX_ROWS_SHOWN) {
    lines.push("", `…and ${entries.length - MAX_ROWS_SHOWN} more (showing the ${MAX_ROWS_SHOWN} most relevant).`);
  }
  if (neverPaid.length > 0 && shown.some((e) => e.lastPayoutAt)) {
    lines.push("", `${neverPaid.length} token(s) shown/hidden above have never paid out.`);
  }

  return lines.join("\n");
}
