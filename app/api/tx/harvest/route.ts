import { NextRequest } from "next/server";
import { buildHarvest } from "../../../../lib/webTx";
import { corsJson } from "../../../../lib/cors";
import { BASE58_RE, errorMessage, rateLimited } from "../../../../lib/web";

// Website version of the bot's /harvest — except the visitor's own wallet signs and pays the (tiny) fees,
// so anonymous web traffic can never drain the shared crank wallet. Harvesting is permissionless on-chain.
export async function POST(req: NextRequest) {
  const limited = await rateLimited(req, "harvest", 6, 60);
  if (limited) return limited;
  const body = (await req.json().catch(() => ({}))) as { owner?: string; mint?: string };
  const owner = body.owner?.trim() ?? "";
  const mint = body.mint?.trim() ?? "";
  if (!BASE58_RE.test(owner)) return corsJson({ error: "Connect a wallet first." }, 400);
  if (!BASE58_RE.test(mint)) return corsJson({ error: "That token mint doesn't look like a Solana address." }, 400);
  try {
    return corsJson(await buildHarvest(owner, mint));
  } catch (err) {
    return corsJson({ error: errorMessage(err, "Couldn't build the harvest.") }, 502);
  }
}
