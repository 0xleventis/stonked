// Registers the native "/" command menu Telegram shows in the message box — run once, or again anytime
// the command list changes. Safe to re-run (fully replaces the previous list).

import { config } from "dotenv";
config({ path: ".env.local" });

import { setTelegramCommands } from "../lib/telegram";

await setTelegramCommands([
  { command: "start", description: "Show what this bot does" },
  { command: "help", description: "Show what this bot does" },
  { command: "menu", description: "Show the button menu" },
  { command: "check", description: "Was a wallet included in the last harvest for a token?" },
  { command: "portfolio", description: "Your bot wallet's payout summary (or /portfolio <address>)" },
  { command: "harvest", description: "Trigger a harvest yourself — /harvest <mint>" },
  { command: "list", description: "See what you're currently watching" },
  { command: "remove", description: "Stop watching an address — /remove <address>" },
  { command: "deposit", description: "Get your trading deposit address" },
  { command: "balance", description: "Your trading wallet's SOL + token balances" },
  { command: "buy", description: "Buy a token — /buy <mint> <sol_amount>" },
  { command: "sell", description: "Sell a token — /sell <mint> <amount|percent%>" },
  { command: "withdraw", description: "Withdraw SOL — /withdraw <destination> <sol_amount>" },
  { command: "export", description: "Reveal your trading wallet's private key" },
  { command: "premium", description: "Go premium — $10/month in $STONKED" },
  { command: "threshold", description: "Set a min-USD alert threshold (premium) — /threshold <mint> <usd>" },
  { command: "cancel", description: "Bail out of the current step" },
]);

console.log("Telegram command menu registered.");
