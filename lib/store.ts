import { Redis } from "@upstash/redis";

// Same Upstash Redis convention the other Bruno repos use (KV_REST_API_URL/TOKEN — the variable names
// Vercel's Upstash Marketplace integration actually injects). This can point at either a fresh Redis
// instance for this project or the same one o1-creator-bot/Hoodbrunos use — either works, since every
// key here is namespaced under "stuckstonks:" and won't collide with their keys.

let client: Redis | undefined;
function redis(): Redis {
  if (!client) {
    const url = process.env.KV_REST_API_URL;
    const token = process.env.KV_REST_API_TOKEN;
    if (!url || !token) throw new Error("KV_REST_API_URL/KV_REST_API_TOKEN not set — attach an Upstash Redis integration.");
    client = new Redis({ url, token });
  }
  return client;
}

export interface DormantEntry {
  mint: string;
  symbol: string;
  name: string;
  imageUrl?: string;
  createdAt: string;
  lastPayoutAt: string | null;
  volume24hUsd: number;
  pendingTaxUsd: number;
  pendingUsd: number;
  holderCount: number;
  quoteSymbol: string;
  checkedAt: string;
}

const DORMANT_KEY = "stuckstonks:dormant"; // Redis hash: mint -> JSON(DormantEntry)
// Sorted set mirroring DORMANT_KEY's membership, scored by pendingTaxUsd — the ONLY reason this exists is
// so a read can ask Redis for "just the top 500 mints by score" (ZRANGE ... REV) and then HMGET just
// those 500 fields, instead of ever pulling the whole hash. Confirmed live in production: HGETALL on the
// full hash (which had grown past 22,000 entries with no eviction) started throwing Upstash's own
// "ERR max request size exceeded" — a single command's response was over 10MB — which took the dormant
// tab down entirely, not just slowly. See scripts/migrateDormantIndex.ts for the one-time backfill this
// needed once introduced (the existing hash had no scores to build this from without a full scan).
const DORMANT_SCORE_KEY = "stuckstonks:dormant:score";
const CURSOR_KEY = "stuckstonks:scan-cursor"; // last fully-scanned page number (sort=newest)
const SEEN_KEY_PREFIX = "stuckstonks:seen:"; // per-mint "already checked, skip for N hours" marker

export async function getScanCursor(): Promise<number> {
  const v = await redis().get<number>(CURSOR_KEY);
  return v ?? 1;
}

export async function setScanCursor(page: number): Promise<void> {
  await redis().set(CURSOR_KEY, page);
}

/** True if this mint was checked (for dormancy/pending-fees) within the last `ttlHours` — avoids
 * re-hitting stonk.fun's /api/rewards for the same low-value mint every single scan cycle. */
export async function wasRecentlyChecked(mint: string): Promise<boolean> {
  return (await redis().get(SEEN_KEY_PREFIX + mint)) !== null;
}

export async function markChecked(mint: string, ttlHours: number): Promise<void> {
  await redis().set(SEEN_KEY_PREFIX + mint, 1, { ex: Math.round(ttlHours * 3600) });
}

// Hard ceiling on how many entries the dormant set is ever allowed to hold — well above the 500 actually
// shown (headroom so an entry hovering near the display cutoff isn't evicted and re-added every cycle),
// but bounded, so the underlying hash can never regrow into another max-request-size incident. Enforced
// on every write, not just at read time.
const DORMANT_CAP = 1000;

export async function upsertDormant(entry: DormantEntry): Promise<void> {
  await Promise.all([
    redis().hset(DORMANT_KEY, { [entry.mint]: JSON.stringify(entry) }),
    redis().zadd(DORMANT_SCORE_KEY, { score: entry.pendingTaxUsd, member: entry.mint }),
  ]);

  const count = await redis().zcard(DORMANT_SCORE_KEY);
  if (count > DORMANT_CAP) {
    // Lowest scores sort first with no `rev` — exactly the ones worth evicting first.
    const overflow = count - DORMANT_CAP;
    const lowest = await redis().zrange<string[]>(DORMANT_SCORE_KEY, 0, overflow - 1);
    if (lowest.length > 0) {
      await Promise.all([redis().zrem(DORMANT_SCORE_KEY, ...lowest), redis().hdel(DORMANT_KEY, ...lowest)]);
    }
  }
}

