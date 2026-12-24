import type { AnthropicMessagesRequest } from "../types/protocol.ts";

const IMAGE_BLOCK_TOKEN_ESTIMATE = 258;

function estimateStringTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

export function estimateInputTokens(req: Partial<AnthropicMessagesRequest>): number {
  let tokens = 0;

  if (typeof req.system === "string") {
    tokens += estimateStringTokens(req.system);
  } else if (Array.isArray(req.system)) {
    for (const block of req.system) {
      if (typeof block.text === "string") tokens += estimateStringTokens(block.text);
    }
  }

  if (Array.isArray(req.tools)) {
    tokens += estimateStringTokens(JSON.stringify(req.tools));
  }

  if (Array.isArray(req.messages)) {
    for (const msg of req.messages) {
      tokens += 4;
      if (typeof msg.content === "string") {
        tokens += estimateStringTokens(msg.content);
      } else if (Array.isArray(msg.content)) {
        for (const block of msg.content) {
          if (block.type === "text") tokens += estimateStringTokens(block.text);
          else if (block.type === "thinking") tokens += estimateStringTokens(block.thinking);
          else if (block.type === "image") tokens += IMAGE_BLOCK_TOKEN_ESTIMATE;
          else if (block.type === "tool_use") {
            tokens += estimateStringTokens(block.name + JSON.stringify(block.input ?? {}));
          } else if (block.type === "tool_result") {
            tokens += estimateStringTokens(
              typeof block.content === "string"
                ? block.content
                : JSON.stringify(block.content ?? ""),
            );
          }
        }
      }
    }
  }

  return Math.max(1, tokens);
}
