import { Connection, Keypair, PublicKey, SystemProgram, Transaction, VersionedTransaction } from "@solana/web3.js";
import { getJupiterQuote, getJupiterSwapTransaction } from "./jupiter";

// Wrapped SOL's mint address — what Jupiter expects as inputMint/outputMint for native SOL on either
// side of a swap (it wraps/unwraps automatically, see wrapAndUnwrapSol in lib/jupiter.ts).
const SOL_MINT = "So11111111111111111111111111111111111111112";

export interface TradeResult {
  signature?: string;
  outAmountRaw?: string;
  error?: string;
}

// Same shape as lib/harvest.ts's harvestMintLive: never throw, always return a structured result — a
// failed swap (bad slippage, insufficient balance, RPC hiccup) is an expected outcome the caller has to
// report to a Telegram user or a strategy loop, not an exceptional one.
async function swap(
  connection: Connection,
  payer: Keypair,
  inputMint: string,
  outputMint: string,
  amountRaw: string | number,
  slippageBps = 100
): Promise<TradeResult> {
  try {
    const quote = await getJupiterQuote({ inputMint, outputMint, amountRaw, slippageBps });
    const { swapTransaction } = await getJupiterSwapTransaction({ quoteResponse: quote, userPublicKey: payer.publicKey.toBase58() });
    const tx = VersionedTransaction.deserialize(Buffer.from(swapTransaction, "base64"));
    tx.sign([payer]);
    const signature = await connection.sendRawTransaction(tx.serialize(), { skipPreflight: false, maxRetries: 3 });
    await connection.confirmTransaction(signature, "confirmed");
    return { signature, outAmountRaw: quote.outAmount };
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

export async function executeBuy(connection: Connection, payer: Keypair, mintStr: string, solAmountLamports: number): Promise<TradeResult> {
  return swap(connection, payer, SOL_MINT, mintStr, solAmountLamports);
}

export async function executeSell(connection: Connection, payer: Keypair, mintStr: string, tokenAmountRaw: string | number): Promise<TradeResult> {
  return swap(connection, payer, mintStr, SOL_MINT, tokenAmountRaw);
}

/** Plain SOL transfer — how a user gets funds back out of their bot-custodied deposit wallet. */
export async function executeWithdrawSol(connection: Connection, payer: Keypair, destination: string, lamports: number): Promise<TradeResult> {
  try {
    const tx = new Transaction();
    tx.add(SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: new PublicKey(destination), lamports }));
    tx.feePayer = payer.publicKey;
    const { blockhash } = await connection.getLatestBlockhash("confirmed");
    tx.recentBlockhash = blockhash;
    tx.sign(payer);
    const signature = await connection.sendRawTransaction(tx.serialize());
    await connection.confirmTransaction(signature, "confirmed");
    return { signature };
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}
