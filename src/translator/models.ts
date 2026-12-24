import type { AnthropicThinkingConfig, ResolvedModelRoute } from "../types/protocol.ts";
import type { ModelTierMap, ThinkingEffort } from "../types/upstream.ts";

export const DEFAULT_MODEL_TIERS: ModelTierMap = {
  opus: "gemini-4-neon",
  sonnet: "gemini-4-argon",
  haiku: "gemini-4-hydrogen",
};

const SUPPORTED_EFFORTS: Record<string, ThinkingEffort[]> = {
  "gemini-4-neon": ["low", "medium", "high", "xhigh"],
  "gemini-4-argon": ["low", "medium", "high"],
  "gemini-4-hydrogen": ["low", "medium", "high"],
  "gemini-4-carbon": ["low", "medium", "high"],
  "gemini-3.8-flash": ["low", "medium", "high"],
  "gemini-3.1-pro": ["low", "high"],
};

const EFFORT_SUFFIX_RE = /^(gemini-[a-z0-9.-]+)-(low|medium|high|xhigh)$/i;

export function mapBudgetTokensToEffort(
  thinking: AnthropicThinkingConfig | undefined,
  defaultEffort: ThinkingEffort = "medium",
): ThinkingEffort {
  if (!thinking) return defaultEffort;
  if (thinking.type === "disabled") return "low";
  if (thinking.type === "adaptive" && thinking.budget_tokens === undefined) {
    return defaultEffort;
  }
  const budget = thinking.budget_tokens;
  if (budget === undefined || budget <= 0) return defaultEffort;
  if (budget <= 2048) return "low";
  if (budget <= 8192) return "medium";
  if (budget <= 24576) return "high";
  return "xhigh";
}

function clampEffort(baseModel: string, desired: ThinkingEffort): ThinkingEffort {
  const allowed = SUPPORTED_EFFORTS[baseModel];
  if (!allowed || allowed.length === 0) return desired === "off" ? "low" : desired;
  if (allowed.includes(desired)) return desired;
  if (desired === "xhigh" && allowed.includes("high")) return "high";
  if (desired === "off" && allowed.includes("low")) return "low";
  if (desired === "medium" && !allowed.includes("medium")) {
    return allowed.includes("low") ? "low" : allowed[0];
  }
  return allowed[allowed.length - 1];
}

export function resolveModelRoute(
  requestedModel: string,
  thinking: AnthropicThinkingConfig | undefined,
  options?: {
    tiers?: ModelTierMap;
    defaultEffort?: ThinkingEffort;
  },
): ResolvedModelRoute {
  const trimmed = requestedModel.trim();
  const lower = trimmed.toLowerCase();
  const tiers = options?.tiers ?? DEFAULT_MODEL_TIERS;
  const defaultEffort = options?.defaultEffort ?? "medium";

  // 1. Explicit effort-suffixed Gemini model ID takes highest precedence.
  const suffixMatch = lower.match(EFFORT_SUFFIX_RE);
  if (suffixMatch) {
    const baseModel = suffixMatch[1];
    const explicitEffort = suffixMatch[2] as ThinkingEffort;
    const clamped = clampEffort(baseModel, explicitEffort);
    return {
      requestedModel: trimmed,
      baseModel,
      effort: clamped,
      runtimeModelId: `${baseModel}-${clamped}`,
    };
  }

  // 2. Determine base Gemini model (direct pass-through or Claude tier alias).
  let baseModel: string;
  if (lower.startsWith("gemini-")) {
    baseModel = lower;
  } else if (lower.includes("opus")) {
    baseModel = tiers.opus;
  } else if (lower.includes("haiku")) {
    baseModel = tiers.haiku;
  } else if (lower.includes("sonnet")) {
    baseModel = tiers.sonnet;
  } else {
    baseModel = tiers.sonnet;
  }

  // 3. Effort precedence: Anthropic thinking.budget_tokens -> configured default (medium).
  const desiredEffort = mapBudgetTokensToEffort(thinking, defaultEffort);
  const clamped = clampEffort(baseModel, desiredEffort);
  return {
    requestedModel: trimmed,
    baseModel,
    effort: clamped,
    runtimeModelId: `${baseModel}-${clamped}`,
  };
}
