import { NextRequest } from "next/server";
import { getSolBalanceLamports, getWalletHoldings } from "../../../lib/solana";
import { fetchPoolByMint } from "../../../lib/stonkfunApi";
import { mapWithConcurrency } from "../../../lib/concurrency";
import { corsJson, corsOptions } from "../../../lib/cors";
import { BASE58_RE, errorMessage, rateLimited } from "../../../lib/web";

export async function OPTIONS() {
  return corsOptions();
}

// Website version of the bot's /balance, for whichever wallet the visitor has connected: SOL plus every
// Token-2022 holding (stonkfun tokens are all Token-2022), labelled with stonkfun's name/symbol where known.
export async function GET(req: NextRequest) {
  const limited = await rateLimited(req, "wallet", 30, 60);
  if (limited) return limited;
  const owner = req.nextUrl.searchParams.get("owner")?.trim() ?? "";
  if (!BASE58_RE.test(owner)) return corsJson({ error: "owner must be a Solana address" }, 400);
  try {
    const [lamports, holdings] = await Promise.all([getSolBalanceLamports(owner), getWalletHoldings(owner)]);
    const tokens = await mapWithConcurrency(holdings.slice(0, 60), 10, async (h) => {
      const pool = await fetchPoolByMint(h.mint).catch(() => undefined);
      return { mint: h.mint, amount: h.amount, symbol: pool?.symbol ?? null, name: pool?.name ?? null, imageUrl: pool?.imageUrl ?? null };
    });
    return corsJson({ owner, sol: lamports / 1e9, tokens });
  } catch (err) {
    return corsJson({ error: errorMessage(err, "Balance lookup failed.") }, 502);
  }
}
