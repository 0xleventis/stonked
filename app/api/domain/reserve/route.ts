import { NextRequest } from "next/server";
import { reserveStonkName } from "../../../../lib/stonkNamesClient";
import { buildSolTransfer } from "../../../../lib/webTx";
import { corsJson } from "../../../../lib/cors";
import { BASE58_RE, errorMessage, rateLimited } from "../../../../lib/web";

const NAME_RE = /^[a-z0-9-]{1,32}$/;

// Website version of the bot's /register: reserves name.stonk for the connected wallet via the Stonk Names
// API, then returns an unsigned transfer of the EXACT reserved lamport amount for the wallet to sign — the
// exact amount is how Stonk Names matches the payment, so the visitor never has to type it by hand.
export async function POST(req: NextRequest) {
  const limited = await rateLimited(req, "reserve", 5, 60);
  if (limited) return limited;
  const body = (await req.json().catch(() => ({}))) as { name?: string; owner?: string };
  const name = (body.name ?? "").trim().toLowerCase().replace(/\.stonk$/, "");
  const owner = (body.owner ?? "").trim();
  if (!NAME_RE.test(name)) return corsJson({ error: "Names use lowercase letters, digits and hyphens (1-32 characters)." }, 400);
  if (!BASE58_RE.test(owner)) return corsJson({ error: "Connect a wallet first." }, 400);
  try {
    const reservation = await reserveStonkName(name, owner);
    const tx = await buildSolTransfer(owner, reservation.treasuryAddress, reservation.requiredLamports);
    return corsJson({ name, ...reservation, priceSol: reservation.requiredLamports / 1e9, tx });
  } catch (err) {
    return corsJson({ error: errorMessage(err, "Couldn't reserve that name.") }, 502);
  }
}
