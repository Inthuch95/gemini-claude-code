---
type: integration
title: CLI Workflows, Image Generation & MCP Server
description: Documents the gemini-cc CLI subcommands, persistent vs. ephemeral local auth tokens, Gemini image generation, and the stdio MCP server for Claude Code.
tags: [cli, mcp, image-generation, claude-code, tokens, stdio]
verified:
  - by: openwiki/0.11.0
    at: 2026-12-25T08:22:49.293Z
sources:
  - id: openwiki-source-0547748f6ce41077d22b75d1
    resource: repo://src/cli/main.ts
  - id: openwiki-source-58d6268974199194888de10a
    resource: repo://src/mcp/server.ts
  - id: openwiki-source-6bdc53a4a854ac5a6d0d330d
    resource: repo://src/upstream/image.ts
generated: { by: "pi", at: "2026-12-25T08:22:49.293Z" }
---

# CLI Workflows, Image Generation & MCP Server

`src/cli/main.ts` is the `gemini-cc` executable entrypoint (`package.json` `bin["gemini-cc"]`). It dispatches account/project management, persistent and ephemeral proxy modes, direct Gemini image generation, and a zero-dependency stdio MCP server for Claude Code.

## CLI Subcommands & Local Auth Token Lifecycles

`runCli()` in `src/cli/main.ts` supports seven subcommands:

- **`login`** — Runs `loginWithGoogleOAuth()`, prints the Google consent URL, saves the returned credentials as active via `upsertAccount()`, and prints the masked email.
- **`accounts [list | switch <index|email> | remove <email>]`** — Lists, switches, or removes linked accounts stored in `accounts.json` with masked emails.
- **`project [subscription | <gcp-project-id>]`** — Displays or switches `config.json` between Subscription mode (`cloudcode-pa.googleapis.com`) and Enterprise mode (`businessaicode.googleapis.com` with `projectId`).
- **`serve [--port 8787] [--thinking medium] [--debug]`** — Starts a persistent loopback proxy (default port `8787`) and prints `ANTHROPIC_BASE_URL` and `ANTHROPIC_AUTH_TOKEN`, shutting down cleanly on `SIGINT`/`SIGTERM`. Its token is created once by `ensureServeToken()` (`gcc_<48 hex chars>` from `randomBytes(24)`) and persisted in `config.json` as `serveAuthToken`.
- **`claude [--thinking medium] [--debug] [-- <claude-args...>]`** — Generates an in-memory per-session token (`gcc_sess_<48 hex chars>`), starts an ephemeral proxy on port `0` logging to `<configDir>/proxy.log` (`0o600`), spawns `claude` (or `GEMINI_CC_CLAUDE_BIN`) with `ANTHROPIC_BASE_URL` and `ANTHROPIC_AUTH_TOKEN` injected, and closes the proxy in `finally` on exit.
- **`image <prompt> [--model ...] [--aspect-ratio 1:1] [--out <path>]`** — Calls `generateImage()` and prints the saved output file path.
- **`mcp`** — Starts `runMcpServer()` over `stdin`/`stdout`.

## Gemini Image Generation (`src/upstream/image.ts`)

Because Anthropic's `/v1/messages` protocol does not support assistant image outputs, image generation bypasses the Messages translator and calls the active Gemini upstream directly via `generateImage()`:

- **Defaults & validation:** Defaults to `DEFAULT_IMAGE_MODEL = "gemini-3-pro-image"` (Nano Banana Pro). Rejects empty prompts and validates `aspectRatio` against `VALID_ASPECT_RATIOS` (`1:1`, `2:3`, `3:2`, `3:4`, `4:3`, `4:5`, `5:4`, `9:16`, `16:9`, `21:9`).
- **Upstream payload & routing:** Sends `generationConfig: { responseModalities: ["TEXT", "IMAGE"], imageConfig?: { aspectRatio } }` to Subscription (`/v1internal:streamGenerateContent?alt=sse` with optional `loadCodeAssistProject` discovery) or Enterprise (`/v1beta/projects/{projectId}/locations/{location}:streamGenerateContent?alt=sse` with `resolveBusinessLicense` entitlement).
- **Extraction & file output:** Parses SSE or JSON chunks for the first `part.inlineData`, decodes base64 bytes, determines `.png`/`.jpg`/`.webp` from `mimeType`, creates parent directories, and writes to `outputPath` (or `./generated-images/image-<timestamp>.<ext>` by default). Throws if the model returns no image.

## Stdio MCP Server (`src/mcp/server.ts`)

`runMcpServer()` implements newline-delimited JSON-RPC 2.0 over `stdin`/`stdout` with zero external dependencies so Claude Code can invoke image generation via `claude mcp add gemini-image -- gemini-cc mcp` independently of `ANTHROPIC_BASE_URL`:

- **Protocol handling (`handleMcpMessage`):** Echoes the client's `protocolVersion` (defaulting to `"2024-11-05"`) on `initialize`, ignores notifications (`notifications/initialized`, `notifications/cancelled`, or messages without `id`), responds to `ping`, advertises `generate_image` on `tools/list`, and returns `-32601`/`-32602`/`-32700` JSON-RPC errors for unknown methods, unknown tools, or invalid JSON.
- **Tool execution:** `tools/call` for `generate_image` delegates to `generateImage()` (or an injected `generateImageFn`), returning the saved path, model, MIME type, byte size, and optional notes. Exceptions are redacted via `redactSecrets()` and returned as MCP tool errors (`isError: true`).

## Focused Verification

- `test/cli.test.ts` tests `project` mode switching and `gemini-cc claude` wrapper execution using a stub `GEMINI_CC_CLAUDE_BIN` that verifies `ANTHROPIC_BASE_URL`, `ANTHROPIC_AUTH_TOKEN`, and `/v1/messages/count_tokens`.
- `test/image.test.ts` tests `generateImage()` in Subscription and Enterprise modes, invalid aspect ratio / missing image errors, and `handleMcpMessage()` across `initialize`, notifications, `tools/list`, and `tools/call` success/error paths.
