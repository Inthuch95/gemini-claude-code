# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Overview

`gemini-claude-code` (`gemini-cc`) is a standalone local CLI and Anthropic Messages API-compatible HTTP proxy that lets Claude Code use Google **Gemini Enterprise** (`businessaicode.googleapis.com`) and **Antigravity Subscription** (`cloudcode-pa.googleapis.com`) models.

Requires **Node.js `>=22.15.0`**. There is no build/emit step (`tsconfig.json` uses `noEmit: true` and `allowImportingTsExtensions: true`); Node executes TypeScript directly via `--experimental-strip-types`. All relative imports in `src/`, `scripts/`, and `test/` must include the `.ts` extension. The only runtime dependency is `undici`.

## Commands

```bash
npm run check           # Run typecheck, security-check, and all tests
npm run typecheck       # tsc --noEmit
npm run security-check  # Verify zero Vertex AI references in src/
npm test                # Run all tests (node --experimental-strip-types --test test/*.test.ts)
```

Run a single test file or filtered test:

```bash
node --experimental-strip-types --test test/translator.test.ts
node --experimental-strip-types --test --test-name-pattern="rate" test/*.test.ts
```

Run the CLI locally without linking:

```bash
node --experimental-strip-types src/cli/main.ts --help
# Or install globally via `npm link` and invoke `gemini-cc`
```

Key CLI subcommands (`src/cli/main.ts`):
- `gemini-cc login` — Google OAuth PKCE login (callback `http://localhost:51121/oauth-callback`)
- `gemini-cc accounts [list | switch <index|email> | remove <email>]`
- `gemini-cc project [subscription | <gcp-project-id>]`
- `gemini-cc serve [--port 8787] [--thinking medium] [--debug]` — persistent loopback daemon printing `ANTHROPIC_BASE_URL` and `ANTHROPIC_AUTH_TOKEN`
- `gemini-cc claude [--thinking medium] [--debug] [-- <claude-args...>]` — starts an ephemeral proxy on port `0`, logs to `<config-dir>/proxy.log`, spawns `claude` (`GEMINI_CC_CLAUDE_BIN` override), and tears down on exit

## Architecture

### Request Pipeline

1. **CLI (`src/cli/main.ts`)** manages OAuth login, account/project config, and launches the local proxy server.
2. **HTTP Proxy (`src/server/server.ts`)** binds strictly to `127.0.0.1` and serves:
   - `GET /health` (unauthenticated)
   - `POST /v1/messages/count_tokens` (local token estimator in `src/utils/tokens.ts`)
   - `POST /v1/messages` (streaming SSE and non-streaming JSON)
   - All `/v1/*` routes require `x-api-key` or `Authorization: Bearer <token>`.
3. **Translator (`src/translator/`)**:
   - `models.ts` — routes requested model IDs to Gemini runtime model IDs (`<baseModel>-<effort>`). Default Claude tier mapping: `claude-opus-*` → `gemini-4-neon`, `claude-sonnet-*` → `gemini-4-argon`, `claude-haiku-*` → `gemini-4-hydrogen` (default effort: `medium`). Precedence: explicit effort-suffixed `gemini-*-(low|medium|high|xhigh)` > Anthropic `thinking.budget_tokens` (`<=2048` low, `<=8192` medium, `<=24576` high, else xhigh; `disabled` → low) > configured default effort, clamped per model via `SUPPORTED_EFFORTS`.
   - `request.ts` — translates Anthropic Messages requests to Gemini `contents`/`systemInstruction`/`tools`/`generationConfig`. Strips `cache_control` and sorts `tools` deterministically by name to preserve implicit prefix caching. Sanitizes tool JSON Schemas (`sanitizeGeminiSchema`) to Gemini protobuf-compatible keywords.
   - `sse.ts` — `AnthropicSseTranslator` converts Gemini SSE chunks into Anthropic SSE events (`message_start`, `content_block_start`/`delta`/`stop`, `message_delta`, `message_stop`), mapping `cachedContentTokenCount` to `cache_read_input_tokens` (deducted from `input_tokens`).
   - **Thought signatures**: `ThoughtSignatureCache` (512-entry LRU owned by each proxy server instance) captures `thoughtSignature` from streamed Gemini `functionCall` parts in `sse.ts` and reattaches it to matching `tool_use` blocks on subsequent turns in `request.ts`.
4. **Upstream & Auth (`src/upstream/`)**:
   - `client.ts` — sends requests to one of two backends based on `config.mode`:
     - **Subscription** (`cloudcode-pa.googleapis.com`): `POST /v1internal:streamGenerateContent?alt=sse` with `{ model, project?, request: geminiBody }`, auto-discovering `project` via `/v1internal:loadCodeAssist` (10-minute TTL cache).
     - **Enterprise** (`businessaicode.googleapis.com`): `POST /v1beta/projects/{projectId}/locations/{location}:streamGenerateContent?alt=sse` with `{ model, ...geminiBody, entitlement: { userTier } }`, resolving `userTier`/`location` via `/v1beta:fetchLicenses` (10-minute TTL cache; env fallbacks `GEMINI_CC_USER_TIER` and `GEMINI_CC_LOCATION`).
   - `accounts.ts` & `config.ts` — store `config.json` and `accounts.json` in `~/.config/gemini-claude-code/` (override with `GEMINI_CC_CONFIG_DIR`) using atomic temp-file writes with `0o600` file / `0o700` dir permissions. `sendUpstreamRequest` refreshes tokens within 5 minutes of expiry (`REFRESH_SKEW_MS`) and on HTTP `429` fails over to the next non-rate-limited linked account (60s cooldown).
   - `oauth.ts` — Google OAuth2 PKCE flow with loopback-only callback server (`GEMINI_CC_CALLBACK_HOST` validated by `resolveCallbackHost`).

### Security Invariants

- **Zero Vertex AI**: Vertex AI (`aiplatform.googleapis.com`, `publishers/google/models`) is strictly forbidden both statically (`scripts/security-check.ts`, allowlisting only `src/utils/security.ts`) and at runtime (`assertSafeApiBaseUrl()` in `src/utils/security.ts`). Enterprise `403`/`404` responses must surface directly as Anthropic error envelopes without falling back to another backend.
- **Secret Redaction**: `Logger` (`src/utils/logger.ts`) and error envelopes run strings through `redactSecrets()` in `src/utils/security.ts` (redacting `ya29.*`, `1/*`, `Bearer ...`, and token/secret fields).

## Testing Conventions

Tests use Node's built-in `node:test` and `node:assert/strict` with no external test runner. `startProxyServer`, `sendUpstreamRequest`, and OAuth helpers accept injectable dependencies (`upstreamCaller`, `fetchImpl`, `refreshFn`, `logger`), and tests isolate filesystem state via `GEMINI_CC_CONFIG_DIR` and `GEMINI_CC_CLAUDE_BIN`.

<!-- OPENWIKI:START -->

## OpenWiki

@AGENTS.md

<!-- OPENWIKI:END -->
