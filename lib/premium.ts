import { fetchIncomingTokenTransfers, getMintDecimals } from "./solana";
import { getJupiterQuote } from "./jupiter";
import { STONKED_MINT } from "./stonkedAnnouncement";
import {
  activatePremium,
  setPremiumInvoice,
  getPremiumInvoice,
  clearPremiumInvoice,
  listPendingPremiumInvoiceChats,
} from "./store";
import { sendTelegramMessage } from "./telegram";

const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const PREMIUM_USD_PRICE = 10;
// Small raw-unit jitter added to every invoice's required amount so the payment watcher can tell WHICH
// chat paid by exact amount alone, without ever asking anyone to link a sending wallet first. Collision
// only matters if two invoices land on the exact same jittered amount while both are still pending
// (10-minute window) — fine at this project's real-world volume, not a promise this scales to thousands
// of simultaneous purchases.
const JITTER_MAX_RAW = 500;

function requireTreasuryWallet(): string {
  const w = process.env.PREMIUM_TREASURY_WALLET;
  if (!w) throw new Error("PREMIUM_TREASURY_WALLET not set.");
  return w;
}

/** Quotes $10 in $STONKED via Jupiter (USDC -> STONKED) and returns the exact raw amount to send, with a
 * tiny random jitter baked in — never a hardcoded token amount, since STONKED's USD price moves. Working
 * in raw base units end-to-end means this never needs to know STONKED's decimals at all. */
export async function startPremiumPurchase(
  chatId: string
): Promise<{ treasuryAddress: string; requiredRawAmount: string; requiredUiAmount: string; expiresInMinutes: number }> {
  const treasuryAddress = requireTreasuryWallet();
  const usdcRaw = PREMIUM_USD_PRICE * 1_000_000; // USDC has 6 decimals, always — no guessing needed here
  const [quote, decimals] = await Promise.all([
    getJupiterQuote({ inputMint: USDC_MINT, outputMint: STONKED_MINT, amountRaw: usdcRaw, slippageBps: 100 }),
    getMintDecimals(STONKED_MINT),
  ]);

  const baseRaw = BigInt(quote.outAmount);
  const jitterRaw = BigInt(Math.floor(Math.random() * JITTER_MAX_RAW));
  const requiredRawAmount = (baseRaw + jitterRaw).toString();
  // Display-only conversion so a human can actually type this into a wallet — the match in
  // checkAndConfirmPremiumPayments below always compares raw amounts, never this rounded figure.
  const requiredUiAmount = (Number(requiredRawAmount) / 10 ** decimals).toFixed(decimals);

  await setPremiumInvoice(chatId, { requiredRawAmount, createdAt: new Date().toISOString() });
  return { treasuryAddress, requiredRawAmount, requiredUiAmount, expiresInMinutes: 10 };
}

/** Polls the treasury wallet's recent incoming $STONKED transfers and matches each one to a pending
 * invoice by exact raw amount — called from the watch-premium cron. Returns how many chats were
 * activated this cycle. */
export async function checkAndConfirmPremiumPayments(): Promise<number> {
  const treasuryAddress = requireTreasuryWallet();
  const pendingChats = await listPendingPremiumInvoiceChats();
  if (pendingChats.length === 0) return 0;

  const transfers = await fetchIncomingTokenTransfers(treasuryAddress, STONKED_MINT, 30);
  if (transfers.length === 0) return 0;

  let confirmed = 0;
  for (const chatId of pendingChats) {
    const invoice = await getPremiumInvoice(chatId);
    if (!invoice) {
      await clearPremiumInvoice(chatId); // expired since it was added to the pending set
      continue;
    }
    const match = transfers.find((t) => t.amountRaw === invoice.requiredRawAmount);
    if (!match) continue;

    await activatePremium(chatId);
    await clearPremiumInvoice(chatId);
    confirmed++;
    await sendTelegramMessage(
      "✅ Premium activated for 30 days — no harvest cooldown, a 100-item watch limit, and auto-harvest on your subscribed tokens. Thanks for supporting the bot!",
      chatId
    ).catch(() => {});
  }
  return confirmed;
}
