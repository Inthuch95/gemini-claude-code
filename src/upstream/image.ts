import { mkdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, extname, join, resolve } from "node:path";
import type { GeminiStreamChunk } from "../types/protocol.ts";
import type { UpstreamResponse } from "../types/upstream.ts";
import { getActiveAccount } from "./accounts.ts";
import {
  loadCodeAssistProject,
  resolveBusinessLicense,
  sendUpstreamRequest,
  type UpstreamRequestOptions,
} from "./client.ts";
import { loadConfig } from "./config.ts";

export const DEFAULT_IMAGE_MODEL = "gemini-3-pro-image";

export const VALID_ASPECT_RATIOS = new Set([
  "1:1",
  "2:3",
  "3:2",
  "3:4",
  "4:3",
  "4:5",
  "5:4",
  "9:16",
  "16:9",
  "21:9",
]);

export interface GenerateImageOptions {
  prompt: string;
  model?: string;
  aspectRatio?: string;
  outputPath?: string;
  cwd?: string;
  upstreamCaller?: (opts: UpstreamRequestOptions) => Promise<UpstreamResponse>;
}

export interface GeneratedImageResult {
  path: string;
  mimeType: string;
  bytes: number;
  model: string;
  text?: string;
}

function extensionForMime(mimeType: string): string {
  const lower = mimeType.toLowerCase();
  if (lower.includes("jpeg") || lower.includes("jpg")) return ".jpg";
  if (lower.includes("webp")) return ".webp";
  return ".png";
}

function parseChunks(bodyText: string): GeminiStreamChunk[] {
  const chunks: GeminiStreamChunk[] = [];
  for (const line of bodyText.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("data:")) continue;
    const data = trimmed.slice(5).trim();
    if (!data || data === "[DONE]") continue;
    try {
      const parsed = JSON.parse(data) as GeminiStreamChunk & { response?: GeminiStreamChunk };
      chunks.push(parsed.response ?? parsed);
    } catch {
      // ignore malformed SSE frames
    }
  }
  if (chunks.length === 0 && bodyText.trim().startsWith("{")) {
    try {
      const parsed = JSON.parse(bodyText) as GeminiStreamChunk & { response?: GeminiStreamChunk };
      chunks.push(parsed.response ?? parsed);
    } catch {
      // ignore
    }
  }
  return chunks;
}

function resolveOutputPath(outputPath: string | undefined, mimeType: string, cwd: string): string {
  const ext = extensionForMime(mimeType);
  const defaultName = `image-${Date.now()}${ext}`;

  if (!outputPath || !outputPath.trim()) {
    return resolve(cwd, "generated-images", defaultName);
  }

  const target = resolve(cwd, outputPath.trim());
  try {
    if (statSync(target).isDirectory()) {
      return join(target, defaultName);
    }
  } catch {
    // path does not exist yet
  }
  if (outputPath.endsWith("/") || outputPath.endsWith("\\") || !extname(target)) {
    return join(target, defaultName);
  }
  return target;
}

export async function generateImage(options: GenerateImageOptions): Promise<GeneratedImageResult> {
  const prompt = options.prompt.trim();
  if (!prompt) {
    throw new Error("Image prompt must not be empty");
  }

  if (options.aspectRatio && !VALID_ASPECT_RATIOS.has(options.aspectRatio)) {
    throw new Error(
      `Invalid aspectRatio "${options.aspectRatio}". Allowed: ${[...VALID_ASPECT_RATIOS].join(", ")}`,
    );
  }

  const model = options.model?.trim() || DEFAULT_IMAGE_MODEL;
  const upstreamCaller = options.upstreamCaller ?? sendUpstreamRequest;
  const cfg = loadConfig();

  const geminiBody: Record<string, unknown> = {
    contents: [{ role: "user", parts: [{ text: prompt }] }],
    generationConfig: {
      responseModalities: ["TEXT", "IMAGE"],
      ...(options.aspectRatio ? { imageConfig: { aspectRatio: options.aspectRatio } } : {}),
    },
  };

  let resolvedProject = cfg.projectId;
  if (!resolvedProject && cfg.mode === "subscription" && !options.upstreamCaller) {
    const active = await getActiveAccount();
    resolvedProject = await loadCodeAssistProject(active.access);
  }

  let upstreamPath = "/v1internal:streamGenerateContent?alt=sse";
  let upstreamBody: Record<string, unknown> = {
    model,
    ...(resolvedProject ? { project: resolvedProject } : {}),
    request: geminiBody,
  };

  if (cfg.mode === "enterprise" && cfg.projectId) {
    let license = { userTier: "gcp-ge-standard-tier", location: "global" };
    if (!options.upstreamCaller) {
      const active = await getActiveAccount();
      license = await resolveBusinessLicense(active.access, cfg.projectId);
    }
    upstreamPath = `/v1beta/projects/${encodeURIComponent(cfg.projectId)}/locations/${encodeURIComponent(license.location)}:streamGenerateContent?alt=sse`;
    upstreamBody = {
      model,
      ...geminiBody,
      entitlement: { userTier: license.userTier },
    };
  }

  const res = await upstreamCaller({
    path: upstreamPath,
    method: "POST",
    body: upstreamBody,
  });

  if (!res.ok) {
    throw new Error(`Upstream image generation failed (${res.status}): ${res.bodyText || "Unknown error"}`);
  }

  const chunks = parseChunks(res.bodyText);
  let imageData: { mimeType: string; data: string } | undefined;
  const textParts: string[] = [];

  for (const chunk of chunks) {
    const parts = chunk.candidates?.[0]?.content?.parts ?? [];
    for (const part of parts) {
      if (part.inlineData?.data && !imageData) {
        imageData = {
          mimeType: part.inlineData.mimeType || "image/png",
          data: part.inlineData.data,
        };
      } else if (!part.thought && typeof part.text === "string" && part.text.trim()) {
        textParts.push(part.text.trim());
      }
    }
  }

  if (!imageData) {
    const detail = textParts.length > 0 ? ` Model response: ${textParts.join(" ")}` : "";
    throw new Error(`Model "${model}" did not return an image.${detail}`);
  }

  const buffer = Buffer.from(imageData.data, "base64");
  const finalPath = resolveOutputPath(options.outputPath, imageData.mimeType, options.cwd ?? process.cwd());
  mkdirSync(dirname(finalPath), { recursive: true });
  writeFileSync(finalPath, buffer);

  return {
    path: finalPath,
    mimeType: imageData.mimeType,
    bytes: buffer.byteLength,
    model,
    ...(textParts.length > 0 ? { text: textParts.join("\n") } : {}),
  };
}
