import { NextRequest } from "next/server";
import { getPortfolioSummary } from "../../../lib/portfolio";
import { resolveWalletOrDomain } from "../../../lib/stonkNamesClient";
import { corsJson, corsOptions } from "../../../lib/cors";
import { errorMessage, rateLimited } from "../../../lib/web";

export async function OPTIONS() {
  return corsOptions();
}

// Website version of the bot's /portfolio: every stonkfun reward-launch token a wallet holds, with payout state.
export async function GET(req: NextRequest) {
  const limited = await rateLimited(req, "portfolio", 10, 60);
  if (limited) return limited;
  const input = req.nextUrl.searchParams.get("wallet")?.trim() ?? "";
  try {
    const wallet = await resolveWalletOrDomain(input);
    if (!wallet) return corsJson({ error: "Enter a wallet address or a registered name.stonk." }, 400);
    const entries = await getPortfolioSummary(wallet);
    return corsJson({ wallet, entries });
  } catch (err) {
    return corsJson({ error: errorMessage(err, "Portfolio lookup failed.") }, 502);
  }
}
