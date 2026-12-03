import { NextRequest, NextResponse } from "next/server";
import { Connection, LAMPORTS_PER_SOL } from "@solana/web3.js";
import { sendTelegramMessage, sendTelegramMessageWithKeyboard, answerTelegramCallbackQuery, type InlineKeyboardButton } from "../../../../lib/telegram";
import { subscribeAddress, unsubscribeAddress, describeSubscriptions, BASE58_ADDRESS_RE } from "../../../../lib/subscribe";
import {
  MAX_SUBSCRIPTIONS_PER_CHAT,
  MAX_SUBSCRIPTIONS_PER_CHAT_PREMIUM,
  getChatFlow,
  setChatFlow,
  clearChatFlow,
  recordKnownChat,
  tryStartHarvestCooldown,
  isHarvestPaused,
  setHarvestPaused,
  tryStartTradeLock,
  isPremium,
  setSubscriptionThreshold,
} from "../../../../lib/store";
import { checkSnapshotInclusion, formatSnapshotCheck } from "../../../../lib/checkSnapshot";
import { sendStonkedWelcome } from "../../../../lib/stonkedAnnouncement";
import { harvestMintLive, loadCrankKeypairFromEnv } from "../../../../lib/harvest";
import { getPortfolioSummary, formatPortfolio } from "../../../../lib/portfolio";
import { broadcastToAllUsers } from "../../../../lib/broadcast";
import { getBotUsersReport, formatBotUsersReport, getBotUserDetail } from "../../../../lib/botUsers";
import { getOrCreateDepositWallet, getDepositWalletAddress, exportDepositWalletSecretKey } from "../../../../lib/depositWallet";
import { executeBuy, executeSell, executeWithdrawSol } from "../../../../lib/trade";
import { getSolBalanceLamports, getWalletHoldings, getTokenAccountRawBalance } from "../../../../lib/solana";
import { startPremiumPurchase } from "../../../../lib/premium";
import { getStrategyReport, formatStrategyReport, pauseStrategy, resumeStrategy } from "../../../../lib/strategy";
import { parseIntent, intentParsingConfigured, type ParsedIntent } from "../../../../lib/intentParser";
import { resolveWalletOrDomain, resolveStonkName, checkStonkName, reserveStonkName } from "../../../../lib/stonkNamesClient";

const DOMAIN_NAME_RE = /^[a-z0-9-]{1,32}$/;

/** Formats a resolved intent back into the exact same command syntax a typed message would use — the
 * point is that whatever comes out of this then goes through handleMessage's normal parsing/validation
 * again (BASE58_ADDRESS_RE, Number.isFinite, etc.), so the LLM's output is never trusted directly, only
 * ever turned into plain text a real command handler re-checks from scratch. Anything not fully resolved
 * degrades to that command's own bare-entry behavior (same guided-flow prompt a bare `/buy` etc. gives),
 * never a guess. Returns null for "none"/unmappable, which falls through to HELP_TEXT. */
function intentToCommandText(intent: ParsedIntent): string | null {
  switch (intent.action) {
    case "buy":
      return intent.mint && intent.solAmount ? `/buy ${intent.mint} ${intent.solAmount}` : "/buy";
    case "sell":
      return intent.mint && intent.sellAmountOrPercent ? `/sell ${intent.mint} ${intent.sellAmountOrPercent}` : "/sell";
    case "withdraw":
      return intent.destination && intent.solAmount ? `/withdraw ${intent.destination} ${intent.solAmount}` : "/withdraw";
    case "portfolio":
      return "/portfolio";
    case "balance":
      return "/balance";
    case "deposit":
      return "/deposit";
    case "premium":
      return "/premium";
    case "check":
      return "/check";
    case "list":
      return "/list";
    case "remove":
      return intent.mint ? `/remove ${intent.mint}` : null;
    case "export":
      return "/export";
    default:
      return null;
  }
}

function rpcConnection(): Connection {
  return new Connection(process.env.SOLANA_RPC_URL ?? "https://api.mainnet-beta.solana.com", "confirmed");
}

// Telegram calls this on every message sent to the bot, once registered via setWebhook (see
// scripts/setupTelegramWebhook.ts). Guarded by the same secret-token mechanism Telegram's own docs
// describe: setWebhook is called with `secret_token`, and Telegram echoes it back on every request as
// this header — anyone else POSTing here without knowing the secret gets rejected before touching Redis.
interface TelegramUpdate {
  message?: {
    chat: { id: number };
    text?: string;
  };
  callback_query?: {
    id: string;
    data?: string;
    message?: { chat: { id: number } };
  };
}

// Inline button grid attached to /start, /help, and /menu — every button just triggers the equivalent
// slash command through the exact same handleMessage path a typed command would, so there's no second
// copy of any command's logic to keep in sync (see handleCallbackQuery below). Only real, working
// commands get a button — no placeholders for features this bot doesn't have.
const MENU_COMMANDS: Record<string, string> = {
  deposit: "/deposit",
  balance: "/balance",
  buy: "/buy",
  sell: "/sell",
  withdraw: "/withdraw",
  portfolio: "/portfolio",
  check: "/check",
  list: "/list",
  premium: "/premium",
};

