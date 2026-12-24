import type {
  AnthropicContentBlock,
  AnthropicMessagesRequest,
  AnthropicToolDefinition,
  GeminiContent,
  GeminiFunctionDeclaration,
  GeminiPart,
  GeminiRequestBody,
} from "../types/protocol.ts";

const MAX_SIGNATURE_LRU = 512;

export class ThoughtSignatureCache {
  private readonly map = new Map<string, string>();
  private readonly maxEntries: number;

  constructor(maxEntries = MAX_SIGNATURE_LRU) {
    this.maxEntries = maxEntries;
  }

  set(toolUseId: string, signature: string): void {
    if (!toolUseId || !signature) return;
    if (this.map.has(toolUseId)) this.map.delete(toolUseId);
    this.map.set(toolUseId, signature);
    if (this.map.size > this.maxEntries) {
      const oldest = this.map.keys().next().value;
      if (oldest !== undefined) this.map.delete(oldest);
    }
  }

  get(toolUseId: string): string | undefined {
    const value = this.map.get(toolUseId);
    if (value !== undefined) {
      this.map.delete(toolUseId);
      this.map.set(toolUseId, value);
    }
    return value;
  }

  get size(): number {
    return this.map.size;
  }
}

export function sanitizeToolCallId(id: string, fallbackIndex = 0): string {
  const cleaned = id.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64);
  return cleaned || `toolu_${fallbackIndex}`;
}

function buildSystemInstruction(
  system: AnthropicMessagesRequest["system"],
): GeminiRequestBody["systemInstruction"] | undefined {
  if (!system) return undefined;
  if (typeof system === "string") {
    const text = system.trim();
    return text ? { role: "user", parts: [{ text }] } : undefined;
  }
  // AD-6: strip cache_control and preserve deterministic order.
  const parts = system
    .map((block) => block.text)
    .filter((text) => typeof text === "string" && text.length > 0)
    .map((text) => ({ text }));
  return parts.length > 0 ? { role: "user", parts } : undefined;
}

const ALLOWED_SCHEMA_KEYS = new Set([
  "type",
  "format",
  "description",
  "nullable",
  "enum",
  "items",
  "maxItems",
  "minItems",
  "properties",
  "required",
  "anyOf",
  "minimum",
  "maximum",
  "minLength",
  "maxLength",
  "pattern",
]);

export function sanitizeGeminiSchema(schema: unknown): Record<string, unknown> {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) {
    return { type: "object" };
  }
  const src = schema as Record<string, unknown>;
  const out: Record<string, unknown> = {};

  if (src.const !== undefined) {
    out.enum = [src.const];
    if (typeof src.const === "string") out.type = "string";
    else if (typeof src.const === "number") out.type = "number";
    else if (typeof src.const === "boolean") out.type = "boolean";
  }

  for (const [key, value] of Object.entries(src)) {
    if (!ALLOWED_SCHEMA_KEYS.has(key) || value === undefined) continue;

    if (key === "type" && Array.isArray(value)) {
      const nonNull = value.filter((t): t is string => typeof t === "string" && t !== "null");
      out.type = nonNull[0] ?? "string";
      if (value.includes("null")) out.nullable = true;
    } else if (key === "properties" && value && typeof value === "object" && !Array.isArray(value)) {
      const props: Record<string, unknown> = {};
      for (const [propName, propSchema] of Object.entries(value as Record<string, unknown>)) {
        props[propName] = sanitizeGeminiSchema(propSchema);
      }
      out.properties = props;
    } else if (key === "items") {
      out.items = Array.isArray(value)
        ? sanitizeGeminiSchema(value[0])
        : sanitizeGeminiSchema(value);
    } else if (key === "anyOf" && Array.isArray(value)) {
      out.anyOf = value.map((branch) => sanitizeGeminiSchema(branch));
    } else {
      out[key] = value;
    }
  }

  if (!out.type && !out.anyOf) {
    out.type = out.properties ? "object" : "string";
  }
  return out;
}

