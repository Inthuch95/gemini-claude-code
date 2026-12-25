---
type: architecture
title: HTTP Proxy & Incremental Streaming
description: Loopback-only Anthropic-compatible HTTP proxy handling local auth, token counting, incremental SSE translation, client abort propagation, and error envelopes.
tags: [server, proxy, http, sse, streaming, tokens, auth]
verified:
  - by: openwiki/0.11.0
    at: 2026-12-25T08:22:49.293Z
sources:
  - id: openwiki-source-aa1060f6f6bfd246ef99ad74
    resource: repo://src/server/server.ts
  - id: openwiki-source-f63c58cd7c9a8e8314dd3883
    resource: repo://src/utils/tokens.ts
generated: { by: "pi", at: "2026-12-25T08:22:49.293Z" }
---

# HTTP Proxy & Incremental Streaming

`startProxyServer()` in `src/server/server.ts` runs an Anthropic Messages API-compatible HTTP server strictly bound to `127.0.0.1` (defaulting to an ephemeral OS-assigned port `0` unless `options.port` is provided). Each server instance owns its own `ThoughtSignatureCache` and accepts injectable `logger` and `upstreamCaller` dependencies for testability.

## Routes & Authentication

- **`GET /health`** — Unauthenticated health probe returning `{ ok: true, mode, defaultThinkingEffort }` derived from current config and server options.
- **Local `/v1/*` auth gate** — Every `/v1/*` route checks `isAuthorized()`, which requires exact match of `options.authToken` via either the `x-api-key` header or `Authorization: Bearer <token>`. Unauthorized requests receive HTTP `401` with an Anthropic `authentication_error` envelope.
- **`POST /v1/messages/count_tokens`** — Estimates input tokens locally via `estimateInputTokens()` (`src/utils/tokens.ts`), summing `Math.ceil(length / 4)` across system blocks, serialized tools, and message content blocks (plus 4 tokens per message and a fixed `258` tokens per image block, with a minimum of `1`).
- **`POST /v1/messages`** — Translates Anthropic requests, dispatches to Subscription or Enterprise Gemini upstreams, and returns either incremental SSE or a non-streaming JSON message.
- **Unknown routes** — Return HTTP `404` with `not_found_error`.

## Upstream Dispatch & Backend Envelopes

For each `POST /v1/messages` request, the proxy loads current `config.json`, resolves the runtime model ID with `resolveModelRoute()`, and translates the body with `translateAnthropicRequest()`:

- **Subscription mode** (`cfg.mode === "subscription"`): Discovers `project` via `loadCodeAssistProject()` if unset, and posts `{ model, project?, request: geminiBody }` to `/v1internal:streamGenerateContent?alt=sse`.
- **Enterprise mode** (`cfg.mode === "enterprise" && cfg.projectId`): Resolves `{ userTier, location }` via `resolveBusinessLicense()` (defaulting to `gcp-ge-standard-tier` and `global` when `upstreamCaller` is injected) and posts `{ model, ...geminiBody, entitlement: { userTier } }` to `/v1beta/projects/{projectId}/locations/{location}:streamGenerateContent?alt=sse`.

## Incremental SSE Streaming & Abort Propagation

When `body.stream` is truthy, the proxy passes `stream: true` and an `AbortController` signal wired to `res.on("close")` (aborting upstream fetches if the client disconnects before `res.writableEnded`):

1. When `upstreamRes.bodyStream` is present, the proxy immediately writes HTTP `200` headers (`Content-Type: text/event-stream; charset=utf-8`, `Cache-Control: no-cache`, `Connection: keep-alive`, `X-Accel-Buffering: no`) and calls `res.flushHeaders()`.
2. Upstream UTF-8 chunks are decoded incrementally (`TextDecoder({ stream: true })`) and split on line boundaries while retaining incomplete trailing lines in a buffer.
3. Each `data:` line is parsed by `parseGeminiSseLine()` (unwrapping optional `.response` envelopes), fed into `AnthropicSseTranslator.pushChunk()`, and written immediately with `formatSseEvent()`.
4. On stream completion, remaining buffered lines are flushed, `sse.finish(finishReason)` emits `message_delta` and `message_stop`, and `request.complete` is logged. Mid-stream errors emit an Anthropic `error` SSE event with redacted error text.
5. If an injected `upstreamCaller` returns buffered `bodyText` without `bodyStream`, the proxy falls back to `parseGeminiSseChunks()` and flushes the translated SSE events or builds the non-streaming JSON message.

## Error Mapping

All proxy errors use `sendAnthropicError()`, which wraps `{ type: "error", error: { type, message } }` and passes `message` through `redactSecrets()`:
- Malformed JSON → `400 invalid_request_error`
- Upstream exceptions → `502 api_error`
- Non-2xx upstream statuses → preserves upstream HTTP status, mapping `429` → `rate_limit_error`, `401`/`403` → `permission_error`, and all other statuses → `api_error`.

## Focused Verification

`test/server.test.ts` covers `/health`, `401` enforcement and `/v1/messages/count_tokens`, buffered SSE translation with `cache_read_input_tokens`, gated incremental streaming (verifying the client receives `thinking_delta` before the upstream generator yields its second chunk), and Enterprise `403` redaction.
