import { allKnownChats, chatSubscriptionCount, listChatSubscriptions } from "./store";
import { mapWithConcurrency } from "./concurrency";

export interface BotUserSummary {
  chatId: string;
  subscriptionCount: number;
}

export interface BotUsersReport {
  totalUsers: number;
  activeUsers: number; // has at least one subscription (token or wallet)
  lurkers: number; // known, but never subscribed to anything
  users: BotUserSummary[]; // sorted most-subscriptions-first
}

/** The same "how many users do we have" question this project answered by hand via a Redis script all
 * session, now queryable from inside Telegram itself (see the /users command). */
export async function getBotUsersReport(): Promise<BotUsersReport> {
  const chats = await allKnownChats();
  const users = await mapWithConcurrency(chats, 10, async (chatId): Promise<BotUserSummary> => ({
    chatId,
    subscriptionCount: await chatSubscriptionCount(chatId),
  }));
  users.sort((a, b) => b.subscriptionCount - a.subscriptionCount);

  const activeUsers = users.filter((u) => u.subscriptionCount > 0).length;
  return { totalUsers: users.length, activeUsers, lurkers: users.length - activeUsers, users };
}

const MAX_ROWS_SHOWN = 30;

export function formatBotUsersReport(report: BotUsersReport): string {
  const lines = [
    `<b>${report.totalUsers}</b> known user(s) — <b>${report.activeUsers}</b> with at least one subscription, <b>${report.lurkers}</b> never subscribed to anything.`,
    "",
  ];
  const shown = report.users.slice(0, MAX_ROWS_SHOWN);
  for (const u of shown) {
    lines.push(`<code>${u.chatId}</code> — ${u.subscriptionCount} subscription(s)`);
  }
  if (report.users.length > MAX_ROWS_SHOWN) {
    lines.push("", `…and ${report.users.length - MAX_ROWS_SHOWN} more.`);
  }
  return lines.join("\n");
}

/** Per-user detail (what one specific chat is actually watching) — /users <chatId>. */
export async function getBotUserDetail(chatId: string): Promise<{ tokens: string[]; wallets: string[] }> {
  return listChatSubscriptions(chatId);
}