function buildTools(
  tools: AnthropicToolDefinition[] | undefined,
): GeminiRequestBody["tools"] | undefined {
  if (!tools || tools.length === 0) return undefined;
  // AD-6: deterministic sorting by tool name + strip cache_control for implicit prefix caching.
  const sorted = [...tools].sort((a, b) => a.name.localeCompare(b.name));
  const declarations: GeminiFunctionDeclaration[] = sorted.map((tool) => ({
    name: tool.name,
    ...(tool.description ? { description: tool.description } : {}),
    parameters: sanitizeGeminiSchema(tool.input_schema),
  }));
  return [{ functionDeclarations: declarations }];
}

function translateToolResultContent(
  content: string | Array<{ type: string; text?: string }> | undefined,
): Record<string, unknown> {
  if (typeof content === "string") return { output: content };
  if (Array.isArray(content)) {
    const text = content
      .filter((b) => b.type === "text" && typeof b.text === "string")
      .map((b) => b.text)
      .join("\n");
    return { output: text };
  }
  return { output: "" };
}

export function translateAnthropicRequest(
  req: AnthropicMessagesRequest,
  signatureCache?: ThoughtSignatureCache,
): GeminiRequestBody {
  const toolNameById = new Map<string, string>();
  const contents: GeminiContent[] = [];

  for (const msg of req.messages) {
    const role: "user" | "model" = msg.role === "assistant" ? "model" : "user";
    const blocks: AnthropicContentBlock[] =
      typeof msg.content === "string" ? [{ type: "text", text: msg.content }] : msg.content;

    const parts: GeminiPart[] = [];
    for (let i = 0; i < blocks.length; i++) {
      const block = blocks[i];
      if (block.type === "text") {
        if (block.text.length > 0) parts.push({ text: block.text });
      } else if (block.type === "image") {
        if (block.source.type === "base64") {
          parts.push({
            inlineData: {
              mimeType: block.source.media_type,
              data: block.source.data,
            },
          });
        } else {
          parts.push({ text: `[image url: ${block.source.url}]` });
        }
      } else if (block.type === "thinking") {
        const part: GeminiPart = {
          text: block.thinking,
          thought: true,
          ...(block.signature ? { thoughtSignature: block.signature } : {}),
        };
        parts.push(part);
      } else if (block.type === "tool_use") {
        const id = sanitizeToolCallId(block.id, i);
        toolNameById.set(id, block.name);
        const cachedSig = signatureCache?.get(id);
        parts.push({
          functionCall: { id, name: block.name, args: block.input ?? {} },
          ...(cachedSig ? { thoughtSignature: cachedSig } : {}),
        });
      } else if (block.type === "tool_result") {
        const id = sanitizeToolCallId(block.tool_use_id, i);
        const name = toolNameById.get(id) ?? "tool";
        parts.push({
          functionResponse: {
            id,
            name,
            response: translateToolResultContent(block.content),
          },
        });
      }
    }

    if (parts.length > 0) {
      contents.push({ role, parts });
    }
  }

  const systemInstruction = buildSystemInstruction(req.system);
  const tools = buildTools(req.tools);

  const generationConfig: GeminiRequestBody["generationConfig"] = {
    maxOutputTokens: req.max_tokens,
    ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
    ...(req.top_p !== undefined ? { topP: req.top_p } : {}),
    ...(req.top_k !== undefined ? { topK: req.top_k } : {}),
    ...(req.stop_sequences?.length ? { stopSequences: req.stop_sequences } : {}),
    ...(req.thinking?.type !== "disabled" ? { thinkingConfig: { includeThoughts: true } } : {}),
  };

  return {
    contents,
    ...(systemInstruction ? { systemInstruction } : {}),
    ...(tools ? { tools } : {}),
    generationConfig,
  };
}