/** Removes a mint from the dormant list — used once its pending fees drop back near zero (e.g. someone
 * finally triggered a payout sweep) so the list only ever shows currently-stuck tokens. */
export async function removeDormant(mint: string): Promise<void> {
  await Promise.all([redis().hdel(DORMANT_KEY, mint), redis().zrem(DORMANT_SCORE_KEY, mint)]);
}

// The 500 highest-pendingTaxUsd entries are the only ones anyone actually cares about; the long tail is
// fees too small to be worth a claim transaction anyway.
const LIST_DORMANT_LIMIT = 500;

/** Cheap total count (Redis ZCARD, no fetch/parse of the actual entries). Reflects DORMANT_CAP once the
 * set has filled up, not the platform's full history — a deliberate tradeoff for never risking another
 * max-request-size incident over a number that was always more of a fun-fact than actionable. */
export async function dormantCount(): Promise<number> {
  return redis().zcard(DORMANT_SCORE_KEY);
}

export async function listDormant(limit = LIST_DORMANT_LIMIT): Promise<DormantEntry[]> {
  // Highest score first (rev), bounded to `limit` members — this is the read that used to be an unbounded
  // HGETALL. hmget below then only ever touches `limit` hash fields, never the whole hash.
  const topMints = await redis().zrange<string[]>(DORMANT_SCORE_KEY, 0, limit - 1, { rev: true });
  if (topMints.length === 0) return [];

  // The SDK auto-deserializes hash values that look like JSON, so each entry here can already be an
  // object rather than the raw string upsertDormant wrote — handle both (confirmed live: assuming
  // "always a string" silently dropped every single entry).
  const raw = await redis().hmget<Record<string, DormantEntry | string>>(DORMANT_KEY, ...topMints);
  if (!raw) return [];
  return topMints
    .map((mint) => raw[mint])
    .filter((v): v is DormantEntry | string => v != null)
    .map((v) => (typeof v === "string" ? (JSON.parse(v) as DormantEntry) : v))
    .sort((a, b) => b.pendingTaxUsd - a.pendingTaxUsd);
}

// --- Wallet-watch state (rewardWatcher.ts) ---
// Tracks the most recent harvest/withdraw signature this project has already alerted on for a given mint,
// so a restarted watcher doesn't re-notify for the same on-chain event twice.
const WATCH_KEY_PREFIX = "stuckstonks:watch:";

export interface WatchState {
  lastHarvestSig: string | null;
  lastWithdrawSig: string | null;
}

export async function getWatchState(mint: string): Promise<WatchState> {
  const v = await redis().get<WatchState>(WATCH_KEY_PREFIX + mint);
  return v ?? { lastHarvestSig: null, lastWithdrawSig: null };
}

export async function setWatchState(mint: string, state: WatchState): Promise<void> {
  await redis().set(WATCH_KEY_PREFIX + mint, state);
}

// --- Self-service subscriptions (Telegram webhook) ---
// Anyone who messages the bot a wallet or token address gets added here. Two independent kinds:
// a token subscription notifies that one chat for that one mint; a wallet subscription notifies for
// EVERY reward-launch mint that wallet is currently holding (recomputed each poll, same as the
// hardcoded default wallets already were). Set-shaped so the same address can be watched by many chats
// without duplicate entries, and a chat can be looked up to list/remove its own subscriptions.
const SUB_TOKEN_PREFIX = "stuckstonks:sub:token:"; // mint -> Set<chatId>
const SUB_WALLET_PREFIX = "stuckstonks:sub:wallet:"; // wallet -> Set<chatId>
const SUB_CHAT_TOKENS_PREFIX = "stuckstonks:sub:bychat:tokens:"; // chatId -> Set<mint>
const SUB_CHAT_WALLETS_PREFIX = "stuckstonks:sub:bychat:wallets:"; // chatId -> Set<wallet>
const SUB_ALL_TOKENS_KEY = "stuckstonks:sub:alltokens"; // Set<mint> — every directly-subscribed token
const SUB_ALL_WALLETS_KEY = "stuckstonks:sub:allwallets"; // Set<wallet> — every subscribed wallet

