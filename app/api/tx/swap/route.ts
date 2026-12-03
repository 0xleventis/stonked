import { NextRequest } from "next/server";
import { buildSwap } from "../../../../lib/webTx";
import { corsJson } from "../../../../lib/cors";
import { BASE58_RE, errorMessage, rateLimited } from "../../../../lib/web";

// Builds (never signs) a Jupiter swap for the visitor's connected wallet — the non-custodial website
// counterpart of the bot's /buy and /sell. Returns the quote alongside the tx so the UI can show what the
// trade will do before the wallet is asked to sign anything.
export async function POST(req: NextRequest) {
  const limited = await rateLimited(req, "swap", 30, 60);
  if (limited) return limited;
  const body = (await req.json().catch(() => ({}))) as {
    side?: string;
    owner?: string;
    mint?: string;
    solAmount?: number;
    percent?: number;
    tokenAmount?: number;
    slippageBps?: number;
  };
  const owner = body.owner?.trim() ?? "";
  const mint = body.mint?.trim() ?? "";
  if (!BASE58_RE.test(owner)) return corsJson({ error: "Connect a wallet first." }, 400);
  if (!BASE58_RE.test(mint)) return corsJson({ error: "That token mint doesn't look like a Solana address." }, 400);
  const slippageBps = Math.min(5000, Math.max(10, Math.round(Number(body.slippageBps ?? 300))));

  try {
    if (body.side === "buy") {
      const solAmount = Number(body.solAmount);
      if (!Number.isFinite(solAmount) || solAmount <= 0) return corsJson({ error: "Enter a positive SOL amount." }, 400);
      return corsJson(await buildSwap({ side: "buy", owner, mint, solAmount, slippageBps }));
    }
    if (body.side === "sell") {
      const percent = body.percent === undefined ? undefined : Number(body.percent);
      const tokenAmount = body.tokenAmount === undefined ? undefined : Number(body.tokenAmount);
      if (percent !== undefined && (!Number.isFinite(percent) || percent <= 0 || percent > 100)) return corsJson({ error: "Percent must be between 0 and 100." }, 400);
      if (percent === undefined && (tokenAmount === undefined || !Number.isFinite(tokenAmount) || tokenAmount <= 0)) {
        return corsJson({ error: "Enter an amount or a percent to sell." }, 400);
      }
      return corsJson(await buildSwap({ side: "sell", owner, mint, percent, tokenAmount, slippageBps }));
    }
    return corsJson({ error: "side must be buy or sell" }, 400);
  } catch (err) {
    return corsJson({ error: errorMessage(err, "Couldn't build that swap.") }, 502);
  }
}
