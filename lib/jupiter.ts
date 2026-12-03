// Jupiter's public Swap API — no API key, directly callable server-side. Same endpoints/response shapes
// already verified for the (separate) Hoodbrunos browser-side swap widget; here everything runs in Node
// instead of a browser, so the returned transaction is decoded with Buffer (not atob) and signed directly
// with a Keypair (not handed to a browser wallet extension) — see lib/trade.ts.

const JUPITER_BASE = "https://api.jup.ag/swap/v1";

export interface JupiterQuote {
  inputMint: string;
  outputMint: string;
  inAmount: string;
  outAmount: string;
  otherAmountThreshold: string;
  slippageBps: number;
  // Jupiter's quote response carries several more fields (route plan, price impact, etc.) that this
  // project never inspects directly — it just round-trips the whole object into /swap unchanged.
  [key: string]: unknown;
}

export async function getJupiterQuote(opts: {
  inputMint: string;
  outputMint: string;
  amountRaw: string | number;
  slippageBps?: number;
}): Promise<JupiterQuote> {
  const params = new URLSearchParams({
    inputMint: opts.inputMint,
    outputMint: opts.outputMint,
    amount: String(opts.amountRaw),
    slippageBps: String(opts.slippageBps ?? 100),
  });
  const res = await fetch(`${JUPITER_BASE}/quote?${params.toString()}`);
  if (!res.ok) throw new Error(`Jupiter quote failed: ${res.status} ${await res.text()}`);
  return (await res.json()) as JupiterQuote;
}

/** Returns a ready-to-sign base64 VersionedTransaction for the given quote. */
export async function getJupiterSwapTransaction(opts: {
  quoteResponse: JupiterQuote;
  userPublicKey: string;
}): Promise<{ swapTransaction: string }> {
  const res = await fetch(`${JUPITER_BASE}/swap`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      quoteResponse: opts.quoteResponse,
      userPublicKey: opts.userPublicKey,
      wrapAndUnwrapSol: true,
    }),
  });
  if (!res.ok) throw new Error(`Jupiter swap-transaction build failed: ${res.status} ${await res.text()}`);
  return (await res.json()) as { swapTransaction: string };
}