export const MAX_SUBSCRIPTIONS_PER_CHAT = 10;
export const MAX_SUBSCRIPTIONS_PER_CHAT_PREMIUM = 100;

export async function chatSubscriptionCount(chatId: string): Promise<number> {
  const [tokens, wallets] = await Promise.all([
    redis().scard(SUB_CHAT_TOKENS_PREFIX + chatId),
    redis().scard(SUB_CHAT_WALLETS_PREFIX + chatId),
  ]);
  return tokens + wallets;
}

export async function addTokenSubscription(mint: string, chatId: string): Promise<void> {
  await Promise.all([
    redis().sadd(SUB_TOKEN_PREFIX + mint, chatId),
    redis().sadd(SUB_CHAT_TOKENS_PREFIX + chatId, mint),
    redis().sadd(SUB_ALL_TOKENS_KEY, mint),
  ]);
}

export async function addWalletSubscription(wallet: string, chatId: string): Promise<void> {
  await Promise.all([
    redis().sadd(SUB_WALLET_PREFIX + wallet, chatId),
    redis().sadd(SUB_CHAT_WALLETS_PREFIX + chatId, wallet),
    redis().sadd(SUB_ALL_WALLETS_KEY, wallet),
  ]);
}

/** Removes one address (token or wallet — tries both, harmless no-op for whichever it isn't) from a
 * chat's subscriptions. Does NOT clean up the global alltokens/allwallets sets even if this was the last
 * subscriber — those sets are allowed to hold a stale address with zero subscribers; the poller just
 * does one wasted lookup for it until the next /remove or a TTL sweep, simpler than reference-counting. */
export async function removeSubscription(address: string, chatId: string): Promise<void> {
  await Promise.all([
    redis().srem(SUB_TOKEN_PREFIX + address, chatId),
    redis().srem(SUB_CHAT_TOKENS_PREFIX + chatId, address),
    redis().srem(SUB_WALLET_PREFIX + address, chatId),
    redis().srem(SUB_CHAT_WALLETS_PREFIX + chatId, address),
  ]);
}

export async function listChatSubscriptions(chatId: string): Promise<{ tokens: string[]; wallets: string[] }> {
  const [tokens, wallets] = await Promise.all([
    redis().smembers(SUB_CHAT_TOKENS_PREFIX + chatId),
    redis().smembers(SUB_CHAT_WALLETS_PREFIX + chatId),
  ]);
  return { tokens, wallets };
}

export async function allSubscribedTokens(): Promise<string[]> {
  return redis().smembers(SUB_ALL_TOKENS_KEY);
}

export async function allSubscribedWallets(): Promise<string[]> {
  return redis().smembers(SUB_ALL_WALLETS_KEY);
}

export async function tokenSubscribers(mint: string): Promise<string[]> {
  return redis().smembers(SUB_TOKEN_PREFIX + mint);
}

export async function walletSubscribers(wallet: string): Promise<string[]> {
  return redis().smembers(SUB_WALLET_PREFIX + wallet);
}

// --- Multi-step chat flows (Telegram webhook) ---
// Anything that needs more than one address (right now, just /check) walks the user through it one
// message at a time instead of demanding both args on one line — much easier on a phone keyboard. TTL'd
// so an abandoned flow (someone starts /check, gets distracted, and comes back a week later) doesn't
// silently resume and misinterpret an unrelated message as a wallet address.
const FLOW_KEY_PREFIX = "stuckstonks:flow:";
const FLOW_TTL_SECONDS = 10 * 60;

export type ChatFlow =
  | { type: "check"; step: "wallet" | "mint"; wallet?: string }
  | { type: "portfolio"; step: "wallet" }
  | { type: "buy"; step: "mint" | "amount"; mint?: string }
  | { type: "sell"; step: "mint" | "amount"; mint?: string }
  | { type: "withdraw"; step: "destination" | "amount"; destination?: string };

export async function getChatFlow(chatId: string): Promise<ChatFlow | null> {
  return (await redis().get<ChatFlow>(FLOW_KEY_PREFIX + chatId)) ?? null;
}

