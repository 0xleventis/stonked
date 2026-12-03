import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

// AES-256-GCM at-rest encryption for per-user deposit wallet secret keys before they ever touch Redis.
// Nothing else in this repo encrypts a secret at rest (CRANK_KEYPAIR_JSON is plaintext-in-env, but that's
// a single shared operator wallet — a per-Telegram-user secret stored in a shared Redis instance needs
// real encryption). WALLET_ENCRYPTION_KEY must be a 32-byte key, hex-encoded (64 hex chars), generated
// once and set only in the deployment's env — never committed, never logged.

function getKey(): Buffer {
  const hex = process.env.WALLET_ENCRYPTION_KEY;
  if (!hex) throw new Error("WALLET_ENCRYPTION_KEY not set — required to encrypt/decrypt deposit wallet keys.");
  const key = Buffer.from(hex, "hex");
  if (key.length !== 32) throw new Error("WALLET_ENCRYPTION_KEY must decode to exactly 32 bytes (64 hex characters).");
  return key;
}

/** Encrypts a raw Solana secret key (64 bytes) for storage. Packs a fresh random IV + auth tag +
 * ciphertext into one "iv:tag:data" hex string so decryptSecretKey needs nothing else to unpack it. */
export function encryptSecretKey(secretKey: Uint8Array): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", getKey(), iv);
  const ciphertext = Buffer.concat([cipher.update(secretKey), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `${iv.toString("hex")}:${authTag.toString("hex")}:${ciphertext.toString("hex")}`;
}

export function decryptSecretKey(packed: string): Uint8Array {
  const [ivHex, tagHex, dataHex] = packed.split(":");
  if (!ivHex || !tagHex || !dataHex) throw new Error("Malformed encrypted secret key.");
  const decipher = createDecipheriv("aes-256-gcm", getKey(), Buffer.from(ivHex, "hex"));
  decipher.setAuthTag(Buffer.from(tagHex, "hex"));
  const plaintext = Buffer.concat([decipher.update(Buffer.from(dataHex, "hex")), decipher.final()]);
  return new Uint8Array(plaintext);
}
