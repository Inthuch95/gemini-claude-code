---
type: upstream
title: OAuth, Accounts & Upstream Backends
description: Google OAuth2 PKCE authentication, private config/account storage, token refresh skew, 429 multi-account failover, and Subscription vs. Enterprise upstream routing.
tags: [oauth, pkce, accounts, config, failover, enterprise, subscription]
verified:
  - by: openwiki/0.11.0
    at: 2026-12-25T08:22:49.293Z
sources:
  - id: openwiki-source-566f8f19de3a9773b70a4b09
    resource: repo://src/upstream/accounts.ts
  - id: openwiki-source-273be036a87e3247c3b42491
    resource: repo://src/upstream/client.ts
  - id: openwiki-source-913409e758bf3cf92d1dcb1f
    resource: repo://src/upstream/config.ts
  - id: openwiki-source-38479c0b450b07566b47a2aa
    resource: repo://src/upstream/oauth.ts
generated: { by: "pi", at: "2026-12-25T08:22:49.293Z" }
---

# OAuth, Accounts & Upstream Backends

The `src/upstream/` subsystem manages Google OAuth2 PKCE login, private local persistence of config and credentials, proactive access-token refresh, multi-account rate-limit failover, and HTTP transport to Google's Subscription and Enterprise Gemini backends.

## Private Persistence (`src/upstream/config.ts`)

Configuration (`config.json`) and linked accounts (`accounts.json`) live in `~/.config/gemini-claude-code/` by default, overridable via `GEMINI_CC_CONFIG_DIR`:

- **Atomic private writes:** `writePrivateJson()` creates parent directories with mode `0o700`, writes formatted JSON to a temporary sibling file (`<file>.<pid>.<timestamp>.tmp`) with mode `0o600`, enforces `chmodSync(..., 0o600)`, atomically renames it over the destination, and re-applies `0o600`.
- **Safe recovery:** `readJsonObject()` returns `undefined` on missing or corrupt JSON, causing `loadConfig()` to fall back to `DEFAULT_CONFIG` (`mode: "subscription"`, `defaultThinkingEffort: "medium"`, Gemini 4 tier defaults) and `loadAccountStore()` to reset cleanly to an empty v1 store.

## Google OAuth2 PKCE Login (`src/upstream/oauth.ts`)

`loginWithGoogleOAuth()` authenticates users without storing long-lived client passwords:

1. `generatePKCE()` creates a 32-byte `base64url` `verifier` and its SHA-256 `challenge`; `loginWithGoogleOAuth()` pairs them with a 16-byte hex `state`.
2. `startCallbackServer()` binds a temporary loopback HTTP server (host validated by `resolveCallbackHost()`) on port `51121` at `/oauth-callback` with strict `no-store`/`CSP`/`no-referrer` headers and a 5-minute timeout (`OAUTH_CALLBACK_TIMEOUT_MS`).
3. `buildAuthUrl()` requests `access_type=offline` and `prompt=consent` against `https://accounts.google.com/o/oauth2/v2/auth` across the `aicode`, `cloud-platform`, `userinfo.email`, `userinfo.profile`, `cclog`, and `experimentsandconfigs` scopes.
4. `exchangeAuthorizationCode()` posts the authorization code and PKCE `code_verifier` to `https://oauth2.googleapis.com/token` (using `GEMINI_CC_CLIENT_ID`/`GEMINI_CC_CLIENT_SECRET` overrides when set), fetches the user's email from `/oauth2/v1/userinfo`, and returns `{ access, refresh, expires, email }`.

## Multi-Account Storage, Refresh & 429 Failover (`src/upstream/accounts.ts`)

- **Account keys:** `accountIdFor()` keys accounts by lowercased email, falling back to `account-<sha256(refresh)[0..16]>`.
- **Proactive refresh:** `getActiveAccount()` and `failoverToNextAccount()` call `ensureFreshAccount()`, which refreshes any token within 5 minutes of expiry (`REFRESH_SKEW_MS`) via `refreshAccessToken()` and persists the updated credentials back to `accounts.json`.
- **Rate-limit failover:** When `failoverToNextAccount()` is invoked after an upstream `429`, it marks the failed account with `rateLimitedUntil = now + cooldownMs` (default 60 seconds, `DEFAULT_RATE_LIMIT_COOLDOWN_MS`), selects the least-recently-used non-rate-limited alternate account, activates it, persists the store, and ensures its token is fresh.

## Upstream Transport & Backend Discovery (`src/upstream/client.ts`)

`resolveBackendEndpoint()` maps `mode` to either `https://cloudcode-pa.googleapis.com` (Subscription) or `https://businessaicode.googleapis.com` (Enterprise) and validates the URL through `assertSafeApiBaseUrl()`:

- **Subscription project discovery:** `loadCodeAssistProject()` calls `POST /v1internal:loadCodeAssist` with `ideType: "ANTIGRAVITY"` and caches `cloudaicompanionProject` per access token for 10 minutes (`LICENSE_CACHE_TTL_MS`).
- **Enterprise license discovery:** `resolveBusinessLicense()` calls `GET /v1beta:fetchLicenses` with `X-Goog-User-Project: <projectId>`, caches `{ userTier, location }` per project for 10 minutes, and falls back to `GEMINI_CC_USER_TIER` (`"gcp-ge-standard-tier"`) and `GEMINI_CC_LOCATION` (`"global"`).
- **Request loop & streaming:** `sendUpstreamRequest()` attaches `Authorization: Bearer <access>` and `User-Agent: antigravity/1.0.0`, passes `options.signal` for abort propagation, fails over across untried linked accounts on HTTP `429`, returns `bodyStream` immediately when `options.stream && res.ok && res.body`, and surfaces all non-`429` error responses (including Enterprise `403`/`404`) directly with `redactSecrets()` applied and zero fallback to another backend (AD-1).

## Focused Verification

`test/upstream.test.ts` verifies `0o600` persistence, account switching/removal, corrupt JSON recovery, `429` failover combined with 5-minute refresh skew, and direct Enterprise `403` surfacing without Vertex AI fallback.
