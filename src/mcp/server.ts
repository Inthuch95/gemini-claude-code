import { createInterface } from "node:readline";
import {
  DEFAULT_IMAGE_MODEL,
  generateImage,
  VALID_ASPECT_RATIOS,
  type GeneratedImageResult,
  type GenerateImageOptions,
} from "../upstream/image.ts";
import { redactSecrets } from "../utils/security.ts";

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string };
}

export interface McpServerDeps {
  generateImageFn?: (opts: GenerateImageOptions) => Promise<GeneratedImageResult>;
}

const TOOLS = [
  {
    name: "generate_image",
    description:
      "Generate an image using Gemini (Nano Banana Pro / gemini-3-pro-image) via the signed-in gemini-cc Google account and save it to disk.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: {
          type: "string",
          description: "Detailed text description of the image to generate.",
        },
        aspectRatio: {
          type: "string",
          enum: [...VALID_ASPECT_RATIOS],
          description: "Optional aspect ratio (e.g. 1:1, 16:9, 9:16).",
        },
        model: {
          type: "string",
          description: `Gemini image model ID (default: ${DEFAULT_IMAGE_MODEL}).`,
        },
        outputPath: {
          type: "string",
          description:
            "Optional file or directory path to save the generated image. Defaults to ./generated-images/image-<timestamp>.<ext>.",
        },
      },
      required: ["prompt"],
    },
  },
];

export async function handleMcpMessage(
  msg: JsonRpcRequest,
  deps: McpServerDeps = {},
): Promise<JsonRpcResponse | null> {
  const isNotification = msg.id === undefined;

  if (msg.method === "notifications/initialized" || msg.method === "notifications/cancelled") {
    return null;
  }

  if (isNotification) {
    return null;
  }

  const id = msg.id ?? null;

  if (msg.method === "initialize") {
    const clientVersion =
      typeof msg.params?.protocolVersion === "string" ? msg.params.protocolVersion : "2024-11-05";
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: clientVersion,
        capabilities: { tools: {} },
        serverInfo: { name: "gemini-cc", version: "0.1.0" },
      },
    };
  }

  if (msg.method === "ping") {
    return { jsonrpc: "2.0", id, result: {} };
  }

  if (msg.method === "tools/list") {
    return { jsonrpc: "2.0", id, result: { tools: TOOLS } };
  }

  if (msg.method === "tools/call") {
    const name = typeof msg.params?.name === "string" ? msg.params.name : "";
    const args =
      msg.params?.arguments && typeof msg.params.arguments === "object"
        ? (msg.params.arguments as Record<string, unknown>)
        : {};

    if (name !== "generate_image") {
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32602, message: `Unknown tool: ${name}` },
      };
    }

    const prompt = typeof args.prompt === "string" ? args.prompt : "";
    const aspectRatio = typeof args.aspectRatio === "string" ? args.aspectRatio : undefined;
    const model = typeof args.model === "string" ? args.model : undefined;
    const outputPath = typeof args.outputPath === "string" ? args.outputPath : undefined;

    try {
      const fn = deps.generateImageFn ?? generateImage;
      const result = await fn({ prompt, aspectRatio, model, outputPath });
      const lines = [
        `Image generated successfully.`,
        `Path: ${result.path}`,
        `Model: ${result.model}`,
        `MIME: ${result.mimeType}`,
        `Size: ${result.bytes} bytes`,
        ...(result.text ? [`Notes: ${result.text}`] : []),
      ];
      return {
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: lines.join("\n") }],
        },
      };
    } catch (err) {
      const message = redactSecrets(err instanceof Error ? err.message : String(err));
      return {
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: `Image generation failed: ${message}` }],
          isError: true,
        },
      };
    }
  }

  return {
    jsonrpc: "2.0",
    id,
    error: { code: -32601, message: `Method not found: ${msg.method}` },
  };
}

export async function runMcpServer(deps: McpServerDeps = {}): Promise<void> {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: JsonRpcRequest;
    try {
      parsed = JSON.parse(trimmed) as JsonRpcRequest;
    } catch {
      const errResp: JsonRpcResponse = {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error" },
      };
      process.stdout.write(`${JSON.stringify(errResp)}\n`);
      continue;
    }

    const response = await handleMcpMessage(parsed, deps);
    if (response) {
      process.stdout.write(`${JSON.stringify(response)}\n`);
    }
  }
}