export async function setChatFlow(chatId: string, flow: ChatFlow): Promise<void> {
  await redis().set(FLOW_KEY_PREFIX + chatId, flow, { ex: FLOW_TTL_SECONDS });
}

export async function clearChatFlow(chatId: string): Promise<void> {
  await redis().del(FLOW_KEY_PREFIX + chatId);
}

// --- Known chats (every chat that has ever messaged the bot) ---
// Separate from the subscription sets — someone can message the bot (e.g. just /start, or a message that
// didn't parse as an address) without ever subscribing to anything, and a broadcast needs to reach them
// too, not just active subscribers.
const KNOWN_CHATS_KEY = "stuckstonks:knownchats";

/** Returns true the first time a given chat is ever recorded (Redis SADD reports 1 element actually
 * added), false on every call after — lets a caller fire a one-time "welcome, new user" action without
 * maintaining any separate "have I already greeted this chat" bookkeeping. */
export async function recordKnownChat(chatId: string): Promise<boolean> {
  const added = await redis().sadd(KNOWN_CHATS_KEY, chatId);
  return added === 1;
}

export async function allKnownChats(): Promise<string[]> {
  return redis().smembers(KNOWN_CHATS_KEY);
}

// --- Harvest cooldown (Telegram /harvest, now open to every bot user) ---
// A harvest is real spend from the shared crank wallet, so once /harvest stopped being owner-only it
// needed *some* per-chat throttle — this isn't about being stingy, just stopping an accidental double-tap
// or a deliberate spam loop from burning through the wallet's SOL on repeat.
const HARVEST_COOLDOWN_PREFIX = "stuckstonks:harvestcooldown:";
const HARVEST_COOLDOWN_SECONDS = 30;

/** True (and starts a fresh cooldown) if this chat is clear to harvest right now; false if they're still
 * within the cooldown window from their last one. SET…NX so a concurrent double-request from the same
 * chat can't both pass. */
export async function tryStartHarvestCooldown(chatId: string): Promise<boolean> {
  const result = await redis().set(HARVEST_COOLDOWN_PREFIX + chatId, 1, { nx: true, ex: HARVEST_COOLDOWN_SECONDS });
  return result !== null;
}

// Global kill switch for every crank-paid harvest (the /harvest command and premium auto-harvest) —
// a plain Redis key, same as the strategy circuit breaker, so it flips instantly without a redeploy.
const HARVEST_PAUSED_KEY = "stuckstonks:harvest:paused";

export async function isHarvestPaused(): Promise<boolean> {
  return (await redis().exists(HARVEST_PAUSED_KEY)) === 1;
}

export async function setHarvestPaused(paused: boolean): Promise<void> {
  if (paused) await redis().set(HARVEST_PAUSED_KEY, 1);
  else await redis().del(HARVEST_PAUSED_KEY);
}

// --- Per-chat deposit wallet (Telegram /buy, /sell, /withdraw) ---
// One bot-generated Keypair per chat, secret key encrypted (see lib/walletCrypto.ts) before it ever
// reaches Redis. The chat's own on-chain balance IS its trade state — no separate "positions" bookkeeping
// here, just this one record so the same wallet is reused across calls instead of a fresh one each time.
const WALLET_KEY_PREFIX = "stuckstonks:wallet:";

export interface DepositWalletRecord {
  publicKey: string;
  encryptedSecretKey: string;
}

export async function getDepositWalletRecord(chatId: string): Promise<DepositWalletRecord | null> {
  return (await redis().get<DepositWalletRecord>(WALLET_KEY_PREFIX + chatId)) ?? null;
}

export async function setDepositWalletRecord(chatId: string, record: DepositWalletRecord): Promise<void> {
  await redis().set(WALLET_KEY_PREFIX + chatId, record);
}

// --- Trade lock (Telegram /buy, /sell) ---
// Same SET-NX-EX idiom as the harvest cooldown, just shorter — a swap only takes a few seconds, this is
// purely to stop a double-tap from firing two swaps against the same deposit wallet at once.
const TRADE_LOCK_PREFIX = "stuckstonks:tradelock:";
const TRADE_LOCK_SECONDS = 15;

