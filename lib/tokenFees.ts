import { Keypair } from "@solana/web3.js";
import { fetchRewards } from "./stonkfunApi";
import { getJupiterQuote } from "./jupiter";

// Per-token, on-chain fee report for the website's expanded token row:
//  - the ACCURATE pending tax: summed straight from every holder account's Token-2022 withheld amount plus
//    whatever has already been harvested into the mint but not withdrawn — not stonk.fun's cached figure
//  - each recent harvest, with the holder wallets whose withheld tax it actually swept
//  - each recent withdraw, where the swept tax went, and the wallets the distributor then paid out to

const RPC_URL = process.env.SOLANA_RPC_URL || "https://api.mainnet-beta.solana.com";
const TOKEN_2022 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const MAX_LISTED = 25;

async function rpc<T>(method: string, params: unknown[]): Promise<T> {
  const res = await fetch(RPC_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const data = (await res.json()) as { result?: T; error?: { message: string } };
  if (data.error) throw new Error(data.error.message);
  return data.result as T;
}

function toBig(v: number | string | undefined): bigint {
  if (v === undefined) return 0n;
  return typeof v === "string" ? BigInt(v) : BigInt(Math.round(v));
}

let crankPubkey: string | null | undefined;
function crankAddress(): string | null {
  if (crankPubkey !== undefined) return crankPubkey;
  try {
    const raw = process.env.CRANK_KEYPAIR_JSON;
    crankPubkey = raw ? Keypair.fromSecretKey(Uint8Array.from(JSON.parse(raw) as number[])).publicKey.toBase58() : null;
  } catch {
    crankPubkey = null;
  }
  return crankPubkey;
}

export interface WalletAmount {
  owner: string;
  amount: number | null; // UI units; null where the chain doesn't record a per-wallet amount
}

export interface FeeEvent {
  signature: string;
  blockTime: string | null;
  type: "harvest" | "withdraw";
  triggeredBy: string | null;
  triggeredByBot: boolean;
  /** harvest: holder wallets whose withheld tax was swept into the mint by this tx */
  sweptWallets?: WalletAmount[];
  sweptCount?: number;
  /** withdraw: where the swept tax was sent, and how much */
  recipient?: string | null;
  withdrawnAmount?: number | null;
}

export interface PayoutTx {
  signature: string;
  blockTime: string | null;
  recipients: WalletAmount[];
  recipientCount: number;
}

export interface TokenFeeReport {
  mint: string;
  decimals: number;
  transferFeeBps: number | null;
  priceUsd: number | null;
  onchain: {
    withheldInAccounts: number;
    accountsWithWithheld: number;
    totalAccounts: number;
    withheldInMint: number;
    /** withdrawn from the mint to stonkfun's distributor, not yet swapped/paid ("on its way") */
    heldByDistributor: number;
    totalPending: number;
    totalPendingUsd: number | null;
    topPending: WalletAmount[];
  };
  stonkfun: {
    pendingTaxUsd: number;
    pendingUsd: number;
    awaitingDeliveryTokens: number | null;
    distributedUsd: number;
    payoutCount: number;
    lastPayoutAt: string | null;
    quoteSymbol: string;
    quoteMint: string;
  } | null;
  /** "ok" | "not-reward-launch" | "unavailable" (stonkfun API errored) */
  stonkfunStatus: "ok" | "not-reward-launch" | "unavailable";
  events: FeeEvent[];
  distributor: string | null;
  payouts: PayoutTx[];
  generatedAt: string;
}

interface ParsedTokenAccount {
  pubkey: string;
  account: {
    data: {
      parsed: {
        info: {
          owner: string;
          tokenAmount: { decimals: number; amount: string };
          extensions?: { extension: string; state?: { withheldAmount?: number | string } }[];
        };
      };
    };
  };
}

interface ParsedIx {
  program?: string;
  parsed?: { type: string; info?: Record<string, unknown> };
}

interface TokenBalance {
  accountIndex: number;
  mint: string;
  owner?: string;
  uiTokenAmount: { amount: string; decimals: number };
}

interface ParsedTx {
  blockTime: number | null;
  meta: { err: unknown; innerInstructions?: { instructions: ParsedIx[] }[]; preTokenBalances?: TokenBalance[]; postTokenBalances?: TokenBalance[] } | null;
  transaction: { message: { instructions: ParsedIx[]; accountKeys: { pubkey: string; signer: boolean }[] } };
}

async function getTx(sig: string): Promise<ParsedTx | null> {
  return rpc<ParsedTx | null>("getTransaction", [sig, { encoding: "jsonParsed", maxSupportedTransactionVersion: 0, commitment: "confirmed" }]).catch(() => null);
}

function allIxs(tx: ParsedTx): ParsedIx[] {
  return [...tx.transaction.message.instructions, ...(tx.meta?.innerInstructions ?? []).flatMap((i) => i.instructions)];
}

/** Positive per-owner balance changes of `mint` in a tx, excluding `exclude` (the sender). */
function receivedByOwner(tx: ParsedTx, mint: string, exclude: string | null): WalletAmount[] {
  const pre = new Map<number, bigint>();
  for (const b of tx.meta?.preTokenBalances ?? []) if (b.mint === mint) pre.set(b.accountIndex, BigInt(b.uiTokenAmount.amount));
  const out = new Map<string, number>();
  for (const b of tx.meta?.postTokenBalances ?? []) {
    if (b.mint !== mint || !b.owner || b.owner === exclude) continue;
    const delta = BigInt(b.uiTokenAmount.amount) - (pre.get(b.accountIndex) ?? 0n);
    if (delta > 0n) out.set(b.owner, (out.get(b.owner) ?? 0) + Number(delta) / 10 ** b.uiTokenAmount.decimals);
  }
  return [...out.entries()].map(([owner, amount]) => ({ owner, amount })).sort((a, b) => (b.amount ?? 0) - (a.amount ?? 0));
}

const cache = new Map<string, { at: number; report: TokenFeeReport }>();
const CACHE_MS = 45_000;

export async function getTokenFeeReport(mint: string, scanLimit = 25): Promise<TokenFeeReport> {
  const hit = cache.get(mint);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.report;

  const [accounts, mintInfo, rewards, sigs] = await Promise.all([
    rpc<ParsedTokenAccount[]>("getProgramAccounts", [TOKEN_2022, { encoding: "jsonParsed", filters: [{ memcmp: { offset: 0, bytes: mint } }] }]),
    rpc<{
      value: {
        data: {
          parsed: {
            info: {
              decimals: number;
              extensions?: { extension: string; state?: { withheldAmount?: number | string; newerTransferFee?: { transferFeeBasisPoints?: number } } }[];
            };
          };
        };
      } | null;
    }>("getAccountInfo", [mint, { encoding: "jsonParsed" }]),
    // undefined = genuinely not a reward launch; null = stonkfun's API failed (retried once).
    fetchRewards(mint).catch(() => fetchRewards(mint)).catch(() => null),
    rpc<{ signature: string; blockTime: number | null; err: unknown }[]>("getSignaturesForAddress", [mint, { limit: scanLimit }]),
  ]);

  const mintParsed = mintInfo.value?.data?.parsed?.info;
  if (!mintParsed) throw new Error("Mint not found on-chain.");
  const decimals = mintParsed.decimals;
  const feeCfg = mintParsed.extensions?.find((e) => e.extension === "transferFeeConfig");
  const withheldInMintRaw = toBig(feeCfg?.state?.withheldAmount);
  const transferFeeBps = feeCfg?.state?.newerTransferFee?.transferFeeBasisPoints ?? null;

  // Live withheld tax on every holder account, plus account -> owner (also used to name swept wallets).
  const ownerOf = new Map<string, string>();
  const pendingByOwner = new Map<string, bigint>();
  let withheldInAccountsRaw = 0n;
  for (const a of accounts) {
    const info = a.account.data.parsed?.info;
    if (!info) continue;
    ownerOf.set(a.pubkey, info.owner);
    const w = toBig(info.extensions?.find((e) => e.extension === "transferFeeAmount")?.state?.withheldAmount);
    if (w > 0n) {
      withheldInAccountsRaw += w;
      pendingByOwner.set(info.owner, (pendingByOwner.get(info.owner) ?? 0n) + w);
    }
  }
  const scale = 10 ** decimals;
  const withheldInAccounts = Number(withheldInAccountsRaw) / scale;
  const withheldInMint = Number(withheldInMintRaw) / scale;

  // Recent harvest / withdraw transactions on this mint.
  const crank = crankAddress();
  const events: FeeEvent[] = [];
  const txs = await Promise.all(sigs.filter((s) => !s.err).map(async (s) => ({ sig: s.signature, tx: await getTx(s.signature) })));
  for (const { sig, tx } of txs) {
    if (!tx || tx.meta?.err) continue;
    const ixs = allIxs(tx);
    const withdraw = ixs.find((i) => i.parsed?.type === "withdrawWithheldTokensFromMint" || i.parsed?.type === "withdrawWithheldTokensFromAccounts");
    const harvests = ixs.filter((i) => i.parsed?.type === "harvestWithheldTokensToMint");
    if (!withdraw && harvests.length === 0) continue;
    const triggeredBy = tx.transaction.message.accountKeys.find((k) => k.signer)?.pubkey ?? null;
    const base = {
      signature: sig,
      blockTime: tx.blockTime ? new Date(tx.blockTime * 1000).toISOString() : null,
      triggeredBy,
      triggeredByBot: !!crank && triggeredBy === crank,
    };
    if (withdraw) {
      const info = withdraw.parsed?.info ?? {};
      const dest = (info.feeRecipient ?? info.destination) as string | undefined;
      const recipientOwner = dest ? (ownerOf.get(dest) ?? null) : null;
      const received = receivedByOwner(tx, mint, null);
      const match = recipientOwner ? received.find((r) => r.owner === recipientOwner) : received[0];
      events.push({ ...base, type: "withdraw", recipient: recipientOwner ?? match?.owner ?? dest ?? null, withdrawnAmount: match?.amount ?? null });
    } else {
      const sources = harvests.flatMap((h) => ((h.parsed?.info?.sourceAccounts as string[] | undefined) ?? []));
      const owners = [...new Set(sources.map((s) => ownerOf.get(s) ?? s))];
      events.push({
        ...base,
        type: "harvest",
        sweptCount: owners.length,
        sweptWallets: owners.slice(0, MAX_LISTED).map((owner) => ({ owner, amount: null })),
      });
    }
  }

  // Payout recipients: the most recent withdraw's recipient is stonk.fun's distributor for this token.
  // Its own following transactions that send the quote asset out are the actual holder payouts.
  // Its own following transactions that send the quote asset out are the actual holder payouts. The same
  // distributor can serve several tokens paying the same asset, so recipients are narrowed to wallets that
  // actually hold THIS token — anyone else was paid for a different token.
  const distributor = events.find((e) => e.type === "withdraw")?.recipient ?? null;
  const holders = new Set(ownerOf.values());
  let heldByDistributorRaw = 0n;
  if (distributor) {
    for (const a of accounts) {
      const info = a.account.data.parsed?.info;
      if (info?.owner === distributor) heldByDistributorRaw += BigInt(info.tokenAmount.amount);
    }
  }
  const heldByDistributor = Number(heldByDistributorRaw) / scale;
  const totalPending = withheldInAccounts + withheldInMint + heldByDistributor;

  // Price from a live Jupiter quote sized to the real pending amount (what it would actually swap for),
  // falling back to stonkfun's own implied USD/token ratio only if there's no route.
  let priceUsd: number | null = null;
  try {
    const quoteRaw = BigInt(Math.max(Math.round(totalPending * scale), scale));
    const q = await getJupiterQuote({ inputMint: mint, outputMint: USDC_MINT, amountRaw: quoteRaw.toString(), slippageBps: 300 });
    priceUsd = Number(q.outAmount) / 1e6 / (Number(quoteRaw) / scale);
  } catch {
    if (rewards && rewards.pendingTaxTokens > 0 && rewards.pendingTaxUsd > 0) priceUsd = rewards.pendingTaxUsd / rewards.pendingTaxTokens;
  }

  const payouts: PayoutTx[] = [];
  if (distributor && rewards?.quoteMint) {
    const dSigs = await rpc<{ signature: string; err: unknown }[]>("getSignaturesForAddress", [distributor, { limit: 25 }]).catch(() => []);
    const dTxs = await Promise.all(dSigs.filter((s) => !s.err).map(async (s) => ({ sig: s.signature, tx: await getTx(s.signature) })));
    for (const { sig, tx } of dTxs) {
      if (!tx || tx.meta?.err) continue;
      const recipients = receivedByOwner(tx, rewards.quoteMint, distributor).filter((r) => holders.has(r.owner));
      if (recipients.length === 0) continue;
      payouts.push({
        signature: sig,
        blockTime: tx.blockTime ? new Date(tx.blockTime * 1000).toISOString() : null,
        recipients: recipients.slice(0, MAX_LISTED),
        recipientCount: recipients.length,
      });
    }
  }

  const report: TokenFeeReport = {
    mint,
    decimals,
    transferFeeBps,
    priceUsd,
    onchain: {
      withheldInAccounts,
      accountsWithWithheld: pendingByOwner.size,
      totalAccounts: accounts.length,
      withheldInMint,
      heldByDistributor,
      totalPending,
      totalPendingUsd: priceUsd === null ? null : totalPending * priceUsd,
      topPending: [...pendingByOwner.entries()]
        .sort((a, b) => (b[1] > a[1] ? 1 : b[1] < a[1] ? -1 : 0))
        .slice(0, 10)
        .map(([owner, raw]) => ({ owner, amount: Number(raw) / scale })),
    },
    stonkfun: rewards
      ? {
          pendingTaxUsd: rewards.pendingTaxUsd,
          pendingUsd: rewards.pendingUsd,
          awaitingDeliveryTokens: rewards.awaitingDeliveryTokens ?? null,
          distributedUsd: rewards.distributedUsd,
          payoutCount: rewards.payoutCount,
          lastPayoutAt: rewards.lastPayoutAt,
          quoteSymbol: rewards.quoteSymbol,
          quoteMint: rewards.quoteMint,
        }
      : null,
    stonkfunStatus: rewards ? "ok" : rewards === null ? "unavailable" : "not-reward-launch",
    events,
    distributor,
    payouts,
    generatedAt: new Date().toISOString(),
  };
  cache.set(mint, { at: Date.now(), report });
  if (cache.size > 200) cache.delete(cache.keys().next().value!);
  return report;
}
