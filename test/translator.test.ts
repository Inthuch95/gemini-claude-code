import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { resolveModelRoute } from "../src/translator/models.ts";
import {
  sanitizeGeminiSchema,
  ThoughtSignatureCache,
  translateAnthropicRequest,
} from "../src/translator/request.ts";
import { AnthropicSseTranslator, formatSseEvent } from "../src/translator/sse.ts";

describe("translator/models", () => {
  it("maps Claude tiers to Gemini 4 models with medium default effort", () => {
    assert.equal(resolveModelRoute("claude-opus-4-6", undefined).runtimeModelId, "gemini-4-neon-medium");
    assert.equal(resolveModelRoute("claude-sonnet-4-6", undefined).runtimeModelId, "gemini-4-argon-medium");
    assert.equal(resolveModelRoute("claude-haiku-4-5", undefined).runtimeModelId, "gemini-4-hydrogen-medium");
  });

  it("respects precedence: explicit effort suffix > budget_tokens > default", () => {
    assert.equal(
      resolveModelRoute("gemini-4-neon-xhigh", { type: "enabled", budget_tokens: 1024 }).runtimeModelId,
      "gemini-4-neon-xhigh",
    );
    assert.equal(
      resolveModelRoute("claude-opus-4-6", { type: "enabled", budget_tokens: 32000 }).runtimeModelId,
      "gemini-4-neon-xhigh",
    );
    assert.equal(
      resolveModelRoute("claude-sonnet-4-6", { type: "enabled", budget_tokens: 32000 }).runtimeModelId,
      "gemini-4-argon-high", // argon clamps xhigh -> high
    );
    assert.equal(
      resolveModelRoute("gemini-4-carbon", undefined, { defaultEffort: "high" }).runtimeModelId,
      "gemini-4-carbon-high",
    );
  });
});

describe("translator/request", () => {
  it("strips cache_control, sorts tools deterministically, and translates vision + thoughtSignature", () => {
    const cache = new ThoughtSignatureCache(4);
    cache.set("toolu_1", "sig-from-lru");

    const gemini = translateAnthropicRequest(
      {
        model: "claude-sonnet-4-6",
        max_tokens: 1024,
        system: [{ type: "text", text: "You are helpful.", cache_control: { type: "ephemeral" } }],
        tools: [
          { name: "z_tool", input_schema: { type: "object" }, cache_control: { type: "ephemeral" } },
          { name: "a_tool", input_schema: { type: "object" } },
        ],
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "Describe this" },
              { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } },
            ],
          },
          {
            role: "assistant",
            content: [
              { type: "thinking", thinking: "pondering", signature: "sig-thinking-1" },
              { type: "tool_use", id: "toolu_1", name: "a_tool", input: { x: 1 } },
            ],
          },
          {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "ok" }],
          },
        ],
      },
      cache,
    );

    // Deterministic tool order & no cache_control
    assert.deepEqual(
      gemini.tools?.[0].functionDeclarations.map((d) => d.name),
      ["a_tool", "z_tool"],
    );
    assert.equal(JSON.stringify(gemini).includes("cache_control"), false);

    // Vision inlineData
    assert.deepEqual(gemini.contents[0].parts[1], {
      inlineData: { mimeType: "image/png", data: "AAAA" },
    });

    // thoughtSignature round-tripped from thinking.signature AND LRU fallback on tool_use
    assert.equal(gemini.contents[1].parts[0].thoughtSignature, "sig-thinking-1");
    assert.equal(gemini.contents[1].parts[1].thoughtSignature, "sig-from-lru");
    assert.equal(gemini.contents[2].parts[0].functionResponse?.name, "a_tool");
  });

  it("sanitizes JSON Schema keywords unsupported by Gemini protobuf Schema", () => {
    const clean = sanitizeGeminiSchema({
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      additionalProperties: false,
      propertyNames: { type: "string" },
      properties: {
        mode: { const: "fast" },
        tag: { type: ["string", "null"] },
      },
    });
    assert.equal("$schema" in clean, false);
    assert.equal("additionalProperties" in clean, false);
    assert.equal("propertyNames" in clean, false);
    const props = clean.properties as Record<string, Record<string, unknown>>;
    assert.deepEqual(props.mode, { enum: ["fast"], type: "string" });
    assert.deepEqual(props.tag, { type: "string", nullable: true });
  });
});

describe("translator/sse", () => {
  it("emits valid Anthropic SSE sequence with thinking signature, tool_use, and cache_read_input_tokens", () => {
    const cache = new ThoughtSignatureCache(4);
    const sse = new AnthropicSseTranslator("claude-sonnet-4-6", "msg_test", cache);

    const events = [
      ...sse.pushChunk({
        candidates: [
          {
            content: {
              parts: [
                { text: "step 1", thought: true, thoughtSignature: "sig_think" },
                {
                  functionCall: { id: "toolu_abc", name: "read_file", args: { path: "a.ts" } },
                  thoughtSignature: "sig_tool",
                },
              ],
            },
          },
        ],
        usageMetadata: {
          promptTokenCount: 1000,
          cachedContentTokenCount: 800,
          candidatesTokenCount: 50,
          thoughtsTokenCount: 20,
        },
      }),
      ...sse.finish("STOP"),
    ];

    const names = events.map((e) => e.event);
    assert.equal(names[0], "message_start");
    assert.equal(names.at(-2), "message_delta");
    assert.equal(names.at(-1), "message_stop");

    // Tool signature stashed in LRU fallback
    assert.equal(cache.get("toolu_abc"), "sig_tool");

    // Usage maps cachedContentTokenCount -> cache_read_input_tokens
    const usage = sse.getUsage();
    assert.equal(usage.input_tokens, 200);
    assert.equal(usage.cache_read_input_tokens, 800);
    assert.equal(usage.output_tokens, 70);

    // SSE wire formatting
    assert.match(formatSseEvent(events[0]), /^event: message_start\ndata: \{.*\}\n\n$/);
  });
});
