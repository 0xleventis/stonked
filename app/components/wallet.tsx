"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { VersionedTransaction } from "@solana/web3.js";

// Minimal injected-wallet support (Phantom, Solflare, Backpack all expose this same shape) — no wallet-
// adapter dependency. The site only ever asks the wallet to SIGN; the signed bytes are relayed through
// /api/tx/send so the browser never needs its own RPC endpoint.

interface InjectedProvider {
  publicKey?: { toString(): string } | null;
  isConnected?: boolean;
  connect(opts?: { onlyIfTrusted?: boolean }): Promise<unknown>;
  disconnect(): Promise<void>;
  signTransaction(tx: VersionedTransaction): Promise<VersionedTransaction>;
  signAllTransactions(txs: VersionedTransaction[]): Promise<VersionedTransaction[]>;
  on?(event: string, cb: (...args: unknown[]) => void): void;
  off?(event: string, cb: (...args: unknown[]) => void): void;
}

interface WalletOption {
  id: string;
  name: string;
  installUrl: string;
  get(): InjectedProvider | undefined;
}

type W = Window & {
  phantom?: { solana?: InjectedProvider & { isPhantom?: boolean } };
  solflare?: InjectedProvider & { isSolflare?: boolean };
  backpack?: InjectedProvider;
};

export const WALLETS: WalletOption[] = [
  { id: "phantom", name: "Phantom", installUrl: "https://phantom.com/download", get: () => (window as W).phantom?.solana },
  { id: "solflare", name: "Solflare", installUrl: "https://solflare.com/download", get: () => (window as W).solflare },
  { id: "backpack", name: "Backpack", installUrl: "https://backpack.app/download", get: () => (window as W).backpack },
];

const LAST_WALLET_KEY = "stonked-wallet";

function b64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
function bytesToB64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]!);
  return btoa(bin);
}

export interface SendResult {
  signature: string;
  confirmed: boolean;
  error?: string;
}

async function relay(signed: VersionedTransaction, wait: boolean): Promise<SendResult> {
  const res = await fetch("/api/tx/send", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ tx: bytesToB64(signed.serialize()), wait }),
  });
  const data = (await res.json().catch(() => ({}))) as Partial<SendResult> & { error?: string };
  if (!data.signature) throw new Error(data.error ?? `Send failed (${res.status}).`);
  return { signature: data.signature, confirmed: !!data.confirmed, error: data.error };
}

interface WalletCtx {
  address: string | null;
  walletName: string | null;
  connecting: boolean;
  available: WalletOption[];
  connect(id: string): Promise<void>;
  disconnect(): Promise<void>;
  /** Signs base64 unsigned txs in one wallet prompt, then relays them one by one. */
  signAndSend(txsB64: string[], onProgress?: (done: number, total: number) => void): Promise<SendResult[]>;
}

const Ctx = createContext<WalletCtx | null>(null);

