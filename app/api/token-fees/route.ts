import { NextRequest } from "next/server";
import { getTokenFeeReport } from "../../../lib/tokenFees";
import { corsJson, corsOptions } from "../../../lib/cors";
import { BASE58_RE, errorMessage, rateLimited } from "../../../lib/web";

export async function OPTIONS() {
  return corsOptions();
}

// Live on-chain fee report for one token: accurate pending tax, recent harvests (and whose tax each one
// swept), withdraws, and the distributor's payout recipients. Cached ~45s per mint inside the lib.
export async function GET(req: NextRequest) {
  const limited = await rateLimited(req, "tokenfees", 20, 60);
  if (limited) return limited;
  const mint = req.nextUrl.searchParams.get("mint")?.trim() ?? "";
  if (!BASE58_RE.test(mint)) return corsJson({ error: "mint must be a Solana address" }, 400);
  try {
    return corsJson(await getTokenFeeReport(mint));
  } catch (err) {
    return corsJson({ error: errorMessage(err, "Couldn't read this token's fees.") }, 502);
  }
}
