import { NextRequest } from "next/server";
import { checkSnapshotInclusion } from "../../../lib/checkSnapshot";
import { resolveWalletOrDomain } from "../../../lib/stonkNamesClient";
import { corsJson, corsOptions } from "../../../lib/cors";
import { BASE58_RE, errorMessage, rateLimited } from "../../../lib/web";

export async function OPTIONS() {
  return corsOptions();
}

// Website version of the bot's /check: was this wallet (or name.stonk) included in the mint's most recent harvest?
export async function GET(req: NextRequest) {
  const limited = await rateLimited(req, "check", 30, 60);
  if (limited) return limited;
  const walletInput = req.nextUrl.searchParams.get("wallet")?.trim() ?? "";
  const mint = req.nextUrl.searchParams.get("mint")?.trim() ?? "";
  if (!BASE58_RE.test(mint)) return corsJson({ error: "That token mint doesn't look like a Solana address." }, 400);
  try {
    const wallet = await resolveWalletOrDomain(walletInput);
    if (!wallet) return corsJson({ error: "Enter a wallet address or a registered name.stonk." }, 400);
    const result = await checkSnapshotInclusion(wallet, mint);
    return corsJson({ wallet, mint, result });
  } catch (err) {
    return corsJson({ error: errorMessage(err, "Check failed.") }, 502);
  }
}
