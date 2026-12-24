import type {
  AnthropicSseEvent,
  AnthropicUsage,
  GeminiStreamChunk,
} from "../types/protocol.ts";
import { sanitizeToolCallId, type ThoughtSignatureCache } from "./request.ts";

export class AnthropicSseTranslator {
  private readonly messageId: string;
  private readonly model: string;
  private readonly signatureCache?: ThoughtSignatureCache;

  private started = false;
  private blockIndex = 0;
  private openBlockType: "thinking" | "text" | null = null;
  private sawToolUse = false;
  private toolCounter = 0;
  private usage: AnthropicUsage = { input_tokens: 0, output_tokens: 0 };

  constructor(model: string, messageId = `msg_${Date.now()}`, signatureCache?: ThoughtSignatureCache) {
    this.model = model;
    this.messageId = messageId;
    this.signatureCache = signatureCache;
  }

  private ensureStarted(events: AnthropicSseEvent[]): void {
    if (this.started) return;
    this.started = true;
    events.push({
      event: "message_start",
      data: {
        type: "message_start",
        message: {
          id: this.messageId,
          type: "message",
          role: "assistant",
          model: this.model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: this.usage.input_tokens, output_tokens: 0 },
        },
      },
    });
  }

  private closeOpenBlock(events: AnthropicSseEvent[]): void {
    if (!this.openBlockType) return;
    events.push({
      event: "content_block_stop",
      data: { type: "content_block_stop", index: this.blockIndex },
    });
    this.blockIndex += 1;
    this.openBlockType = null;
  }

  pushChunk(chunk: GeminiStreamChunk): AnthropicSseEvent[] {
    const events: AnthropicSseEvent[] = [];

    if (chunk.usageMetadata) {
      const prompt = chunk.usageMetadata.promptTokenCount ?? this.usage.input_tokens;
      const cached = chunk.usageMetadata.cachedContentTokenCount ?? 0;
      const output =
        (chunk.usageMetadata.candidatesTokenCount ?? 0) +
        (chunk.usageMetadata.thoughtsTokenCount ?? 0);
      this.usage = {
        input_tokens: Math.max(0, prompt - cached),
        output_tokens: output || this.usage.output_tokens,
        ...(cached > 0 ? { cache_read_input_tokens: cached } : {}),
      };
    }

    this.ensureStarted(events);

    const parts = chunk.candidates?.[0]?.content?.parts ?? [];
    for (const part of parts) {
      if (part.thought) {
        if (this.openBlockType !== "thinking") {
          this.closeOpenBlock(events);
          this.openBlockType = "thinking";
          events.push({
            event: "content_block_start",
            data: {
              type: "content_block_start",
              index: this.blockIndex,
              content_block: { type: "thinking", thinking: "" },
            },
          });
        }
        if (part.text) {
          events.push({
            event: "content_block_delta",
            data: {
              type: "content_block_delta",
              index: this.blockIndex,
              delta: { type: "thinking_delta", thinking: part.text },
            },
          });
        }
        if (part.thoughtSignature) {
          events.push({
            event: "content_block_delta",
            data: {
              type: "content_block_delta",
              index: this.blockIndex,
              delta: { type: "signature_delta", signature: part.thoughtSignature },
            },
          });
        }
      } else if (part.functionCall) {
        this.closeOpenBlock(events);
        this.sawToolUse = true;
        const toolId = sanitizeToolCallId(
          part.functionCall.id || `toolu_${++this.toolCounter}`,
          this.toolCounter,
        );
        if (part.thoughtSignature) {
          this.signatureCache?.set(toolId, part.thoughtSignature);
        }
        events.push({
          event: "content_block_start",
          data: {
            type: "content_block_start",
            index: this.blockIndex,
            content_block: {
              type: "tool_use",
              id: toolId,
              name: part.functionCall.name,
              input: {},
            },
          },
        });
        events.push({
          event: "content_block_delta",
          data: {
            type: "content_block_delta",
            index: this.blockIndex,
            delta: {
              type: "input_json_delta",
              partial_json: JSON.stringify(part.functionCall.args ?? {}),
            },
          },
        });
        events.push({
          event: "content_block_stop",
          data: { type: "content_block_stop", index: this.blockIndex },
        });
        this.blockIndex += 1;
      } else if (part.text) {
        if (this.openBlockType !== "text") {
          this.closeOpenBlock(events);
          this.openBlockType = "text";
          events.push({
            event: "content_block_start",
            data: {
              type: "content_block_start",
              index: this.blockIndex,
              content_block: { type: "text", text: "" },
            },
          });
        }
        events.push({
          event: "content_block_delta",
          data: {
            type: "content_block_delta",
            index: this.blockIndex,
            delta: { type: "text_delta", text: part.text },
          },
        });
      }
    }

    return events;
  }

  finish(finishReason?: string): AnthropicSseEvent[] {
    const events: AnthropicSseEvent[] = [];
    this.ensureStarted(events);
    this.closeOpenBlock(events);

    let stopReason = "end_turn";
    if (this.sawToolUse) stopReason = "tool_use";
    else if (finishReason === "MAX_TOKENS") stopReason = "max_tokens";

    events.push({
      event: "message_delta",
      data: {
        type: "message_delta",
        delta: { stop_reason: stopReason, stop_sequence: null },
        usage: this.usage,
      },
    });
    events.push({
      event: "message_stop",
      data: { type: "message_stop" },
    });
    return events;
  }

  getUsage(): AnthropicUsage {
    return { ...this.usage };
  }
}

export function formatSseEvent(evt: AnthropicSseEvent): string {
  return `event: ${evt.event}\ndata: ${JSON.stringify(evt.data)}\n\n`;
}