export async function tryStartTradeLock(chatId: string): Promise<boolean> {
  const result = await redis().set(TRADE_LOCK_PREFIX + chatId, 1, { nx: true, ex: TRADE_LOCK_SECONDS });
  return result !== null;
}

// --- Premium auto-harvest cooldown (per mint, not per chat — the crank only needs to harvest a given
// mint once regardless of how many premium chats are subscribed to it) ---
const AUTO_HARVEST_COOLDOWN_PREFIX = "stuckstonks:autoharvestcooldown:";
const AUTO_HARVEST_COOLDOWN_SECONDS = 15 * 60;

export async function tryStartAutoHarvestCooldown(mint: string): Promise<boolean> {
  const result = await redis().set(AUTO_HARVEST_COOLDOWN_PREFIX + mint, 1, { nx: true, ex: AUTO_HARVEST_COOLDOWN_SECONDS });
  return result !== null;
}

// --- Premium subscription ---
// A plain key whose own TTL IS the subscription's remaining time — no separate expiry timestamp to check
// or clean up, same trick as the harvest cooldown just with a 30-day window. Payment is matched by exact
// raw-token-amount (see lib/premium.ts's jitter comment) rather than by sender wallet, since a user is
// never asked to link one for this — so pending invoices need to be enumerable as a set, not looked up
// one chat at a time.
const PREMIUM_KEY_PREFIX = "stuckstonks:premium:";
const PREMIUM_DURATION_SECONDS = 30 * 24 * 3600;
const PREMIUM_INVOICE_PREFIX = "stuckstonks:premiuminvoice:";
const PREMIUM_INVOICE_TTL_SECONDS = 10 * 60;
const PREMIUM_PENDING_SET_KEY = "stuckstonks:premiumpending";

export async function isPremium(chatId: string): Promise<boolean> {
  return (await redis().exists(PREMIUM_KEY_PREFIX + chatId)) === 1;
}

export async function activatePremium(chatId: string): Promise<void> {
  await redis().set(PREMIUM_KEY_PREFIX + chatId, 1, { ex: PREMIUM_DURATION_SECONDS });
}

export interface PremiumInvoice {
  requiredRawAmount: string; // exact raw token units of STONKED expected, as a string (BigInt-safe)
  createdAt: string;
}

export async function setPremiumInvoice(chatId: string, invoice: PremiumInvoice): Promise<void> {
  await Promise.all([
    redis().set(PREMIUM_INVOICE_PREFIX + chatId, invoice, { ex: PREMIUM_INVOICE_TTL_SECONDS }),
    redis().sadd(PREMIUM_PENDING_SET_KEY, chatId),
  ]);
}

export async function getPremiumInvoice(chatId: string): Promise<PremiumInvoice | null> {
  return (await redis().get<PremiumInvoice>(PREMIUM_INVOICE_PREFIX + chatId)) ?? null;
}

export async function clearPremiumInvoice(chatId: string): Promise<void> {
  await Promise.all([redis().del(PREMIUM_INVOICE_PREFIX + chatId), redis().srem(PREMIUM_PENDING_SET_KEY, chatId)]);
}

export async function listPendingPremiumInvoiceChats(): Promise<string[]> {
  return redis().smembers(PREMIUM_PENDING_SET_KEY);
}

// --- Per-subscription alert threshold (premium perk) ---
// Optional — absent means "alert on every event", same as today. Keyed by chat+mint since the same mint
// can be watched by many chats at different thresholds.
const SUB_THRESHOLD_PREFIX = "stuckstonks:subthreshold:";

export async function setSubscriptionThreshold(chatId: string, mint: string, minUsd: number): Promise<void> {
  await redis().set(`${SUB_THRESHOLD_PREFIX}${chatId}:${mint}`, minUsd);
}

export async function getSubscriptionThreshold(chatId: string, mint: string): Promise<number> {
  return (await redis().get<number>(`${SUB_THRESHOLD_PREFIX}${chatId}:${mint}`)) ?? 0;
}

