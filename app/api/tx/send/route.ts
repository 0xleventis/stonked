import { NextRequest } from "next/server";
import { VersionedTransaction } from "@solana/web3.js";
import { rpcConnection } from "../../../../lib/webTx";
import { corsJson } from "../../../../lib/cors";
import { errorMessage, rateLimited } from "../../../../lib/web";

const CONFIRM_DEADLINE_MS = 40_000;

// Relays a transaction the visitor's wallet has ALREADY signed through this deployment's RPC (the browser
// can't reliably use the public RPC directly — it rate-limits hard). Only ever sees signed bytes, never a
// key. Waits for confirmation up to a deadline, then reports back either way.
export async function POST(req: NextRequest) {
  const limited = await rateLimited(req, "send", 80, 60);
  if (limited) return limited;
  const body = (await req.json().catch(() => ({}))) as { tx?: string; wait?: boolean };
  if (!body.tx) return corsJson({ error: "tx is required" }, 400);

  let raw: Buffer;
  try {
    raw = Buffer.from(body.tx, "base64");
    const parsed = VersionedTransaction.deserialize(raw);
    if (parsed.signatures.length === 0 || parsed.signatures[0]!.every((b) => b === 0)) {
      return corsJson({ error: "Transaction isn't signed." }, 400);
    }
  } catch {
    return corsJson({ error: "That isn't a valid transaction." }, 400);
  }

  const connection = rpcConnection();
  let signature: string;
  try {
    signature = await connection.sendRawTransaction(raw, { skipPreflight: false, maxRetries: 3 });
  } catch (err) {
    return corsJson({ error: errorMessage(err, "Send failed.") }, 502);
  }

  // Multi-batch sends (harvests) share one blockhash, so the client fires them all without waiting on each.
  if (body.wait === false) return corsJson({ signature, confirmed: false });

  try {
    const result = await Promise.race([
      connection.confirmTransaction(signature, "confirmed"),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), CONFIRM_DEADLINE_MS)),
    ]);
    if (result === null) return corsJson({ signature, confirmed: false });
    if (result.value.err) return corsJson({ signature, confirmed: false, error: `Transaction failed on-chain: ${JSON.stringify(result.value.err)}` });
    return corsJson({ signature, confirmed: true });
  } catch {
    return corsJson({ signature, confirmed: false });
  }
}
