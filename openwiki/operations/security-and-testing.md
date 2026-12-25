---
type: operations
title: Security Invariants & Testing
description: Static and runtime Vertex AI prohibitions, secret redaction, structured logging, loopback OAuth validation, and test isolation patterns.
tags: [security, vertex-ai, redaction, logging, testing, loopback]
verified:
  - by: openwiki/0.11.0
    at: 2026-12-25T08:22:49.293Z
sources:
  - id: openwiki-source-83d71412be3e2a83d7d43952
    resource: repo://scripts/security-check.ts
  - id: openwiki-source-802ad581431769e819a08862
    resource: repo://src/utils/logger.ts
  - id: openwiki-source-79c0c43a254e62e4a5696710
    resource: repo://src/utils/security.ts
generated: { by: "pi", at: "2026-12-25T08:22:49.293Z" }
---

# Security Invariants & Testing

`gemini-claude-code` enforces strict security boundaries so requests never fall back to pay-as-you-go Vertex AI endpoints, credentials never leak into logs or error responses, and local listeners stay restricted to loopback interfaces.

## Zero Vertex AI Invariant

Vertex AI endpoints (`aiplatform.googleapis.com`, regional `*-aiplatform.googleapis.com`, and `publishers/google/models`) are prohibited at two layers:

1. **Static gate (`scripts/security-check.ts`):** Executed by `npm run security-check` (and `npm run check`). Recursively walks `src/` scanning `.ts`, `.js`, and `.mjs` files against `FORBIDDEN_PATTERNS`, exiting with code `1` on any match. Only `src/utils/security.ts` is allowlisted because it contains the runtime guard itself.
2. **Runtime gate (`assertSafeApiBaseUrl` in `src/utils/security.ts`):** Called by `resolveBackendEndpoint()` before every upstream request. Rejects non-HTTPS URLs, URLs with embedded credentials, non-`*.googleapis.com` / `*.sandbox.googleapis.com` hosts, and both global (`aiplatform.googleapis.com`) and regional (`*-aiplatform.googleapis.com`) Vertex AI hosts.

## Secret Redaction, Masking & Structured Logging

- **`redactSecrets()` (`src/utils/security.ts`):** Scrubs Google OAuth access tokens (`ya29.*`), refresh tokens (`1/*`), `Bearer` tokens, and quoted/unquoted `access_token`, `refresh_token`, `id_token`, `token`, `client_secret`, `code_verifier`, `authorization`, and `x-api-key` fields.
- **`Logger` (`src/utils/logger.ts`):** Emits newline-delimited JSON entries (`{ ts, level, event, ... }`) to `stderr` (or a custom sink, such as `<configDir>/proxy.log` in `gemini-cc claude`). Suppresses `debug` entries unless `debugEnabled` is true, and passes every serialized line through `redactSecrets()`.
- **`maskEmail()` & `safeValidationUrl()` (`src/utils/security.ts`):** Masks account emails for CLI display (`u***r@domain`) and restricts validation URLs to credential-free HTTPS `accounts.google.com` URLs up to 2048 characters.
- **Loopback enforcement (`resolveCallbackHost`):** Restricts `GEMINI_CC_CALLBACK_HOST` to `127.0.0.1`, `::1`, or `localhost` (normalizing `localhost` to `127.0.0.1`), throwing on non-loopback bind addresses such as `0.0.0.0`.

## Testing & Verification Conventions

All verification runs through `npm run check` (`tsc --noEmit && npm run security-check && npm test`), using Node's built-in `node:test` and `node:assert/strict` with `--experimental-strip-types` and zero external test runners:

- **Filesystem isolation:** Tests set `GEMINI_CC_CONFIG_DIR` to temporary `mkdtempSync` directories and restore/delete them in `finally` blocks (`test/upstream.test.ts`, `test/cli.test.ts`, `test/image.test.ts`).
- **Process & network injection:** `startProxyServer()`, `sendUpstreamRequest()`, `generateImage()`, and `handleMcpMessage()` accept injectable `upstreamCaller`, `fetchImpl`, `refreshFn`, `logger`, and `generateImageFn` dependencies; `test/cli.test.ts` isolates `gemini-cc claude` with a temporary stub script pointed to by `GEMINI_CC_CLAUDE_BIN`.
- **Security coverage:** `test/upstream.test.ts` tests Vertex AI rejection, non-HTTPS/non-Google rejection, loopback callback validation, `0o600` account file permissions, and secret redaction; `test/server.test.ts` verifies that Enterprise `403` responses redact leaked `ya29.*` tokens in Anthropic error envelopes.
