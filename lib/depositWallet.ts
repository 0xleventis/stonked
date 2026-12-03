import { Keypair } from "@solana/web3.js";
import bs58 from "bs58";
import { getDepositWalletRecord, setDepositWalletRecord } from "./store";
import { encryptSecretKey, decryptSecretKey } from "./walletCrypto";

/** Bot-custodied per-chat trading wallet: generated once on first use (/deposit, /buy, /balance), then
 * reused. Isolates risk to only what a user deliberately sends here — never touches any wallet they
 * already own (see /premium's contrast: that one just watches for a payment, no custody involved). */
export async function getOrCreateDepositWallet(chatId: string): Promise<Keypair> {
  const existing = await getDepositWalletRecord(chatId);
  if (existing) return Keypair.fromSecretKey(decryptSecretKey(existing.encryptedSecretKey));

  const kp = Keypair.generate();
  await setDepositWalletRecord(chatId, {
    publicKey: kp.publicKey.toBase58(),
    encryptedSecretKey: encryptSecretKey(kp.secretKey),
  });
  return kp;
}

/** Public-key-only read for display (e.g. /balance before any wallet has been created yet) — never
 * decrypts anything. */
export async function getDepositWalletAddress(chatId: string): Promise<string | null> {
  const record = await getDepositWalletRecord(chatId);
  return record?.publicKey ?? null;
}

/** Base58-encoded secret key — the format Phantom/Solflare/Backpack expect for "import private key",
 * so a user can move their bot-custodied wallet into their own wallet app at any time. Only ever called
 * on an explicit /export request the user typed themselves, never surfaced anywhere else. Null if they
 * don't have a deposit wallet yet (nothing to export). */
export async function exportDepositWalletSecretKey(chatId: string): Promise<string | null> {
  const record = await getDepositWalletRecord(chatId);
  if (!record) return null;
  return bs58.encode(decryptSecretKey(record.encryptedSecretKey));
}
