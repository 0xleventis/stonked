import { Connection, Keypair } from "@solana/web3.js";
import type { FeeEvent } from "./walletWatch";
import { executeBuy, executeSell } from "./trade";
import {
  openStrategyPosition,
  getStrategyPosition,
  closeStrategyPosition,
  listOpenStrategyPositions,
  addStrategyRealizedPnl,
  getStrategyRealizedPnl,
  isStrategyDisabled,
  setStrategyDisabled,
  tryStartStrategyLock,
  type StrategyPosition,
} from "./store";
import { sendTelegramMessage } from "./telegram";

// Real capital, no confirmed predictive edge — pollOnce() only ever detects harvest/withdraw events AFTER
// they've already happened (2-minute cron polling on-chain history, no mempool/websocket access, no
// "imminent distribution" signal anywhere in stonk.fun's own API). This module knowingly trades on that
// unvalidated theory anyway, per an explicit decision to run it live rather than validate it first. The
// circuit breaker and /strategy reporting command exist so the experiment can be watched and killed, not
// because that decision is being second-guessed here.

const STRATEGY_BUY_LAMPORTS = Number(process.env.STRATEGY_BUY_SOL_LAMPORTS ?? 10_000_000); // 0.01 SOL default
const STRATEGY_MAX_HOLD_SECONDS = Number(process.env.STRATEGY_MAX_HOLD_SECONDS ?? 600); // 10 min default
const STRATEGY_STOP_LOSS_SOL = Number(process.env.STRATEGY_STOP_LOSS_SOL ?? -0.2); // halt after 0.2 SOL cumulative loss, by default

function loadStrategyKeypairFromEnv(): Keypair {
  const raw = process.env.STRATEGY_KEYPAIR_JSON;
  if (!raw) throw new Error("STRATEGY_KEYPAIR_JSON not set.");
  const arr = JSON.parse(raw) as number[];
  return Keypair.fromSecretKey(Uint8Array.from(arr));
}

function connection(): Connection {
  return new Connection(process.env.SOLANA_RPC_URL ?? "https://api.mainnet-beta.solana.com", "confirmed");
}

async function notifyOwner(text: string): Promise<void> {
  const ownerChat = process.env.TELEGRAM_CHAT_ID;
  if (!ownerChat) return;
  await sendTelegramMessage(text, ownerChat).catch(() => {});
}

/** Buys a small fixed position the moment a harvest event fires for a mint — the trigger is "fees just
 * got swept into the mint's reserve", betting a withdraw+swap follows soon. Skips entirely if the circuit
 * breaker has tripped, or if this mint already has an open position (no averaging in). */
export async function onHarvestDetected(event: FeeEvent): Promise<void> {
  if (await isStrategyDisabled()) return;
  if (await getStrategyPosition(event.mint)) return;
  // Only one mint gets to trade the shared strategy wallet per lock window — see the lock's own comment
  // in store.ts for why this matters (concurrent buys from pollOnce's mapWithConcurrency otherwise race
  // for the same balance). Losing this race just means waiting for the next poll cycle, not an error.
  if (!(await tryStartStrategyLock())) return;

  let payer: Keypair;
  try {
    payer = loadStrategyKeypairFromEnv();
  } catch (err) {
    console.error("strategy: cannot load keypair, skipping buy:", err instanceof Error ? err.message : err);
    return;
  }

  const result = await executeBuy(connection(), payer, event.mint, STRATEGY_BUY_LAMPORTS);
  if (result.error || !result.outAmountRaw) {
    console.error(`strategy: buy failed for ${event.mint}:`, result.error);
    return;
  }

  const position: StrategyPosition = {
    mint: event.mint,
    entryLamports: STRATEGY_BUY_LAMPORTS,
    entryOutRaw: result.outAmountRaw,
    openedAt: new Date().toISOString(),
  };
  await openStrategyPosition(event.mint, position);
  await notifyOwner(`🎯 Strategy: bought ${event.mint} on harvest signal (${STRATEGY_BUY_LAMPORTS / 1e9} SOL). tx: https://solscan.io/tx/${result.signature}`);
}

