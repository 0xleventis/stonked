import {
  ComputeBudgetProgram,
  Connection,
  PublicKey,
  SystemProgram,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";
import { TOKEN_2022_PROGRAM_ID, createHarvestWithheldTokensToMintInstruction } from "@solana/spl-token";
import { getJupiterQuote, getJupiterSwapTransaction } from "./jupiter";
import { getMintDecimals, getTokenAccountRawBalance } from "./solana";

// Non-custodial counterparts of lib/trade.ts and lib/harvest.ts for the website: every function here only
// BUILDS an unsigned transaction with the visitor's own wallet as fee payer/signer and hands it back as
// base64. The browser wallet (Phantom/Solflare/Backpack) signs it — this server never holds a key for any
// website user, and nothing here spends from the crank wallet.

export const SOL_MINT = "So11111111111111111111111111111111111111112";
const ACCOUNTS_PER_BATCH = 20;
export const WEB_HARVEST_MAX_ACCOUNTS = 1000;

export function rpcConnection(): Connection {
  return new Connection(process.env.SOLANA_RPC_URL || "https://api.mainnet-beta.solana.com", "confirmed");
}

function toBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

async function buildV0(connection: Connection, payer: PublicKey, instructions: TransactionInstruction[]): Promise<string> {
  const { blockhash } = await connection.getLatestBlockhash("confirmed");
  const message = new TransactionMessage({ payerKey: payer, recentBlockhash: blockhash, instructions }).compileToV0Message();
  return toBase64(new VersionedTransaction(message).serialize());
}

export interface SwapBuild {
  tx: string;
  inAmountRaw: string;
  outAmountRaw: string;
  minOutRaw: string;
  inDecimals: number;
  outDecimals: number;
  priceImpactPct: number | null;
}

export type SwapRequest =
  | { side: "buy"; owner: string; mint: string; solAmount: number; slippageBps: number }
  | { side: "sell"; owner: string; mint: string; percent?: number; tokenAmount?: number; slippageBps: number };

export async function buildSwap(req: SwapRequest): Promise<SwapBuild> {
  const tokenDecimals = await getMintDecimals(req.mint);
  let inputMint: string, outputMint: string, amountRaw: bigint, inDecimals: number, outDecimals: number;

  if (req.side === "buy") {
    inputMint = SOL_MINT;
    outputMint = req.mint;
    amountRaw = BigInt(Math.round(req.solAmount * 1e9));
    inDecimals = 9;
    outDecimals = tokenDecimals;
  } else {
    inputMint = req.mint;
    outputMint = SOL_MINT;
    inDecimals = tokenDecimals;
    outDecimals = 9;
    const balance = BigInt(await getTokenAccountRawBalance(req.owner, req.mint));
    if (req.percent !== undefined) {
      amountRaw = (balance * BigInt(Math.round(req.percent * 100))) / 10000n;
    } else {
      amountRaw = BigInt(Math.round((req.tokenAmount ?? 0) * 10 ** tokenDecimals));
    }
    if (amountRaw > balance) throw new Error("You don't hold that much of this token.");
  }
  if (amountRaw <= 0n) throw new Error(req.side === "sell" ? "Nothing to sell — this wallet holds none of that token." : "Amount must be above zero.");

  // Jupiter doesn't index every stonkfun pool (confirmed live: TOKEN_NOT_TRADABLE even for $STONKED) —
  // say so plainly instead of surfacing Jupiter's raw 400 body.
  const quote = await getJupiterQuote({ inputMint, outputMint, amountRaw: amountRaw.toString(), slippageBps: req.slippageBps }).catch((err: unknown) => {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes("TOKEN_NOT_TRADABLE") || msg.includes("NO_ROUTES_FOUND") || msg.includes("COULD_NOT_FIND_ANY_ROUTE")) {
      throw new Error("NOT_ROUTABLE: Jupiter can't route this token yet — trade it directly on stonkfun.");
    }
    throw err;
  });
  const { swapTransaction } = await getJupiterSwapTransaction({ quoteResponse: quote, userPublicKey: req.owner });
  const impact = Number(quote.priceImpactPct);
  return {
    tx: swapTransaction,
    inAmountRaw: quote.inAmount,
    outAmountRaw: quote.outAmount,
    minOutRaw: quote.otherAmountThreshold,
    inDecimals,
    outDecimals,
    priceImpactPct: Number.isFinite(impact) ? impact : null,
  };
}

/** Plain SOL transfer from the visitor's wallet — used to pay a .stonk name reservation, whose exact
 * lamport amount is how the Stonk Names service matches the payment to the name. */
export async function buildSolTransfer(from: string, to: string, lamports: number): Promise<string> {
  const connection = rpcConnection();
  const payer = new PublicKey(from);
  return buildV0(connection, payer, [SystemProgram.transfer({ fromPubkey: payer, toPubkey: new PublicKey(to), lamports })]);
}

/** Same permissionless harvestWithheldTokensToMint sweep the /harvest command sends, but split into
 * batches with the VISITOR as fee payer — anyone can harvest any Token-2022 mint, so the website doesn't
 * need to (and doesn't) spend the shared crank wallet's SOL on behalf of anonymous visitors. */
export async function buildHarvest(owner: string, mintStr: string): Promise<{ accountCount: number; txs: string[] }> {
  const connection = rpcConnection();
  const mint = new PublicKey(mintStr);
  const payer = new PublicKey(owner);
  const accounts = (
    await connection.getProgramAccounts(TOKEN_2022_PROGRAM_ID, {
      filters: [{ memcmp: { offset: 0, bytes: mint.toBase58() } }],
      dataSlice: { offset: 0, length: 0 },
    })
  ).map((a) => a.pubkey);

  if (accounts.length === 0) return { accountCount: 0, txs: [] };
  if (accounts.length > WEB_HARVEST_MAX_ACCOUNTS) {
    throw new Error(`${accounts.length.toLocaleString()} holder accounts is over the ${WEB_HARVEST_MAX_ACCOUNTS}-account limit for a one-click harvest.`);
  }

  const { blockhash } = await connection.getLatestBlockhash("confirmed");
  const txs: string[] = [];
  for (let i = 0; i < accounts.length; i += ACCOUNTS_PER_BATCH) {
    const batch = accounts.slice(i, i + ACCOUNTS_PER_BATCH);
    const message = new TransactionMessage({
      payerKey: payer,
      recentBlockhash: blockhash,
      instructions: [
        ComputeBudgetProgram.setComputeUnitLimit({ units: 40_000 + batch.length * 3_000 }),
        createHarvestWithheldTokensToMintInstruction(mint, batch, TOKEN_2022_PROGRAM_ID),
      ],
    }).compileToV0Message();
    txs.push(toBase64(new VersionedTransaction(message).serialize()));
  }
  return { accountCount: accounts.length, txs };
}
