import { allKnownChats } from "./store";
import { sendTelegramMessage } from "./telegram";

export interface BroadcastResult {
  total: number;
  sent: number;
  failed: number;
}

/** Sends one message to every chat that has ever messaged the bot — the same audience
 * scripts/broadcastStonked.ts reaches, just triggerable from inside a Telegram conversation instead of
 * the CLI. One at a time with a short delay, same rate-limit reasoning as that script (~1 msg/sec per
 * chat, ~30/sec globally on Telegram's side). A single chat failing (blocked the bot, etc.) doesn't stop
 * the rest. */
export async function broadcastToAllUsers(text: string): Promise<BroadcastResult> {
  const chats = await allKnownChats();
  let sent = 0;
  let failed = 0;
  for (const chatId of chats) {
    try {
      await sendTelegramMessage(text, chatId);
      sent++;
    } catch (err) {
      failed++;
      console.error(`broadcastToAllUsers: failed for chat ${chatId}:`, err instanceof Error ? err.message : err);
    }
    await new Promise((r) => setTimeout(r, 350));
  }
  return { total: chats.length, sent, failed };
}
