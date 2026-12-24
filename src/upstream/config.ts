import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { AppConfig, BackendMode, ThinkingEffort } from "../types/upstream.ts";

const CONFIG_FILENAME = "config.json";

export const DEFAULT_CONFIG: AppConfig = {
  version: 1,
  mode: "subscription",
  defaultThinkingEffort: "medium",
  modelTiers: {
    opus: "gemini-4-neon",
    sonnet: "gemini-4-argon",
    haiku: "gemini-4-hydrogen",
  },
};

export function getConfigDir(): string {
  const override = process.env.GEMINI_CC_CONFIG_DIR?.trim();
  if (override) return override;
  return join(homedir(), ".config", "gemini-claude-code");
}

export function getConfigPath(): string {
  return join(getConfigDir(), CONFIG_FILENAME);
}

export function readJsonObject(filePath: string): Record<string, unknown> | undefined {
  if (!existsSync(filePath)) return undefined;
  try {
    const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    return parsed as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

export function writePrivateJson(filePath: string, value: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tempPath, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  chmodSync(tempPath, 0o600);
  renameSync(tempPath, filePath);
  chmodSync(filePath, 0o600);
}

function isValidMode(value: unknown): value is BackendMode {
  return value === "enterprise" || value === "subscription";
}

function isValidEffort(value: unknown): value is ThinkingEffort {
  return (
    value === "off" ||
    value === "low" ||
    value === "medium" ||
    value === "high" ||
    value === "xhigh"
  );
}

export function loadConfig(): AppConfig {
  const raw = readJsonObject(getConfigPath());
  if (!raw || raw.version !== 1) return { ...DEFAULT_CONFIG, modelTiers: { ...DEFAULT_CONFIG.modelTiers } };

  const rawTiers =
    raw.modelTiers && typeof raw.modelTiers === "object" && !Array.isArray(raw.modelTiers)
      ? (raw.modelTiers as Record<string, unknown>)
      : {};

  return {
    version: 1,
    mode: isValidMode(raw.mode) ? raw.mode : DEFAULT_CONFIG.mode,
    projectId: typeof raw.projectId === "string" && raw.projectId.trim() ? raw.projectId.trim() : undefined,
    defaultThinkingEffort: isValidEffort(raw.defaultThinkingEffort)
      ? raw.defaultThinkingEffort
      : DEFAULT_CONFIG.defaultThinkingEffort,
    modelTiers: {
      opus: typeof rawTiers.opus === "string" && rawTiers.opus.trim() ? rawTiers.opus.trim() : DEFAULT_CONFIG.modelTiers.opus,
      sonnet: typeof rawTiers.sonnet === "string" && rawTiers.sonnet.trim() ? rawTiers.sonnet.trim() : DEFAULT_CONFIG.modelTiers.sonnet,
      haiku: typeof rawTiers.haiku === "string" && rawTiers.haiku.trim() ? rawTiers.haiku.trim() : DEFAULT_CONFIG.modelTiers.haiku,
    },
    serveAuthToken:
      typeof raw.serveAuthToken === "string" && raw.serveAuthToken.trim()
        ? raw.serveAuthToken.trim()
        : undefined,
  };
}

export function saveConfig(config: AppConfig): void {
  writePrivateJson(getConfigPath(), config);
}