const MAIN_MENU_KEYBOARD: InlineKeyboardButton[][] = [
  [
    { text: "💳 Deposit", callback_data: "deposit" },
    { text: "💰 Balance", callback_data: "balance" },
  ],
  [
    { text: "🟢 Buy", callback_data: "buy" },
    { text: "🔴 Sell", callback_data: "sell" },
  ],
  [
    { text: "↩️ Withdraw", callback_data: "withdraw" },
    { text: "📄 Portfolio", callback_data: "portfolio" },
  ],
  [
    { text: "🔍 Check", callback_data: "check" },
    { text: "📋 List", callback_data: "list" },
  ],
  [{ text: "⭐ Premium", callback_data: "premium" }],
];

const HELP_TEXT = [
  "Paste a wallet address or a reward-launch token mint and I'll alert you here the moment stonkfun's own wallet harvests and swaps its withheld tax.",
  "",
  "/check &lt;wallet&gt; &lt;mint&gt; — was that wallet included in a token's most recent harvest? (walks you through it step by step)",
  "/portfolio — your bot wallet's payout summary, or /portfolio &lt;address&gt; for someone else's",
  "/harvest &lt;mint&gt; — trigger a harvest yourself, right now",
  "/list — see what you're watching",
  "/remove &lt;address&gt; — stop watching something",
  "",
  "<b>Trading</b> (uses a bot-custodied deposit wallet — only send what you're OK trading with):",
  "/deposit — get your trading address",
  "/balance — your SOL + token balances",
  "/buy &lt;mint&gt; &lt;sol_amount&gt; — buy a token",
  "/sell &lt;mint&gt; &lt;amount|percent%&gt; — sell a token",
  "/withdraw &lt;destination&gt; &lt;sol_amount&gt; — pull SOL back out",
  "/export — reveal your wallet's private key, to use it outside the bot too",
  "",
  "<b>.stonk domains</b> — a real, self-owned Solana name service:",
  "/domain &lt;name&gt; — look up who owns name.stonk (free)",
  "/register &lt;name&gt; — register name.stonk to your bot wallet",
  "",
  "/premium — remove the harvest cooldown, raise your watch limit, and get auto-harvest ($10/month in $STONKED)",
  "/cancel — bail out of whatever step you're on",
  `Limit: ${MAX_SUBSCRIPTIONS_PER_CHAT} addresses per chat (${MAX_SUBSCRIPTIONS_PER_CHAT_PREMIUM} with /premium).`,
].join("\n");

