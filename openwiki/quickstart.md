---
type: quickstart
title: Quickstart & Repository Map
description: Entrypoint guide to gemini-claude-code covering runtime requirements, verification commands, CLI workflows, and navigation to all system documentation.
tags: [quickstart, overview, cli, nodejs, typescript]
verified:
  - by: openwiki/0.11.0
    at: 2026-12-25T08:22:49.293Z
sources:
  - id: openwiki-source-5b54a58d1b51cd490b0e7162
    resource: repo://package.json
  - id: openwiki-source-98d5ddb014a0fd4d678f6f2a
    resource: repo://tsconfig.json
generated: { by: "pi", at: "2026-12-25T08:22:49.293Z" }
---

# Quickstart & Repository Map

`gemini-claude-code` (`gemini-cc`) is a standalone local CLI, Anthropic Messages API-compatible loopback HTTP proxy, and stdio MCP server that connects Claude Code to Google **Gemini Enterprise** (`businessaicode.googleapis.com`) and **Antigravity Subscription** (`cloudcode-pa.googleapis.com`) models.

## Runtime & Build Model

- **Node.js `>=22.15.0` with native type stripping:** There is no compile or emit step (`tsconfig.json` sets `noEmit: true` and `allowImportingTsExtensions: true`). Node executes TypeScript directly via `--experimental-strip-types`, so all relative imports across `src/`, `scripts/`, and `test/` must include the `.ts` extension.
- **Minimal runtime footprint:** `undici` is the sole runtime dependency in `package.json`; HTTP serving, CLI parsing, MCP stdio JSON-RPC, crypto/PKCE, and testing rely on Node.js built-ins.
- **CLI binary entrypoint:** `package.json` maps `bin["gemini-cc"]` to `./src/cli/main.ts`, which dispatches `login`, `accounts`, `project`, `serve`, `claude`, `image`, and `mcp`.

## Verification Commands

```bash
npm run check           # Runs typecheck, security-check, and all tests
npm run typecheck       # tsc --noEmit
npm run security-check  # Verifies zero Vertex AI references in src/
npm test                # node --experimental-strip-types --test test/*.test.ts
```

Run the CLI locally without linking via `node --experimental-strip-types src/cli/main.ts --help`, or install globally with `npm link` to invoke `gemini-cc`.

## Documentation Map

Use this routing guide to jump directly to the relevant system page:

| Goal / Area | Wiki Page |
|---|---|
| Loopback HTTP server, `/health`, `/v1/messages`, token counting, incremental SSE streaming, abort handling | [HTTP Proxy & Incremental Streaming](./architecture/proxy-and-streaming.md) |
| Claude-to-Gemini model/effort routing, JSON Schema sanitization, `ThoughtSignatureCache`, SSE event translation | [Protocol Translation & Model Routing](./architecture/protocol-translation.md) |
| Google OAuth2 PKCE login, private `config.json`/`accounts.json` storage, token refresh, 429 failover, Subscription vs. Enterprise discovery | [OAuth, Accounts & Upstream Backends](./upstream/auth-and-backends.md) |
| `gemini-cc` subcommands (`serve`, `claude`, `image`, `mcp`), local auth token lifecycles, Nano Banana Pro image generation & MCP server | [CLI Workflows, Image Generation & MCP Server](./integrations/cli-and-image-mcp.md) |
| Static & runtime Zero Vertex AI invariants, secret redaction, structured logging, loopback enforcement, and test isolation | [Security Invariants & Testing](./operations/security-and-testing.md) |
