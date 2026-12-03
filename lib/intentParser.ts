import Anthropic from "@anthropic-ai/sdk";

// Lets a message that doesn't match any exact /command or pasted address (e.g. "buy me $10 of <mint>")
// still resolve to one of this bot's EXISTING commands — never a new capability, just a friendlier way to
// trigger the same ones. Mirrors o1-creator-bot's analyzeImageForLaunch pattern (src/api/anthropicClient.ts):
// a tool-forced Claude call that either produces a well-formed result or (here) declines outright, never a
// half-guessed one. Optional end-to-end — with no ANTHROPIC_API_KEY set, callers skip this entirely and the
// bot's behavior is exactly what it was before this file existed.

export function intentParsingConfigured(): boolean {
  return Boolean(process.env.ANTHROPIC_API_KEY);
}

let client: Anthropic | undefined;
function anthropic(): Anthropic {
  if (!client) client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY! });
  return client;
}

const MODEL = "claude-sonnet-5";

export type IntentAction =
  | "buy"
  | "sell"
  | "withdraw"
  | "portfolio"
  | "balance"
  | "deposit"
  | "premium"
  | "check"
  | "list"
  | "remove"
  | "export"
  | "none";

export interface ParsedIntent {
  action: IntentAction;
  mint?: string;
  solAmount?: number;
  sellAmountOrPercent?: string;
  destination?: string;
}

const RESOLVE_INTENT_TOOL = {
  name: "resolve_intent",
  description:
    "Map the user's free-text message onto one of this Solana trading bot's existing commands — ONLY if you're confident. " +
    "Use action \"none\" if the message is unclear, off-topic, or is missing information you'd otherwise have to guess (e.g. " +
    "\"buy this token\" with no address or amount actually present in the message). Never invent a mint address, amount, or " +
    "destination that isn't explicitly written in the message itself.",
  input_schema: {
    type: "object" as const,
    properties: {
      action: {
        type: "string" as const,
        enum: ["buy", "sell", "withdraw", "portfolio", "balance", "deposit", "premium", "check", "list", "remove", "export", "none"],
        description: "Which command this message is asking for, or \"none\" if unclear.",
      },
      mint: { type: "string" as const, description: "A Solana token mint address literally present in the message, if any." },
      solAmount: { type: "number" as const, description: "A SOL amount for buy/withdraw, only if a number is explicitly stated." },
      sellAmountOrPercent: { type: "string" as const, description: "An amount or a percent like \"50%\" for sell, only if explicitly stated." },
      destination: { type: "string" as const, description: "A destination wallet address for withdraw, only if explicitly present." },
    },
    required: ["action"],
  },
};

/** Returns null whenever the model isn't confident (including when it declines to call the tool at all) —
 * callers must treat null exactly like "didn't match anything," the same as a regex parser returning
 * undefined. Never throws on a malformed/low-confidence result; only a genuine API failure propagates. */
export async function parseIntent(text: string): Promise<ParsedIntent | null> {
  const res = await anthropic().messages.create({
    model: MODEL,
    max_tokens: 300,
    tools: [RESOLVE_INTENT_TOOL],
    tool_choice: { type: "auto" }, // not forced — the model can simply say nothing when unsure, rather than being coerced into a guess
    messages: [{ role: "user", content: text }],
  });

  const toolUse = res.content.find((block) => block.type === "tool_use");
  if (!toolUse || toolUse.type !== "tool_use") return null;

  const input = toolUse.input as Partial<ParsedIntent>;
  if (!input.action || input.action === "none") return null;

  return {
    action: input.action,
    mint: input.mint,
    solAmount: input.solAmount,
    sellAmountOrPercent: input.sellAmountOrPercent,
    destination: input.destination,
  };
}