export async function POST(req: NextRequest) {
  const secret = process.env.TELEGRAM_WEBHOOK_SECRET;
  if (secret) {
    const provided = req.headers.get("x-telegram-bot-api-secret-token");
    if (provided !== secret) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const update = (await req.json()) as TelegramUpdate;

  // Same never-let-it-500 reasoning applies to button presses as to text messages below.
  if (update.callback_query) {
    try {
      await handleCallbackQuery(update.callback_query);
    } catch (err) {
      console.error(`webhook: unhandled callback_query error:`, err instanceof Error ? err.message : err);
    }
    return NextResponse.json({ ok: true });
  }

  const chatId = update.message?.chat.id;
  const text = update.message?.text?.trim();
  if (!chatId || !text) return NextResponse.json({ ok: true }); // nothing to act on (edited message, sticker, etc.)

  const chatIdStr = String(chatId);

  // Everything below can throw for reasons that have nothing to do with our own logic being broken —
  // most commonly Telegram rejecting a reply because the user blocked the bot or deleted their account
  // ("chat not found"), confirmed live. Any of those escaping uncaught would 500 this whole request,
  // which makes Telegram re-deliver the same update (risking duplicate side effects like a second
  // harvest) and is pure noise for every OTHER chat's messages in the meantime. Telegram only cares that
  // we acknowledge receipt — whether our own reply succeeded is a separate concern.
  try {
    await handleMessage(chatIdStr, text);
  } catch (err) {
    console.error(`webhook: unhandled error for chat ${chatIdStr}:`, err instanceof Error ? err.message : err);
  }

  return NextResponse.json({ ok: true });
}

async function handleCallbackQuery(callbackQuery: NonNullable<TelegramUpdate["callback_query"]>): Promise<void> {
  await answerTelegramCallbackQuery(callbackQuery.id); // stop the button's loading spinner regardless of what follows
  const chatId = callbackQuery.message?.chat.id;
  const data = callbackQuery.data;
  if (!chatId || !data) return;

  const chatIdStr = String(chatId);

  // Handled separately from MENU_COMMANDS: this is a confirmation step for /export, not a command re-fire.
  if (data === "export_confirm") {
    const secretKey = await exportDepositWalletSecretKey(chatIdStr);
    if (!secretKey) {
      await sendTelegramMessage("No deposit wallet found.", chatIdStr);
    } else {
      await sendTelegramMessage(
        [
          `<code>${secretKey}</code>`,
          "",
          "That's your private key (base58) — paste it into Phantom/Solflare/Backpack's \"import wallet\" to access this wallet outside the bot. Delete this message once you've saved it somewhere safe.",
        ].join("\n"),
        chatIdStr
      );
    }
    return;
  }

  const command = MENU_COMMANDS[data];
  if (!command) return; // unrecognized/stale button — nothing to do

  // Routes through the exact same path a typed command takes, so every button's actual behavior (including
  // guided flows for buy/sell/withdraw/check/portfolio) is defined in exactly one place.
  await handleMessage(chatIdStr, command);
}

async function handleMessage(chatIdStr: string, text: string): Promise<void> {
  const isNewChat = await recordKnownChat(chatIdStr);
  if (isNewChat) await sendStonkedWelcome(chatIdStr); // never throws — a failed welcome shouldn't block their actual message below

  // Deep links from the website (t.me/<bot>?start=<payload>) arrive as "/start <payload>". A mint/wallet
  // payload is the website's "Alert me on Telegram" button: treat it exactly as if they'd pasted that
  // address (which subscribes them). "premium" is the website's premium button. Anything else just shows
  // the normal menu. Clears any half-finished guided flow first, since tapping a link is a fresh intent.
  if (text.startsWith("/start ")) {
    const payload = text.slice("/start ".length).trim();
    await clearChatFlow(chatIdStr);
    if (payload === "premium") return handleMessage(chatIdStr, "/premium");
    if (BASE58_ADDRESS_RE.test(payload)) return handleMessage(chatIdStr, payload);
    return handleMessage(chatIdStr, "/start");
  }

  // An in-progress guided flow takes priority over normal command parsing — whatever the user just sent
  // is the answer to the question the bot's last message asked, not a fresh command.
  const flow = text === "/cancel" ? null : await getChatFlow(chatIdStr);

  if (text === "/cancel") {
    await clearChatFlow(chatIdStr);
    await sendTelegramMessage("Cancelled.", chatIdStr);
  } else if (flow?.type === "check" && flow.step === "wallet") {
    const resolved = await resolveWalletOrDomain(text);
    if (!resolved) {
      await sendTelegramMessage("That doesn't look like a valid address or registered .stonk domain. Send the wallet address to check, or /cancel.", chatIdStr);
    } else {
      await setChatFlow(chatIdStr, { type: "check", step: "mint", wallet: resolved });
      await sendTelegramMessage("Got it. Now send me the token mint address you want to check.", chatIdStr);
    }
  } else if (flow?.type === "check" && flow.step === "mint") {
    if (!BASE58_ADDRESS_RE.test(text)) {
      await sendTelegramMessage("That doesn't look like a valid Solana address. Send the token mint, or /cancel.", chatIdStr);
    } else {
      await clearChatFlow(chatIdStr);
      const result = await checkSnapshotInclusion(flow.wallet!, text);
      await sendTelegramMessage(formatSnapshotCheck(flow.wallet!, text, result), chatIdStr);
    }
  } else if (flow?.type === "portfolio" && flow.step === "wallet") {
    const resolved = await resolveWalletOrDomain(text);
    if (!resolved) {
      await sendTelegramMessage("That doesn't look like a valid address or registered .stonk domain. Send the wallet address, or /cancel.", chatIdStr);
    } else {
      await clearChatFlow(chatIdStr);
      await sendTelegramMessage("⏳ Checking your holdings — this can take a moment for a large wallet...", chatIdStr);
      const entries = await getPortfolioSummary(resolved);
      await sendTelegramMessage(formatPortfolio(resolved, entries), chatIdStr);
    }
  } else if (flow?.type === "buy" && flow.step === "mint") {
    if (!BASE58_ADDRESS_RE.test(text)) {
      await sendTelegramMessage("That doesn't look like a valid token mint. Send the mint address, or /cancel.", chatIdStr);
    } else {
      await setChatFlow(chatIdStr, { type: "buy", step: "amount", mint: text });
      await sendTelegramMessage("How much SOL do you want to spend?", chatIdStr);
    }
  } else if (flow?.type === "buy" && flow.step === "amount") {
    const solAmount = Number(text);
    if (!Number.isFinite(solAmount) || solAmount <= 0) {
      await sendTelegramMessage("Send a positive number of SOL, or /cancel.", chatIdStr);
    } else {
      await clearChatFlow(chatIdStr);
      await runBuy(chatIdStr, flow.mint!, solAmount);
    }
  } else if (flow?.type === "sell" && flow.step === "mint") {
    if (!BASE58_ADDRESS_RE.test(text)) {
      await sendTelegramMessage("That doesn't look like a valid token mint. Send the mint address, or /cancel.", chatIdStr);
    } else {
      await setChatFlow(chatIdStr, { type: "sell", step: "amount", mint: text });
      await sendTelegramMessage("How much do you want to sell? A raw amount, or a percent like 50%.", chatIdStr);
    }
  } else if (flow?.type === "sell" && flow.step === "amount") {
    await clearChatFlow(chatIdStr);
    await runSell(chatIdStr, flow.mint!, text);
  } else if (flow?.type === "withdraw" && flow.step === "destination") {
    const resolved = await resolveWalletOrDomain(text);
    if (!resolved) {
      await sendTelegramMessage("That doesn't look like a valid address or registered .stonk domain. Send the destination address, or /cancel.", chatIdStr);
    } else {
      await setChatFlow(chatIdStr, { type: "withdraw", step: "amount", destination: resolved });
      await sendTelegramMessage("How much SOL do you want to withdraw?", chatIdStr);
    }
  } else if (flow?.type === "withdraw" && flow.step === "amount") {
    const solAmount = Number(text);
    if (!Number.isFinite(solAmount) || solAmount <= 0) {
      await sendTelegramMessage("Send a positive number of SOL, or /cancel.", chatIdStr);
    } else {
      await clearChatFlow(chatIdStr);
      await runWithdraw(chatIdStr, flow.destination!, solAmount);
    }
  } else if (text === "/start" || text === "/help" || text === "/menu") {
    await sendTelegramMessageWithKeyboard(HELP_TEXT, chatIdStr, MAIN_MENU_KEYBOARD);
  } else if (text === "/list") {
    await sendTelegramMessage(await describeSubscriptions(chatIdStr), chatIdStr);
  } else if (text.startsWith("/portfolio")) {
    const arg = text.slice("/portfolio".length).trim();
    // No address given -> default to the caller's OWN bot wallet, if they have one. /portfolio <address>
    // (or <name.stonk>) still works for looking up anyone else's, same as before.
    const wallet = arg ? await resolveWalletOrDomain(arg) : await getDepositWalletAddress(chatIdStr);
    if (wallet) {
      await sendTelegramMessage("⏳ Checking your holdings — this can take a moment for a large wallet...", chatIdStr);
      const entries = await getPortfolioSummary(wallet);
      await sendTelegramMessage(formatPortfolio(wallet, entries), chatIdStr);
    } else {
      await setChatFlow(chatIdStr, { type: "portfolio", step: "wallet" });
      await sendTelegramMessage(
        "You don't have a bot wallet yet (run /deposit to get one) — send me the wallet address you want a payout summary for instead.",
        chatIdStr
      );
    }
  } else if (text === "/export") {
    const address = await getDepositWalletAddress(chatIdStr);
    if (!address) {
      await sendTelegramMessage("You don't have a deposit wallet yet — run /deposit to create one first.", chatIdStr);
    } else {
      await sendTelegramMessageWithKeyboard(
        "⚠️ This reveals your trading wallet's private key — anyone who sees it can take everything in that wallet. Only continue if you're somewhere private.",
        chatIdStr,
        [[{ text: "Yes, show my private key", callback_data: "export_confirm" }]]
      );
    }
  } else if (text.startsWith("/check")) {
    // Still works as a one-shot for anyone who wants to skip the back-and-forth.
    const parts = text.slice("/check".length).trim().split(/\s+/).filter(Boolean);
    const checkResolvedWallet = parts.length === 2 ? await resolveWalletOrDomain(parts[0]!) : null;
    if (checkResolvedWallet && parts.length === 2 && BASE58_ADDRESS_RE.test(parts[1]!)) {
      const mint = parts[1]!;
      const result = await checkSnapshotInclusion(checkResolvedWallet, mint);
      await sendTelegramMessage(formatSnapshotCheck(checkResolvedWallet, mint, result), chatIdStr);
    } else {
      await setChatFlow(chatIdStr, { type: "check", step: "wallet" });
      await sendTelegramMessage("Sure — send me the wallet address you want to check.", chatIdStr);
    }
  } else if (text.startsWith("/harvest")) {
    // Open to every bot user now — a real, direct spend from the shared crank wallet, so gated by a
    // per-chat cooldown (not authorization) to stop an accidental double-tap or a spam loop from burning
    // through its SOL. MAX_ACCOUNTS_PER_MINT-equivalent ceiling still applies inside harvestMintLive.
    const mint = text.slice("/harvest".length).trim();
    const isOwner = chatIdStr === process.env.TELEGRAM_CHAT_ID;
    if (isOwner && (mint === "pause" || mint === "resume")) {
      // Owner-only kill switch, same shape as /strategy pause|resume.
      await setHarvestPaused(mint === "pause");
      await sendTelegramMessage(mint === "pause" ? "Harvests paused — /harvest and auto-harvest are off until /harvest resume." : "Harvests resumed.", chatIdStr);
    } else if (!BASE58_ADDRESS_RE.test(mint)) {
      await sendTelegramMessage("Usage: /harvest &lt;mint&gt;", chatIdStr);
    } else if (await isHarvestPaused()) {
      await sendTelegramMessage("Harvesting is paused for now — check back soon.", chatIdStr);
    } else if (!(await isPremium(chatIdStr)) && !(await tryStartHarvestCooldown(chatIdStr))) {
      await sendTelegramMessage("Whoa, one at a time — try again in a few seconds. (No cooldown with /premium.)", chatIdStr);
    } else {
      await sendTelegramMessage(`⏳ Harvesting <code>${mint}</code>...`, chatIdStr);
      try {
        const connection = new Connection(process.env.SOLANA_RPC_URL ?? "https://api.mainnet-beta.solana.com", "confirmed");
        const payer = loadCrankKeypairFromEnv();
        const result = await harvestMintLive(connection, payer, mint);
        if (result.accountCount === 0) {
          await sendTelegramMessage(`Nothing to harvest — no Token-2022 accounts found for <code>${mint}</code>.`, chatIdStr);
        } else {
          const succeeded = result.batches.filter((b) => b.signature).length;
          const failed = result.batches.filter((b) => b.error).length;
          const lines = [
            `${failed === 0 ? "✅" : "⚠️"} Harvested <code>${mint}</code>`,
            `${result.accountCount} accounts, ${succeeded}/${result.batches.length} batch(es) succeeded`,
          ];
          if (failed > 0) lines.push(...result.batches.filter((b) => b.error).slice(0, 5).map((b) => `  batch ${b.batch}: ${b.error}`));
          const lastOk = [...result.batches].reverse().find((b) => b.signature);
          if (lastOk) lines.push(`tx: https://solscan.io/tx/${lastOk.signature}`);
          await sendTelegramMessage(lines.join("\n"), chatIdStr);
        }
      } catch (err) {
        await sendTelegramMessage(`❌ Harvest failed: ${err instanceof Error ? err.message : String(err)}`, chatIdStr);
      }
    }
  } else if (text === "/deposit") {
    const wallet = await getOrCreateDepositWallet(chatIdStr);
    const address = wallet.publicKey.toBase58();
    const lamports = await getSolBalanceLamports(address).catch(() => 0);
    await sendTelegramMessage(
      [
        "Your trading deposit address:",
        `<code>${address}</code>`,
        `Current balance: ${(lamports / LAMPORTS_PER_SOL).toFixed(4)} SOL`,
        "",
        "⚠️ This bot custodies this wallet — only deposit what you're comfortable trading with. /withdraw pulls SOL back out anytime.",
      ].join("\n"),
      chatIdStr
    );
  } else if (text === "/balance") {
    const address = await getDepositWalletAddress(chatIdStr);
    if (!address) {
      await sendTelegramMessage("You don't have a deposit wallet yet — run /deposit to create one.", chatIdStr);
    } else {
      const [lamports, holdings] = await Promise.all([getSolBalanceLamports(address).catch(() => 0), getWalletHoldings(address).catch(() => [])]);
      const lines = [`<code>${address}</code>`, `SOL: ${(lamports / LAMPORTS_PER_SOL).toFixed(4)}`];
      if (holdings.length > 0) {
        lines.push("", "<b>Tokens:</b>");
        for (const h of holdings) lines.push(`  <code>${h.mint}</code>: ${h.amount}`);
      }
      await sendTelegramMessage(lines.join("\n"), chatIdStr);
    }
  } else if (text.startsWith("/domain")) {
    // Free, read-only lookup against the Stonk Names service (github.com/0xleventis/stonk-names, its own
    // separate deployment) — no bot wallet or premium status needed, anyone can check any name.
    const rawName = text
      .slice("/domain".length)
      .trim()
      .toLowerCase()
      .replace(/\.stonk$/, "");
    if (!rawName) {
      await sendTelegramMessage("Usage: /domain &lt;name&gt; (without the .stonk)", chatIdStr);
    } else {
      const owner = await resolveStonkName(rawName);
      if (owner) {
        await sendTelegramMessage(`<code>${rawName}.stonk</code> → <code>${owner}</code>`, chatIdStr);
      } else {
        const check = await checkStonkName(rawName);
        const priceSol = check ? check.priceLamports / LAMPORTS_PER_SOL : "?";
        await sendTelegramMessage(`<code>${rawName}.stonk</code> isn't registered — available for ${priceSol} SOL at https://stonk-names.vercel.app`, chatIdStr);
      }
    }
  } else if (text.startsWith("/register")) {
    // Registers to the caller's OWN bot wallet (auto-created if they don't have one yet) — via the Stonk
    // Names service's public API, same backend its own website's buy flow uses.
    const rawName = text
      .slice("/register".length)
      .trim()
      .toLowerCase()
      .replace(/\.stonk$/, "");
    if (!rawName) {
      await sendTelegramMessage("Usage: /register &lt;name&gt; (without the .stonk) — registers it to your bot wallet.", chatIdStr);
    } else if (!DOMAIN_NAME_RE.test(rawName)) {
      await sendTelegramMessage("Names can only use lowercase letters, digits, and hyphens (1-32 characters).", chatIdStr);
    } else {
      try {
        const wallet = await getOrCreateDepositWallet(chatIdStr);
        const reservation = await reserveStonkName(rawName, wallet.publicKey.toBase58());
        const priceSol = reservation.requiredLamports / LAMPORTS_PER_SOL;
        await sendTelegramMessage(
          [
            `💠 Registering <code>${rawName}.stonk</code> to your bot wallet <code>${wallet.publicKey.toBase58()}</code>.`,
            `Send exactly <b>${priceSol} SOL</b> to:`,
            `<code>${reservation.treasuryAddress}</code>`,
            `The exact amount matters — it's how we match your payment. Check back with /domain ${rawName} in a couple minutes once it lands.`,
          ].join("\n"),
          chatIdStr
        );
      } catch (err) {
        await sendTelegramMessage(`❌ ${err instanceof Error ? err.message : String(err)}`, chatIdStr);
      }
    }
  } else if (text.startsWith("/buy")) {
    const parts = text.slice("/buy".length).trim().split(/\s+/).filter(Boolean);
    if (parts.length === 2 && BASE58_ADDRESS_RE.test(parts[0]!) && Number.isFinite(Number(parts[1]))) {
      await runBuy(chatIdStr, parts[0]!, Number(parts[1]));
    } else {
      await setChatFlow(chatIdStr, { type: "buy", step: "mint" });
      await sendTelegramMessage("Which token mint do you want to buy?", chatIdStr);
    }
  } else if (text.startsWith("/sell")) {
    const parts = text.slice("/sell".length).trim().split(/\s+/).filter(Boolean);
    if (parts.length === 2 && BASE58_ADDRESS_RE.test(parts[0]!)) {
      await runSell(chatIdStr, parts[0]!, parts[1]!);
    } else {
      await setChatFlow(chatIdStr, { type: "sell", step: "mint" });
      await sendTelegramMessage("Which token mint do you want to sell?", chatIdStr);
    }
  } else if (text.startsWith("/withdraw")) {
    const parts = text.slice("/withdraw".length).trim().split(/\s+/).filter(Boolean);
    const withdrawResolved = parts.length === 2 ? await resolveWalletOrDomain(parts[0]!) : null;
    if (withdrawResolved && parts.length === 2 && Number.isFinite(Number(parts[1]))) {
      await runWithdraw(chatIdStr, withdrawResolved, Number(parts[1]));
    } else {
      await setChatFlow(chatIdStr, { type: "withdraw", step: "destination" });
      await sendTelegramMessage("Where should I send it? Send the destination Solana address.", chatIdStr);
    }
  } else if (text === "/premium") {
    if (await isPremium(chatIdStr)) {
      await sendTelegramMessage("You already have premium active. ✅", chatIdStr);
    } else {
      try {
        const invoice = await startPremiumPurchase(chatIdStr);
        await sendTelegramMessage(
          [
            "💎 <b>Premium — $10/month in $STONKED</b>",
            `No harvest cooldown, a ${MAX_SUBSCRIPTIONS_PER_CHAT_PREMIUM}-item watch limit (up from ${MAX_SUBSCRIPTIONS_PER_CHAT}), and auto-harvest on your subscribed tokens.`,
            "",
            `Send exactly <b>${invoice.requiredUiAmount}</b> $STONKED to:`,
            `<code>${invoice.treasuryAddress}</code>`,
            `The exact amount matters — it's how I match your payment. This invoice expires in ${invoice.expiresInMinutes} minutes; run /premium again for a fresh one.`,
          ].join("\n"),
          chatIdStr
        );
      } catch (err) {
        await sendTelegramMessage(`❌ Couldn't start a premium purchase: ${err instanceof Error ? err.message : String(err)}`, chatIdStr);
      }
    }
  } else if (text.startsWith("/threshold")) {
    // Premium perk: only alert for a given subscription once its $ value crosses this — set per mint.
    if (!(await isPremium(chatIdStr))) {
      await sendTelegramMessage("Alert thresholds are a /premium perk.", chatIdStr);
    } else {
      const parts = text.slice("/threshold".length).trim().split(/\s+/).filter(Boolean);
      const usd = Number(parts[1]);
      if (parts.length !== 2 || !BASE58_ADDRESS_RE.test(parts[0]!) || !Number.isFinite(usd) || usd < 0) {
        await sendTelegramMessage("Usage: /threshold &lt;mint&gt; &lt;min_usd&gt;", chatIdStr);
      } else {
        await setSubscriptionThreshold(chatIdStr, parts[0]!, usd);
        await sendTelegramMessage(`Got it — you'll only be alerted for <code>${parts[0]}</code> once its value crosses $${usd}.`, chatIdStr);
      }
    }
  } else if (chatIdStr === process.env.TELEGRAM_CHAT_ID && text.startsWith("/strategy")) {
    // Owner-only, same reasoning as /broadcast: not in HELP_TEXT or the command menu.
    const arg = text.slice("/strategy".length).trim();
    if (arg === "pause") {
      await pauseStrategy();
      await sendTelegramMessage("Strategy paused — no new buys until /strategy resume.", chatIdStr);
    } else if (arg === "resume") {
      await resumeStrategy();
      await sendTelegramMessage("Strategy resumed.", chatIdStr);
    } else {
      await sendTelegramMessage(formatStrategyReport(await getStrategyReport()), chatIdStr);
    }
  } else if (chatIdStr === process.env.TELEGRAM_CHAT_ID && text.startsWith("/broadcast")) {
    // Owner-only, deliberately — same reasoning /harvest originally had before it opened up: this isn't
    // wired into HELP_TEXT or the command menu, and for anyone else this branch is skipped entirely, so
    // their "/broadcast ..." falls through to the generic address handler exactly as if it didn't exist.
    const message = text.slice("/broadcast".length).trim();
    if (!message) {
      await sendTelegramMessage("Usage: /broadcast &lt;message&gt;", chatIdStr);
    } else {
      await sendTelegramMessage("⏳ Broadcasting...", chatIdStr);
      const result = await broadcastToAllUsers(message);
      await sendTelegramMessage(`✅ Sent to ${result.sent}/${result.total} chat(s)${result.failed > 0 ? ` (${result.failed} failed)` : ""}.`, chatIdStr);
    }
  } else if (chatIdStr === process.env.TELEGRAM_CHAT_ID && text.startsWith("/users")) {
    // Owner-only for the same reason — not a secret worth hiding, just not ready to expose broadly yet.
    const arg = text.slice("/users".length).trim();
    if (!arg) {
      const report = await getBotUsersReport();
      await sendTelegramMessage(formatBotUsersReport(report), chatIdStr);
    } else {
      const detail = await getBotUserDetail(arg);
      const lines = [`<code>${arg}</code>`, ""];
      if (detail.tokens.length === 0 && detail.wallets.length === 0) {
        lines.push("Not subscribed to anything.");
      } else {
        if (detail.tokens.length > 0) lines.push("<b>Tokens:</b>", ...detail.tokens.map((m) => `  <code>${m}</code>`));
        if (detail.wallets.length > 0) lines.push("<b>Wallets:</b>", ...detail.wallets.map((w) => `  <code>${w}</code>`));
      }
      await sendTelegramMessage(lines.join("\n"), chatIdStr);
    }
  } else if (text.startsWith("/remove")) {
    const address = text.slice("/remove".length).trim();
    if (!address) {
      await sendTelegramMessage("Usage: /remove &lt;address&gt;", chatIdStr);
    } else {
      await unsubscribeAddress(address, chatIdStr);
      await sendTelegramMessage(`Stopped watching <code>${address}</code>.`, chatIdStr);
    }
  } else {
    const result = await subscribeAddress(text, chatIdStr);
    switch (result.kind) {
      case "token":
        await sendTelegramMessage(
          `✅ Watching <b>${result.name}</b> (${result.symbol})\n<code>${result.mint}</code>\nCurrent pending tax: $${result.pendingTaxUsd.toFixed(2)}`,
          chatIdStr
        );
        break;
      case "wallet":
        await sendTelegramMessage(
          `✅ Watching wallet <code>${result.wallet}</code>\nCurrently holding ${result.heldRewardMints} reward-launch token(s) — you'll be alerted for any of them.`,
          chatIdStr
        );
        break;
      case "limit-reached":
        await sendTelegramMessage(
          `You're already watching your max (${(await isPremium(chatIdStr)) ? MAX_SUBSCRIPTIONS_PER_CHAT_PREMIUM : MAX_SUBSCRIPTIONS_PER_CHAT}) addresses. Use /remove to free one up${(await isPremium(chatIdStr)) ? "" : ", or /premium to raise the limit"}.`,
          chatIdStr
        );
        break;
      case "not-a-reward-token-or-wallet":
        await sendTelegramMessage("That's a valid Solana address, but it's not a reward-launch token and doesn't look like an active wallet.", chatIdStr);
        break;
      case "not-an-address": {
        const intent = intentParsingConfigured()
          ? await parseIntent(text).catch((err) => {
              console.error("parseIntent failed, falling back to HELP_TEXT:", err instanceof Error ? err.message : err);
              return null;
            })
          : null;
        const synthetic = intent ? intentToCommandText(intent) : null;
        if (synthetic) await handleMessage(chatIdStr, synthetic);
        else await sendTelegramMessage(HELP_TEXT, chatIdStr);
        break;
      }
    }
  }
}

// --- Trading command bodies (/buy, /sell, /withdraw) — shared between the inline one-shot and guided-flow
// entry points above, so the actual trade-lock+execute+reply logic lives in exactly one place. ---

async function runBuy(chatIdStr: string, mint: string, solAmount: number): Promise<void> {
  if (!BASE58_ADDRESS_RE.test(mint)) {
    await sendTelegramMessage("That doesn't look like a valid token mint.", chatIdStr);
    return;
  }
  if (!(await tryStartTradeLock(chatIdStr))) {
    await sendTelegramMessage("Whoa, one at a time — try again in a few seconds.", chatIdStr);
    return;
  }
  await sendTelegramMessage(`⏳ Buying <code>${mint}</code> with ${solAmount} SOL...`, chatIdStr);
  try {
    const wallet = await getOrCreateDepositWallet(chatIdStr);
    const result = await executeBuy(rpcConnection(), wallet, mint, Math.round(solAmount * LAMPORTS_PER_SOL));
    if (result.error) {
      await sendTelegramMessage(`❌ Buy failed: ${result.error}`, chatIdStr);
    } else {
      await sendTelegramMessage(`✅ Bought <code>${mint}</code>.\ntx: https://solscan.io/tx/${result.signature}`, chatIdStr);
    }
  } catch (err) {
    await sendTelegramMessage(`❌ Buy failed: ${err instanceof Error ? err.message : String(err)}`, chatIdStr);
  }
}

async function runSell(chatIdStr: string, mint: string, amountArg: string): Promise<void> {
  if (!BASE58_ADDRESS_RE.test(mint)) {
    await sendTelegramMessage("That doesn't look like a valid token mint.", chatIdStr);
    return;
  }
  if (!(await tryStartTradeLock(chatIdStr))) {
    await sendTelegramMessage("Whoa, one at a time — try again in a few seconds.", chatIdStr);
    return;
  }
  try {
    const wallet = await getOrCreateDepositWallet(chatIdStr);
    const rawBalance = BigInt(await getTokenAccountRawBalance(wallet.publicKey.toBase58(), mint));

    let amountRaw: bigint;
    if (amountArg.endsWith("%")) {
      const pct = Number(amountArg.slice(0, -1));
      if (!Number.isFinite(pct) || pct <= 0 || pct > 100) {
        await sendTelegramMessage("Send a percent like 50%, or /cancel.", chatIdStr);
        return;
      }
      amountRaw = (rawBalance * BigInt(Math.round(pct * 100))) / 10000n;
    } else {
      const n = Number(amountArg);
      if (!Number.isFinite(n) || n <= 0) {
        await sendTelegramMessage("Send a positive raw amount or a percent like 50%, or /cancel.", chatIdStr);
        return;
      }
      amountRaw = BigInt(Math.round(n));
    }

    if (amountRaw <= 0n || amountRaw > rawBalance) {
      await sendTelegramMessage("You don't have that much to sell.", chatIdStr);
      return;
    }

    await sendTelegramMessage(`⏳ Selling <code>${mint}</code>...`, chatIdStr);
    const result = await executeSell(rpcConnection(), wallet, mint, amountRaw.toString());
    if (result.error) {
      await sendTelegramMessage(`❌ Sell failed: ${result.error}`, chatIdStr);
    } else {
      const solOut = result.outAmountRaw ? Number(result.outAmountRaw) / LAMPORTS_PER_SOL : undefined;
      await sendTelegramMessage(
        `✅ Sold <code>${mint}</code>${solOut !== undefined ? ` for ~${solOut.toFixed(4)} SOL` : ""}.\ntx: https://solscan.io/tx/${result.signature}`,
        chatIdStr
      );
    }
  } catch (err) {
    await sendTelegramMessage(`❌ Sell failed: ${err instanceof Error ? err.message : String(err)}`, chatIdStr);
  }
}

async function runWithdraw(chatIdStr: string, destination: string, solAmount: number): Promise<void> {
  if (!BASE58_ADDRESS_RE.test(destination)) {
    await sendTelegramMessage("That doesn't look like a valid destination address.", chatIdStr);
    return;
  }
  if (!(await tryStartTradeLock(chatIdStr))) {
    await sendTelegramMessage("Whoa, one at a time — try again in a few seconds.", chatIdStr);
    return;
  }
  try {
    const wallet = await getOrCreateDepositWallet(chatIdStr);
    const result = await executeWithdrawSol(rpcConnection(), wallet, destination, Math.round(solAmount * LAMPORTS_PER_SOL));
    if (result.error) {
      await sendTelegramMessage(`❌ Withdraw failed: ${result.error}`, chatIdStr);
    } else {
      await sendTelegramMessage(`✅ Sent ${solAmount} SOL to <code>${destination}</code>.\ntx: https://solscan.io/tx/${result.signature}`, chatIdStr);
    }
  } catch (err) {
    await sendTelegramMessage(`❌ Withdraw failed: ${err instanceof Error ? err.message : String(err)}`, chatIdStr);
  }
}