// --- Autonomous crank trading strategy (lib/strategy.ts) ---
// Real capital, no confirmed edge (see the plan this was built from) — kept in its own key namespace so
// it's trivially separable from everything else, and gated by a circuit breaker that must be manually
// cleared, not just a config toggle that silently resumes.
const STRATEGY_POSITION_PREFIX = "stuckstonks:strategy:position:"; // mint -> JSON(StrategyPosition), one open position per mint at a time
const STRATEGY_OPEN_SET_KEY = "stuckstonks:strategy:open"; // Set<mint> — every mint with a currently-open position
const STRATEGY_PNL_KEY = "stuckstonks:strategy:pnl"; // cumulative realized P&L in USD, as a string (redis number ops need INCRBYFLOAT)
const STRATEGY_DISABLED_KEY = "stuckstonks:strategy:disabled";

export interface StrategyPosition {
  mint: string;
  entryLamports: number; // SOL spent (lamports) opening this position
  entryOutRaw: string; // token raw units received
  openedAt: string;
}

export async function openStrategyPosition(mint: string, position: StrategyPosition): Promise<void> {
  await Promise.all([
    redis().set(STRATEGY_POSITION_PREFIX + mint, position),
    redis().sadd(STRATEGY_OPEN_SET_KEY, mint),
  ]);
}

export async function getStrategyPosition(mint: string): Promise<StrategyPosition | null> {
  return (await redis().get<StrategyPosition>(STRATEGY_POSITION_PREFIX + mint)) ?? null;
}

export async function closeStrategyPosition(mint: string): Promise<void> {
  await Promise.all([redis().del(STRATEGY_POSITION_PREFIX + mint), redis().srem(STRATEGY_OPEN_SET_KEY, mint)]);
}

export async function listOpenStrategyPositions(): Promise<string[]> {
  return redis().smembers(STRATEGY_OPEN_SET_KEY);
}

export async function addStrategyRealizedPnl(deltaUsd: number): Promise<number> {
  return redis().incrbyfloat(STRATEGY_PNL_KEY, deltaUsd);
}

export async function getStrategyRealizedPnl(): Promise<number> {
  return (await redis().get<number>(STRATEGY_PNL_KEY)) ?? 0;
}

export async function isStrategyDisabled(): Promise<boolean> {
  return (await redis().exists(STRATEGY_DISABLED_KEY)) === 1;
}

export async function setStrategyDisabled(disabled: boolean): Promise<void> {
  if (disabled) await redis().set(STRATEGY_DISABLED_KEY, 1);
  else await redis().del(STRATEGY_DISABLED_KEY);
}

// One lock for the whole strategy wallet (not per-mint) — pollOnce processes mints concurrently
// (mapWithConcurrency), and without this, multiple harvest events landing in the same cron tick would
// fire simultaneous buys from the SAME wallet, racing for the same SOL balance (confirmed live: this is
// exactly what caused a real "insufficient lamports" tx failure). SET-NX-EX means only the first mint to
// grab the lock in a given cron tick actually trades — any others just wait for the next cycle rather than
// racing. Simple and safe over clever; occasionally deferring a signal by one 2-minute cycle costs
// nothing given there's no confirmed edge to protect anyway.
const STRATEGY_LOCK_KEY = "stuckstonks:strategy:lock";
const STRATEGY_LOCK_SECONDS = 20;

export async function tryStartStrategyLock(): Promise<boolean> {
  const result = await redis().set(STRATEGY_LOCK_KEY, 1, { nx: true, ex: STRATEGY_LOCK_SECONDS });
  return result !== null;
}

// --- Per-IP rate limit for the public website endpoints (portfolio, snapshot check, tx build/relay) ---
// Fixed window counter: INCR then set the TTL on the first hit. Not exact at window edges, which is fine —
// this only exists to stop one client from hammering the RPC quota, not to meter anything precisely.
const RATE_LIMIT_PREFIX = "stuckstonks:ratelimit:";

export async function tryRateLimit(bucket: string, id: string, limit: number, windowSeconds: number): Promise<boolean> {
  const key = `${RATE_LIMIT_PREFIX}${bucket}:${id}`;
  const count = await redis().incr(key);
  if (count === 1) await redis().expire(key, windowSeconds);
  return count <= limit;
}
