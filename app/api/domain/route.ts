import { NextRequest } from "next/server";
import { checkStonkName, resolveStonkName } from "../../../lib/stonkNamesClient";
import { corsJson, corsOptions } from "../../../lib/cors";
import { errorMessage } from "../../../lib/web";

export async function OPTIONS() {
  return corsOptions();
}

const NAME_RE = /^[a-z0-9-]{1,32}$/;

// Website version of the bot's /domain: who owns name.stonk, or what it costs if it's free.
export async function GET(req: NextRequest) {
  const name = (req.nextUrl.searchParams.get("name") ?? "").trim().toLowerCase().replace(/\.stonk$/, "");
  if (!NAME_RE.test(name)) return corsJson({ error: "Names use lowercase letters, digits and hyphens (1-32 characters)." }, 400);
  try {
    const owner = await resolveStonkName(name);
    if (owner) return corsJson({ name, registered: true, owner });
    const check = await checkStonkName(name);
    return corsJson({ name, registered: false, available: check?.available ?? null, priceSol: check ? check.priceLamports / 1e9 : null });
  } catch (err) {
    return corsJson({ error: errorMessage(err, "Name lookup failed.") }, 502);
  }
}
