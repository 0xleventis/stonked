// Client for the Stonk Names service (github.com/0xleventis/stonk-names, deployed separately at
// https://stonk-names.vercel.app) — the .stonk naming service used to live inside this project, but was
// spun out into its own product with its own repo, deployment, and signing key. This bot is now just a
// consumer of its public API, same convention as lib/jupiter.ts/lib/stonkfunApi.ts talking to any other
// external service — it no longer holds the domain-authority key at all.

const BASE_URL = process.env.STONK_NAMES_API_URL ?? "https://stonk-names.vercel.app";

export interface StonkNameCheck {
  available: boolean;
  priceLamports: number;
}

export async function checkStonkName(name: string): Promise<StonkNameCheck | null> {
  const res = await fetch(`${BASE_URL}/api/check?name=${encodeURIComponent(name)}`);
  if (!res.ok) return null;
  const data = (await res.json()) as { available?: boolean; priceLamports?: number; error?: string };
  if (data.error || data.available === undefined || data.priceLamports === undefined) return null;
  return { available: data.available, priceLamports: data.priceLamports };
}

/** Resolves "name" (no ".stonk" suffix) to its owning wallet address, or null if unregistered/unreachable. */
export async function resolveStonkName(name: string): Promise<string | null> {
  try {
    const res = await fetch(`${BASE_URL}/api/status?name=${encodeURIComponent(name)}`);
    if (!res.ok) return null;
    const data = (await res.json()) as { registered?: boolean; owner?: string | null };
    return data.registered ? (data.owner ?? null) : null;
  } catch {
    return null;
  }
}

export interface StonkNameReservation {
  treasuryAddress: string;
  requiredLamports: number;
  expiresInMinutes: number;
}

export async function reserveStonkName(name: string, ownerAddress: string): Promise<StonkNameReservation> {
  const res = await fetch(`${BASE_URL}/api/reserve`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, ownerAddress }),
  });
  const data = (await res.json()) as StonkNameReservation & { error?: string };
  if (!res.ok || data.error) throw new Error(data.error ?? "Failed to start reservation.");
  return data;
}

// Duplicated from lib/subscribe.ts's BASE58_ADDRESS_RE rather than imported — subscribe.ts itself imports
// resolveStonkName from this file, and importing the regex back from there would make a circular import.
// It's a stable one-line constant, not worth restructuring either file to share it.
const BASE58_ADDRESS_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const STONK_DOMAIN_RE = /^([a-z0-9-]{1,32})\.stonk$/i;

/** The one function every wallet-address input in the bot uses: a plain address passes straight through
 * (no network call — still the overwhelming majority of real input), a "name.stonk" input resolves via
 * the Stonk Names service, and anything else is null. */
export async function resolveWalletOrDomain(input: string): Promise<string | null> {
  if (BASE58_ADDRESS_RE.test(input)) return input;
  const match = STONK_DOMAIN_RE.exec(input.trim());
  if (!match) return null;
  return resolveStonkName(match[1]!.toLowerCase());
}