export function WalletProvider({ children }: { children: ReactNode }) {
  const [provider, setProvider] = useState<InjectedProvider | null>(null);
  const [walletName, setWalletName] = useState<string | null>(null);
  const [address, setAddress] = useState<string | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [available, setAvailable] = useState<WalletOption[]>([]);

  useEffect(() => {
    // Extensions inject a moment after load, so look again shortly after mount.
    const detect = () => setAvailable(WALLETS.filter((w) => !!w.get()));
    detect();
    const t = setTimeout(detect, 600);
    return () => clearTimeout(t);
  }, []);

  const connect = useCallback(async (id: string) => {
    const opt = WALLETS.find((w) => w.id === id);
    const p = opt?.get();
    if (!opt || !p) {
      if (opt) window.open(opt.installUrl, "_blank", "noopener");
      return;
    }
    setConnecting(true);
    try {
      await p.connect();
      const pk = p.publicKey?.toString();
      if (!pk) throw new Error("Wallet didn't return an address.");
      setProvider(p);
      setWalletName(opt.name);
      setAddress(pk);
      try {
        localStorage.setItem(LAST_WALLET_KEY, id);
      } catch {}
    } finally {
      setConnecting(false);
    }
  }, []);

  // Silent reconnect for a wallet the visitor already approved on a previous visit.
  useEffect(() => {
    let id: string | null = null;
    try {
      id = localStorage.getItem(LAST_WALLET_KEY);
    } catch {}
    if (!id) return;
    const t = setTimeout(() => {
      const opt = WALLETS.find((w) => w.id === id);
      const p = opt?.get();
      if (!opt || !p) return;
      p.connect({ onlyIfTrusted: true })
        .then(() => {
          const pk = p.publicKey?.toString();
          if (pk) {
            setProvider(p);
            setWalletName(opt.name);
            setAddress(pk);
          }
        })
        .catch(() => {});
    }, 700);
    return () => clearTimeout(t);
  }, []);

  // Follow account switches inside the wallet extension.
  useEffect(() => {
    if (!provider?.on) return;
    const onChange = () => setAddress(provider.publicKey?.toString() ?? null);
    const onDisconnect = () => setAddress(null);
    provider.on("accountChanged", onChange);
    provider.on("disconnect", onDisconnect);
    return () => {
      provider.off?.("accountChanged", onChange);
      provider.off?.("disconnect", onDisconnect);
    };
  }, [provider]);

  const disconnect = useCallback(async () => {
    await provider?.disconnect().catch(() => {});
    setProvider(null);
    setAddress(null);
    setWalletName(null);
    try {
      localStorage.removeItem(LAST_WALLET_KEY);
    } catch {}
  }, [provider]);

  const signAndSend = useCallback(
    async (txsB64: string[], onProgress?: (done: number, total: number) => void) => {
      if (!provider || !address) throw new Error("Connect a wallet first.");
      const txs = txsB64.map((t) => VersionedTransaction.deserialize(b64ToBytes(t)));
      const signed = txs.length === 1 ? [await provider.signTransaction(txs[0]!)] : await provider.signAllTransactions(txs);
      const results: SendResult[] = [];
      for (let i = 0; i < signed.length; i++) {
        try {
          results.push(await relay(signed[i]!, signed.length === 1));
        } catch (err) {
          results.push({ signature: "", confirmed: false, error: err instanceof Error ? err.message : String(err) });
        }
        onProgress?.(i + 1, signed.length);
      }
      return results;
    },
    [provider, address]
  );

  const value = useMemo(
    () => ({ address, walletName, connecting, available, connect, disconnect, signAndSend }),
    [address, walletName, connecting, available, connect, disconnect, signAndSend]
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useWallet(): WalletCtx {
  const ctx = useContext(Ctx);
  if (!ctx) throw new Error("useWallet must be used inside WalletProvider");
  return ctx;
}

export function shortAddr(a: string): string {
  return `${a.slice(0, 4)}…${a.slice(-4)}`;
}

export function WalletButton() {
  const { address, walletName, connecting, available, connect, disconnect } = useWallet();
  const [open, setOpen] = useState(false);

  if (address) {
    return (
      <button className="theme-toggle wallet-btn on" title={`Connected with ${walletName} — click to disconnect`} onClick={() => disconnect()}>
        <span className="live-dot" /> {shortAddr(address)}
      </button>
    );
  }
  return (
    <div className="wallet-menu-wrap">
      <button className="theme-toggle wallet-btn" disabled={connecting} onClick={() => setOpen((o) => !o)}>
        {connecting ? "Connecting…" : "Connect wallet"}
      </button>
      {open && (
        <div className="wallet-menu" onMouseLeave={() => setOpen(false)}>
          {WALLETS.map((w) => {
            const installed = available.some((a) => a.id === w.id);
            return (
              <button
                key={w.id}
                className="wallet-menu-item"
                onClick={() => {
                  setOpen(false);
                  connect(w.id).catch(() => {});
                }}
              >
                {w.name}
                <span className="faint">{installed ? "detected" : "install ↗"}</span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
