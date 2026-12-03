// One-time repair for a live incident: the dormant hash (stuckstonks:dormant) grew past 22,000 entries
// with no eviction, and a plain HGETALL on it started throwing Upstash's "ERR max request size exceeded"
// (single command response over 10MB) — taking the whole /api/dormant route down. lib/store.ts now reads
// via a bounded sorted-set index instead of ever pulling the full hash, but that index doesn't exist yet
// for data written before this fix. This script builds it AND shrinks the hash itself back under
// DORMANT_CAP, paging through with HSCAN (bounded per-page, never the whole hash in one command) so the
// repair itself can't trigger the same error.
//
// Safe to re-run — it's idempotent (rebuilds the index from whatever's currently in the hash each time).

import { config } from "dotenv";
config({ path: ".env.local" });

import { Redis } from "@upstash/redis";

const DORMANT_KEY = "stuckstonks:dormant";
const DORMANT_SCORE_KEY = "stuckstonks:dormant:score";
const DORMANT_CAP = 1000;
const SCAN_COUNT = 200; // small pages — keeps every single HSCAN response tiny regardless of total hash size
const WRITE_BATCH = 100; // keeps ZADD/HDEL/ZREM payloads small too

const redis = new Redis({
  url: process.env.KV_REST_API_URL!,
  token: process.env.KV_REST_API_TOKEN!,
});

interface DormantEntry {
  pendingTaxUsd: number;
  [k: string]: unknown;
}

function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

async function main() {
  console.log("Scanning existing dormant hash (bounded pages, never the whole thing at once)...");
  const scored: { mint: string; pendingTaxUsd: number }[] = [];
  let cursor: string = "0";
  let scanned = 0;
  let parseErrors = 0;

  do {
    const [nextCursor, page] = await redis.hscan(DORMANT_KEY, cursor, { count: SCAN_COUNT });
    cursor = String(nextCursor);
    // hscan's flat array alternates field, value, field, value...
    for (let i = 0; i < page.length; i += 2) {
      const mint = String(page[i]);
      const raw = page[i + 1];
      scanned++;
      try {
        // The Upstash SDK auto-deserializes hash values that look like JSON — `raw` here is already an
        // object, not the raw string upsertDormant originally wrote (confirmed live: JSON.parse(raw) was
        // failing 100% of the time until this was accounted for).
        const entry = (typeof raw === "string" ? JSON.parse(raw) : raw) as DormantEntry;
        scored.push({ mint, pendingTaxUsd: Number(entry.pendingTaxUsd) || 0 });
      } catch {
        parseErrors++;
      }
    }
    if (scanned % 2000 < SCAN_COUNT) console.log(`  scanned ${scanned} so far...`);
  } while (cursor !== "0");

  console.log(`Scanned ${scanned} total entries (${parseErrors} failed to parse).`);

  scored.sort((a, b) => b.pendingTaxUsd - a.pendingTaxUsd);
  const keep = scored.slice(0, DORMANT_CAP);
  const evict = scored.slice(DORMANT_CAP);

  console.log(`Keeping top ${keep.length} by pendingTaxUsd, evicting ${evict.length}.`);

  console.log("Rebuilding score index...");
  for (const batch of chunk(keep, WRITE_BATCH)) {
    const pairs = batch.map((e) => ({ score: e.pendingTaxUsd, member: e.mint }));
    // zadd's variadic overload wants at least one pair positionally, the rest spread after.
    const [first, ...rest] = pairs;
    if (first) await redis.zadd(DORMANT_SCORE_KEY, first, ...rest);
  }

  if (evict.length > 0) {
    console.log("Evicting overflow entries from the hash...");
    for (const batch of chunk(evict, WRITE_BATCH)) {
      const mints = batch.map((e) => e.mint);
      await redis.hdel(DORMANT_KEY, ...mints);
    }
  }

  const finalHashSize = await redis.hlen(DORMANT_KEY);
  const finalIndexSize = await redis.zcard(DORMANT_SCORE_KEY);
  console.log(`Done. Hash now has ${finalHashSize} entries; score index has ${finalIndexSize}.`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
