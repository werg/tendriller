/**
 * Cost-safe hosted AI unit accounting (`1 Hosted AI Unit <= $0.008` Cloudflare Workers AI COGS).
 *
 * Guarantees positive gross margin even at 100% utilization on every plan:
 * - Pro ($12/mo, $10/mo annual · 500 units/mo): <= $4.00 max AI COGS
 * - Team ($49/mo, $40/mo annual · 2,500 units/mo): <= $20.00 max AI COGS
 * - PAYG ($0.020/unit Pro, $0.015/unit Team): >= 47%–60% gross margin per overage unit
 * - BYOK calls: 0 hosted units charged
 */
import type { CloudAgentProviderId } from "../cloud-agents/types";
import type { PageAiTaskKind } from "./types";

/** Maximum Cloudflare Workers AI COGS (USD) allowed per single billed Hosted AI Unit. */
export const MAX_COGS_USD_PER_UNIT = 0.008;

interface TextModelRateUsdPerM {
  readonly inputPerM: number;
  readonly outputPerM: number;
}

/**
 * Published Cloudflare Workers AI USD-equivalent rates per 1M tokens ($0.011 / 1k Neurons),
 * with conservative safety margins for models whose exact Neuron rate varies by batch/quantization.
 */
const TEXT_MODEL_RATES: Readonly<Record<string, TextModelRateUsdPerM>> = Object.freeze({
  "@cf/openai/gpt-oss-120b": { inputPerM: 0.35, outputPerM: 0.75 },
  "@cf/qwen/qwen3-30b-a3b-fp8": { inputPerM: 0.055, outputPerM: 0.34 },
  "@cf/zai-org/glm-4.7-flash": { inputPerM: 0.12, outputPerM: 0.40 },
  "@cf/deepseek-ai/deepseek-r1-distill-qwen-32b": { inputPerM: 0.50, outputPerM: 4.88 },
  "@cf/meta/llama-4-scout-17b-16e-instruct": { inputPerM: 0.27, outputPerM: 0.85 },
});

/** Conservative fallback for any non-catalog Workers AI text model ID. */
const FALLBACK_TEXT_RATE: TextModelRateUsdPerM = Object.freeze({
  inputPerM: 0.55,
  outputPerM: 1.80,
});

/** Published Cloudflare Workers AI embedding USD rates per 1M input tokens. */
const EMBED_MODEL_RATES: Readonly<Record<string, number>> = Object.freeze({
  "@cf/baai/bge-m3": 0.012,
  "@cf/baai/bge-small-en-v1.5": 0.020,
  "@cf/baai/bge-base-en-v1.5": 0.067,
  "@cf/baai/bge-large-en-v1.5": 0.204,
});

const FALLBACK_EMBED_RATE_PER_M = 0.25;

export interface HostedUnitEstimateInput {
  readonly provider: CloudAgentProviderId;
  readonly modelId: string;
  readonly task: PageAiTaskKind;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly inputChars?: number;
  readonly outputChars?: number;
  readonly imageWidth?: number;
  readonly imageHeight?: number;
  readonly imageSteps?: number;
  readonly audioBytes?: number;
}

/** Estimate tokens conservatively from UTF-8 text length when a provider omits `usage`. */
export function estimateTokensFromChars(chars: number): number {
  return Math.max(0, Math.ceil(chars / 3.2));
}

/** Estimate Cloudflare Workers AI USD cost for a single invocation. */
export function estimateWorkersAiCostUsd(input: HostedUnitEstimateInput): number {
  if (input.provider !== "workers-ai") return 0;

  if (input.task === "chat" || input.task === "decide") {
    const rate = TEXT_MODEL_RATES[input.modelId] ?? FALLBACK_TEXT_RATE;
    const inTok = Math.max(
      Number(input.inputTokens) || 0,
      input.inputChars ? estimateTokensFromChars(input.inputChars) : 0,
    );
    const outTok = Math.max(
      Number(input.outputTokens) || 0,
      input.outputChars ? estimateTokensFromChars(input.outputChars) : 0,
    );
    return (inTok / 1_000_000) * rate.inputPerM + (outTok / 1_000_000) * rate.outputPerM;
  }

  if (input.task === "image") {
    const width = Math.max(256, Math.min(1024, input.imageWidth ?? 1024));
    const height = Math.max(256, Math.min(1024, input.imageHeight ?? 1024));
    const tiles = Math.max(1, Math.ceil(width / 512) * Math.ceil(height / 512));
    const steps = Math.max(1, Math.min(20, input.imageSteps ?? 4));
    if (input.modelId === "@cf/black-forest-labs/flux-1-schnell") {
      // Published Cloudflare pricing: $0.0000528/tile + $0.0001056/step (~$0.00063 at 1024x1024, 4 steps)
      return tiles * 0.0000528 + steps * 0.0001056;
    }
    // Heavier diffusion models (e.g. lucid-origin / flux-2-dev): conservative $0.015 base scaled by tiles
    return Math.max(0.012, tiles * 0.004 + steps * 0.0006);
  }

  if (input.task === "embed") {
    const rate = EMBED_MODEL_RATES[input.modelId] ?? FALLBACK_EMBED_RATE_PER_M;
    const inTok = Math.max(
      Number(input.inputTokens) || 0,
      input.inputChars ? estimateTokensFromChars(input.inputChars) : 0,
    );
    return (inTok / 1_000_000) * rate;
  }

  // Audio transcription: conservative ~$0.001 per ~120 KB (~10s compressed audio -> ~$0.006/min)
  const bytes = Math.max(0, Number(input.audioBytes) || 0);
  const estMinutes = Math.max(0.25, bytes / (160 * 1024));
  return estMinutes * 0.006;
}

/**
 * Compute exact integer Hosted AI Units to charge for an invocation.
 * - Returns `0` for BYOK providers (owner pays provider directly).
 * - Returns `>= 1` for Workers AI, scaled strictly so each billed unit covers at most `MAX_COGS_USD_PER_UNIT` ($0.008).
 */
export function computeHostedAiUnits(input: HostedUnitEstimateInput): number {
  if (input.provider !== "workers-ai") return 0;
  const costUsd = estimateWorkersAiCostUsd(input);
  const minUnits = input.task === "image" && input.modelId !== "@cf/black-forest-labs/flux-1-schnell" ? 2 : 1;
  return Math.max(minUnits, Math.ceil(costUsd / MAX_COGS_USD_PER_UNIT));
}
