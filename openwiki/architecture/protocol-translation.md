---
type: architecture
title: Protocol Translation & Model Routing
description: Translates Anthropic Messages requests, Claude model tiers, tool JSON Schemas, and thought signatures into Gemini requests and back into Anthropic SSE streams.
tags: [translator, models, sse, thought-signature, schema, anthropic, gemini]
verified:
  - by: openwiki/0.11.0
    at: 2026-12-25T08:22:49.293Z
sources:
  - id: openwiki-source-f486ec0f1e0d78bcfaefc4a3
    resource: repo://src/translator/models.ts
  - id: openwiki-source-39dc87e59c3ab6b77ddf620b
    resource: repo://src/translator/request.ts
  - id: openwiki-source-93aaf3a71a024bc3fc0f22c3
    resource: repo://src/translator/sse.ts
generated: { by: "pi", at: "2026-12-25T08:22:49.293Z" }
---

# Protocol Translation & Model Routing

The translation layer (`src/translator/`) converts incoming Anthropic Messages API payloads into Gemini `generateContent` bodies and streams Gemini candidate chunks back as Anthropic Server-Sent Events (SSE). It owns model-to-effort routing, JSON Schema sanitization, implicit prefix-caching normalization, and multi-turn `thoughtSignature` preservation.

## Model Routing & Thinking Effort Precedence

`resolveModelRoute()` in `src/translator/models.ts` maps every requested model ID into a runtime Gemini model ID of the form `<baseModel>-<effort>`:

1. **Explicit effort-suffixed Gemini IDs** matching `/^(gemini-[a-z0-9.-]+)-(low|medium|high|xhigh)$/i` take highest precedence over Anthropic `thinking` settings and defaults.
2. **Base model resolution** passes through any other `gemini-*` ID directly; otherwise it maps Claude tier substrings to configurable `ModelTierMap` defaults:
   - `opus` → `gemini-4-neon`
   - `haiku` → `gemini-4-hydrogen`
   - `sonnet` (and any unmatched model) → `gemini-4-argon`
3. **Thinking effort resolution** (`mapBudgetTokensToEffort`) maps Anthropic `thinking.budget_tokens` when no explicit suffix is present:
   - `disabled` → `low`
   - `<= 2048` → `low`
   - `<= 8192` → `medium`
   - `<= 24576` → `high`
   - `> 24576` → `xhigh`
   - Missing, non-positive, or `adaptive` without `budget_tokens` → configured `defaultEffort` (default `medium`).
4. **Per-model clamping** (`clampEffort`) restricts the chosen effort to each model's `SUPPORTED_EFFORTS` list (for example, `gemini-4-neon` supports `low|medium|high|xhigh`, while `gemini-4-argon`, `gemini-4-hydrogen`, `gemini-4-carbon`, and `gemini-3.8-flash` clamp `xhigh` down to `high`, and `gemini-3.1-pro` supports only `low|high`).

## Request & Schema Translation

`translateAnthropicRequest()` in `src/translator/request.ts` converts an `AnthropicMessagesRequest` into a `GeminiRequestBody`:

- **Messages & content blocks:** Maps `assistant` → `model` and `user` → `user`. Translates `text`, `image` (`base64` → `inlineData`; URL images fall back to a text placeholder), `thinking` (`thought: true` with optional `thoughtSignature`), `tool_use` (`functionCall`), and `tool_result` (`functionResponse`, resolving the tool name from prior `tool_use` IDs). Tool call IDs are sanitized to `[a-zA-Z0-9_-]` and capped at 64 characters via `sanitizeToolCallId()`.
- **Implicit prefix caching (AD-6):** Strips Anthropic `cache_control` markers from `system` blocks and `tools`, and sorts `tools` deterministically by `tool.name` (`localeCompare`) before emitting `functionDeclarations`.
- **JSON Schema sanitization:** `sanitizeGeminiSchema()` recursively filters tool `input_schema` objects down to Gemini protobuf-compatible keywords (`ALLOWED_SCHEMA_KEYS`), converts `const` into single-element `enum` with an inferred `type`, and converts nullable type arrays (e.g. `["string", "null"]`) into a scalar `type` plus `nullable: true`.
- **Generation config:** Copies `max_tokens`, `temperature`, `top_p`, `top_k`, and `stop_sequences`, and sets `thinkingConfig: { includeThoughts: true }` unless `req.thinking?.type === "disabled"`.

## Thought Signature Round-Tripping

Gemini requires `thoughtSignature` tokens to be reattached on multi-turn tool calls, while Anthropic `tool_use` blocks have no signature field:

- `ThoughtSignatureCache` (`src/translator/request.ts`) is an in-memory LRU cache (default 512 entries) owned per proxy server instance.
- On outbound SSE streams, `AnthropicSseTranslator` stores `part.thoughtSignature` under the sanitized `toolId` whenever Gemini emits a `functionCall`.
- On subsequent requests, `translateAnthropicRequest()` looks up `signatureCache.get(id)` for each `tool_use` block and reattaches `thoughtSignature` to the translated `functionCall` part (in addition to preserving `block.signature` on `thinking` blocks).

## Gemini-to-Anthropic SSE State Machine

`AnthropicSseTranslator` (`src/translator/sse.ts`) consumes `GeminiStreamChunk` objects incrementally and emits ordered `AnthropicSseEvent` frames formatted by `formatSseEvent()`:

- **Lifecycle:** Lazily emits `message_start` on the first chunk, tracks the currently open `thinking` or `text` block so block transitions emit `content_block_stop` before opening the next index, and emits `message_delta` + `message_stop` in `finish()`.
- **Part mapping:**
  - `part.thought` → `thinking` block with `thinking_delta` and optional `signature_delta`.
  - `part.functionCall` → closes any open block and emits a complete `tool_use` block (`content_block_start`, `input_json_delta`, `content_block_stop`), marking `sawToolUse = true`.
  - `part.text` → `text` block with `text_delta`.
- **Stop reasons & usage:** `finish()` sets `stop_reason` to `tool_use` if any tool call was emitted, `max_tokens` if Gemini's `finishReason` is `"MAX_TOKENS"`, or `end_turn` otherwise. `usageMetadata` maps `cachedContentTokenCount` to `cache_read_input_tokens`, deducts cached tokens from `input_tokens` (`Math.max(0, prompt - cached)`), and sums `candidatesTokenCount + thoughtsTokenCount` into `output_tokens`.

## Focused Verification

`test/translator.test.ts` verifies Claude tier routing, effort precedence and clamping (`gemini-4-argon` clamping `xhigh` → `high`), `cache_control` stripping, deterministic tool sorting, JSON Schema sanitization (`const`, nullable arrays, unsupported keywords), `ThoughtSignatureCache` round-tripping, and SSE usage/event sequencing.
