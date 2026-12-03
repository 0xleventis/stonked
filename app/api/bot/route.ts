import { corsJson, corsOptions } from "../../../lib/cors";

export async function OPTIONS() {
  return corsOptions();
}

let cachedUsername: string | null = null;

// The bot's @username, read from Telegram's own getMe rather than hardcoded, so the website's "Alert me
// on Telegram" / "Get premium" deep links (t.me/<bot>?start=...) always point at whichever bot this
// deployment's TELEGRAM_BOT_TOKEN actually belongs to.
export async function GET() {
  if (cachedUsername) return corsJson({ username: cachedUsername });
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) return corsJson({ username: null });
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/getMe`);
    const data = (await res.json()) as { ok?: boolean; result?: { username?: string } };
    cachedUsername = data.result?.username ?? null;
    return corsJson({ username: cachedUsername });
  } catch {
    return corsJson({ username: null });
  }
}
