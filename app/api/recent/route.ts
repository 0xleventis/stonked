import { scanRecent, enrichWithRewards } from "../../../lib/scan";
import { corsJson, corsOptions } from "../../../lib/cors";

export async function OPTIONS() {
  return corsOptions();
}

// Live — no caching, since "recent" is inherently time-sensitive. Enriched with the same fee-tracking
// fields the dormant list shows (a brand new token can already be accruing tax) — bounded concurrency
// inside enrichWithRewards keeps this from hammering stonk.fun even when a lot has launched recently.
// Only reward-launch tokens are surfaced at all (matches the dormant list, which is reward-only by
// construction) — a plain non-reward launch has no holder payout mechanic for this tool to track.
// Under slow/degraded upstream conditions (stonk.fun's API, or general network flakiness — both observed
// live), this work can run long enough to hit Vercel's own 60s function timeout, which serves its OWN
// plain-text error page instead of anything this route controls — the frontend's res.json() then throws a
// raw SyntaxError instead of a handleable one (confirmed live: "Unexpected token 'A', "An error o"..."
// exactly matches the start of that page). Racing against an internal deadline well under 60s means this
// route always answers with valid JSON itself, even if that means "nothing yet, try again."
const SOFT_DEADLINE_MS = 45_000;

export async function GET() {
  try {
    const result = await Promise.race([
      (async () => {
        const pools = await scanRecent();
        const rewardPools = pools.filter((p) => p.isRewardLaunch);
        return enrichWithRewards(rewardPools);
      })(),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), SOFT_DEADLINE_MS)),
    ]);
    if (result === null) {
      // `notice`, not `error` — this is a successful (200) response, just with nothing new yet. A previous
      // version of this used `error` here, which the frontend (reasonably) treated as fatal and wiped the
      // whole list to show a red error banner for what's really just "try again shortly."
      return corsJson({ pools: [], notice: "Still gathering recent launches (upstream is slow right now) — try again in a moment." });
    }
    return corsJson({ pools: result });
  } catch (err) {
    return corsJson({ error: err instanceof Error ? err.message : "Failed to fetch recent launches." }, 502);
  }
}