async function closePosition(mint: string, reason: string): Promise<void> {
  const position = await getStrategyPosition(mint);
  if (!position) return;
  // Same shared-wallet lock as onHarvestDetected — a sell only spends fee lamports, not the buy principal,
  // but a wallet running low after several open positions can still race on those. Losing the race here
  // just retries next cycle (checkMaxHoldTimeouts / the next withdraw poll), not lost funds.
  if (!(await tryStartStrategyLock())) return;

  let payer: Keypair;
  try {
    payer = loadStrategyKeypairFromEnv();
  } catch (err) {
    console.error("strategy: cannot load keypair, skipping sell:", err instanceof Error ? err.message : err);
    return;
  }

  const result = await executeSell(connection(), payer, mint, position.entryOutRaw);
  // Position is cleared either way — a stuck "open" record that re-attempts every single poll cycle on a
  // failed sell is worse than one that gets recovered by hand after the owner is alerted below.
  await closeStrategyPosition(mint);

  if (result.error || !result.outAmountRaw) {
    console.error(`strategy: sell failed for ${mint} (${reason}):`, result.error);
    await notifyOwner(`⚠️ Strategy: sell FAILED for <code>${mint}</code> (${reason}) — position cleared but funds may still be held. Check manually. Error: ${result.error}`);
    return;
  }

  const exitLamports = Number(result.outAmountRaw);
  const pnlSol = (exitLamports - position.entryLamports) / 1e9;
  // No SOL/USD price feed exists in this project yet, so P&L is tracked in SOL terms rather than a USD
  // figure that would just be a guess.
  const cumulativePnlSol = await addStrategyRealizedPnl(pnlSol);
  await notifyOwner(
    `${pnlSol >= 0 ? "✅" : "🔴"} Strategy: sold <code>${mint}</code> (${reason}). Trade P&L: ${pnlSol.toFixed(4)} SOL. Cumulative: ${cumulativePnlSol.toFixed(4)} SOL. tx: https://solscan.io/tx/${result.signature}`
  );

  if (cumulativePnlSol <= STRATEGY_STOP_LOSS_SOL) {
    await setStrategyDisabled(true);
    await notifyOwner(`🛑 Strategy circuit breaker tripped (cumulative P&L ${cumulativePnlSol.toFixed(4)} SOL <= ${STRATEGY_STOP_LOSS_SOL} SOL). Buys halted — /strategy resume to re-enable.`);
  }
}

/** Sells immediately when a withdraw+swap is detected for a mint with an open position — the theorized
 * exit point, since the swap that would move price has just happened. */
export async function onWithdrawDetected(event: FeeEvent): Promise<void> {
  await closePosition(event.mint, "withdraw detected");
}

/** Safety exit for positions where a withdraw never came within STRATEGY_MAX_HOLD_SECONDS — pooled
 * minDistributionUsd thresholds mean fees can sit uncollected for a long time. Call once per poll cycle. */
export async function checkMaxHoldTimeouts(): Promise<void> {
  const openMints = await listOpenStrategyPositions();
  for (const mint of openMints) {
    const position = await getStrategyPosition(mint);
    if (!position) continue;
    const ageSeconds = (Date.now() - new Date(position.openedAt).getTime()) / 1000;
    if (ageSeconds > STRATEGY_MAX_HOLD_SECONDS) await closePosition(mint, "max hold timeout");
  }
}

export interface StrategyReport {
  disabled: boolean;
  cumulativePnlSol: number;
  openPositions: StrategyPosition[];
}

export async function getStrategyReport(): Promise<StrategyReport> {
  const [disabled, cumulativePnlSol, openMints] = await Promise.all([isStrategyDisabled(), getStrategyRealizedPnl(), listOpenStrategyPositions()]);
  const openPositions = (await Promise.all(openMints.map((m) => getStrategyPosition(m)))).filter((p): p is StrategyPosition => p !== null);
  return { disabled, cumulativePnlSol, openPositions };
}

export function formatStrategyReport(report: StrategyReport): string {
  const lines = [
    `Strategy: <b>${report.disabled ? "DISABLED (circuit breaker)" : "active"}</b>`,
    `Cumulative realized P&L: ${report.cumulativePnlSol.toFixed(4)} SOL`,
    `Open positions: ${report.openPositions.length}`,
  ];
  for (const p of report.openPositions) lines.push(`  <code>${p.mint}</code> — opened ${p.openedAt}`);
  return lines.join("\n");
}

export async function pauseStrategy(): Promise<void> {
  await setStrategyDisabled(true);
}

export async function resumeStrategy(): Promise<void> {
  await setStrategyDisabled(false);
}
