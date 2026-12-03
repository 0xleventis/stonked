import { Connection, Keypair, PublicKey, Transaction, ComputeBudgetProgram, sendAndConfirmRawTransaction } from "@solana/web3.js";
import { TOKEN_2022_PROGRAM_ID, createHarvestWithheldTokensToMintInstruction } from "@solana/spl-token";

// Lean, on-demand version of scripts/harvestCrank.ts's core loop — used by the Telegram /harvest command,
// which needs to call this as a function (and get structured results back), not shell out to the CLI
// script. Deliberately doesn't duplicate that script's per-account withheld-tax snapshot logging (a nice-
// to-have for the CLI's own console output, not needed for a bot reply); everything else about how a
// harvest is actually built and sent is the same.

const ACCOUNTS_PER_BATCH = 20;
// Tighter than the CLI's own 500 default, on purpose — this runs inside one Telegram webhook request, so
// it has to finish inside that function's time limit. A mint too big for this (e.g. the 4,731-account one
// harvested by hand earlier) still goes through the CLI script directly, not this path.
const DEFAULT_MAX_ACCOUNTS = 500;

/** Loads the crank wallet from CRANK_KEYPAIR_JSON (a JSON array of the secret key bytes, same format the
 * CLI script reads from a local file) — the only way the deployed webhook, which has no access to the
 * local filesystem's keypair file, can sign anything. Treat this env var with the same care as the
 * Telegram bot token: it directly controls the crank wallet's funds. */
export function loadCrankKeypairFromEnv(): Keypair {
  const raw = process.env.CRANK_KEYPAIR_JSON;
  if (!raw) throw new Error("CRANK_KEYPAIR_JSON not set.");
  const arr = JSON.parse(raw) as number[];
  return Keypair.fromSecretKey(Uint8Array.from(arr));
}

async function fetchAllTokenAccounts(connection: Connection, mint: PublicKey): Promise<PublicKey[]> {
  const accounts = await connection.getProgramAccounts(TOKEN_2022_PROGRAM_ID, {
    filters: [{ memcmp: { offset: 0, bytes: mint.toBase58() } }],
    dataSlice: { offset: 0, length: 0 },
  });
  return accounts.map((a) => a.pubkey);
}

function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

export interface HarvestBatchResult {
  batch: number;
  totalBatches: number;
  accountCount: number;
  signature?: string;
  error?: string;
}

export interface HarvestResult {
  mint: string;
  accountCount: number;
  batches: HarvestBatchResult[];
}

export async function harvestMintLive(connection: Connection, payer: Keypair, mintStr: string, maxAccounts = DEFAULT_MAX_ACCOUNTS): Promise<HarvestResult> {
  const mint = new PublicKey(mintStr);
  const accounts = await fetchAllTokenAccounts(connection, mint);
  if (accounts.length === 0) return { mint: mintStr, accountCount: 0, batches: [] };
  if (accounts.length > maxAccounts) {
    throw new Error(`${accounts.length} accounts exceeds the ${maxAccounts}-account limit for a bot-triggered harvest — ask for this one directly instead.`);
  }

  const batches = chunk(accounts, ACCOUNTS_PER_BATCH);
  const results: HarvestBatchResult[] = [];

  for (let i = 0; i < batches.length; i++) {
    const batch = batches[i]!;
    try {
      const tx = new Transaction();
      tx.add(ComputeBudgetProgram.setComputeUnitLimit({ units: 40_000 + batch.length * 3_000 }));
      tx.add(createHarvestWithheldTokensToMintInstruction(mint, batch, TOKEN_2022_PROGRAM_ID));
      tx.feePayer = payer.publicKey;
      const { blockhash } = await connection.getLatestBlockhash("confirmed");
      tx.recentBlockhash = blockhash;
      tx.sign(payer);
      const sig = await sendAndConfirmRawTransaction(connection, tx.serialize(), { commitment: "confirmed" });
      results.push({ batch: i + 1, totalBatches: batches.length, accountCount: batch.length, signature: sig });
    } catch (err) {
      results.push({ batch: i + 1, totalBatches: batches.length, accountCount: batch.length, error: err instanceof Error ? err.message : String(err) });
    }
  }

  return { mint: mintStr, accountCount: accounts.length, batches: results };
}
