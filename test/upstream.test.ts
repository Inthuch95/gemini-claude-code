import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { Response } from "undici";
import {
  getAccountsPath,
  listAccounts,
  loadAccountStore,
  removeAccount,
  switchAccount,
  upsertAccount,
} from "../src/upstream/accounts.ts";
import {
  BUSINESS_AICODE_ENDPOINT,
  CLOUDCODE_PA_ENDPOINT,
  resolveBackendEndpoint,
  sendUpstreamRequest,
} from "../src/upstream/client.ts";
import { loadConfig, saveConfig } from "../src/upstream/config.ts";
import {
  assertSafeApiBaseUrl,
  redactSecrets,
  resolveCallbackHost,
} from "../src/utils/security.ts";

function withTempConfigDir(fn: (dir: string) => Promise<void> | void): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "gemini-cc-test-"));
  const prev = process.env.GEMINI_CC_CONFIG_DIR;
  process.env.GEMINI_CC_CONFIG_DIR = dir;
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      if (prev === undefined) delete process.env.GEMINI_CC_CONFIG_DIR;
      else process.env.GEMINI_CC_CONFIG_DIR = prev;
      rmSync(dir, { recursive: true, force: true });
    });
}

describe("utils/security", () => {
  it("accepts businessaicode and cloudcode-pa base URLs", () => {
    assert.equal(assertSafeApiBaseUrl(`${BUSINESS_AICODE_ENDPOINT}/`), BUSINESS_AICODE_ENDPOINT);
    assert.equal(assertSafeApiBaseUrl(CLOUDCODE_PA_ENDPOINT), CLOUDCODE_PA_ENDPOINT);
    assert.equal(resolveBackendEndpoint("enterprise"), BUSINESS_AICODE_ENDPOINT);
    assert.equal(resolveBackendEndpoint("subscription"), CLOUDCODE_PA_ENDPOINT);
  });

  it("rejects Vertex AI URLs (global and regional)", () => {
    assert.throws(() => assertSafeApiBaseUrl("https://aiplatform.googleapis.com"), /Vertex AI/i);
    assert.throws(
      () => assertSafeApiBaseUrl("https://us-central1-aiplatform.googleapis.com"),
      /Vertex AI/i,
    );
  });

  it("rejects non-HTTPS and non-Google URLs", () => {
    assert.throws(() => assertSafeApiBaseUrl("http://businessaicode.googleapis.com"), /https/i);
    assert.throws(() => assertSafeApiBaseUrl("https://evil.example.com"), /not allowed/i);
  });

  it("normalizes loopback callback hosts and rejects non-loopback", () => {
    assert.equal(resolveCallbackHost("localhost"), "127.0.0.1");
    assert.equal(resolveCallbackHost("127.0.0.1"), "127.0.0.1");
    assert.equal(resolveCallbackHost("::1"), "::1");
    assert.throws(() => resolveCallbackHost("0.0.0.0"), /loopback/i);
  });

  it("redacts access tokens, refresh tokens, Bearer headers, and JSON token fields", () => {
    const raw =
      'Bearer secret_bearer_tok ya29.secret_tok_123 refresh_token="1//0gAbCdEfGhIjKlMnOpQrStUvWxYz"';
    const clean = redactSecrets(raw);
    assert.doesNotMatch(clean, /secret_bearer_tok/);
    assert.doesNotMatch(clean, /ya29\.secret_tok_123/);
    assert.doesNotMatch(clean, /1\/\/0gAbCdEfGhIjKlMnOpQrStUvWxYz/);
    assert.match(clean, /Bearer \[redacted\]/);
  });
});

describe("upstream/accounts & config", () => {
  it("persists accounts with 0600 permissions, supports switch/remove, and recovers from corrupt JSON", async () => {
    await withTempConfigDir(() => {
      const cfg = loadConfig();
      assert.equal(cfg.defaultThinkingEffort, "medium");
      assert.equal(cfg.modelTiers.opus, "gemini-4-neon");
      assert.equal(cfg.modelTiers.sonnet, "gemini-4-argon");
      assert.equal(cfg.modelTiers.haiku, "gemini-4-hydrogen");
      saveConfig({ ...cfg, mode: "enterprise", projectId: "my-gcp-proj" });
      assert.equal(loadConfig().mode, "enterprise");

      upsertAccount({
        access: "ya29.a1",
        refresh: "1//refresh-account-one-1234567890",
        expires: Date.now() + 3600_000,
        email: "one@example.com",
      });
      upsertAccount({
        access: "ya29.a2",
        refresh: "1//refresh-account-two-1234567890",
        expires: Date.now() + 3600_000,
        email: "two@example.com",
      });

      const mode = statSync(getAccountsPath()).mode & 0o777;
      assert.equal(mode, 0o600);

      assert.equal(listAccounts().length, 2);
      const switched = switchAccount("one@example.com");
      assert.equal(switched.email, "one@example.com");
      assert.equal(removeAccount("two@example.com"), true);
      assert.equal(listAccounts().length, 1);

      // Corrupt JSON resets cleanly to empty store
      writeFileSync(getAccountsPath(), "{not-valid-json", "utf8");
      assert.deepEqual(loadAccountStore(), { version: 1, accounts: {} });
    });
  });
});

describe("upstream/client", () => {
  it("fails over to next linked account on 429 and refreshes expiring token", async () => {
    await withTempConfigDir(async () => {
      upsertAccount({
        access: "ya29.first",
        refresh: "1//refresh-first-12345678901234567890",
        expires: Date.now() + 3600_000,
        email: "first@example.com",
      });
      upsertAccount(
        {
          access: "ya29.second-stale",
          refresh: "1//refresh-second-12345678901234567890",
          expires: Date.now() + 60_000, // within 5m skew -> must refresh
          email: "second@example.com",
        },
        false,
      );

      let refreshed = false;
      const seenAuth: string[] = [];
      const res = await sendUpstreamRequest({
        path: "/v1internal:streamGenerateContent",
        mode: "subscription",
        body: { test: true },
        refreshFn: async (creds) => {
          refreshed = true;
          return { ...creds, access: "ya29.second-fresh", expires: Date.now() + 3600_000 };
        },
        fetchImpl: (async (_url: unknown, init?: { headers?: Record<string, string> }) => {
          const auth = init?.headers?.Authorization ?? "";
          seenAuth.push(auth);
          if (auth.includes("ya29.first")) {
            return new Response("rate limited", { status: 429 });
          }
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }) as unknown as typeof import("undici").fetch,
      });

      assert.equal(res.ok, true);
      assert.equal(res.status, 200);
      assert.equal(res.accountId, "second@example.com");
      assert.equal(refreshed, true);
      assert.deepEqual(seenAuth, ["Bearer ya29.first", "Bearer ya29.second-fresh"]);
    });
  });

  it("surfaces Enterprise 403/404 directly without falling back to Vertex AI", async () => {
    await withTempConfigDir(async () => {
      upsertAccount({
        access: "ya29.ent-secret-token",
        refresh: "1//refresh-ent-12345678901234567890",
        expires: Date.now() + 3600_000,
        email: "ent@example.com",
      });

      const urls: string[] = [];
      const res = await sendUpstreamRequest({
        path: "/v1internal:streamGenerateContent",
        mode: "enterprise",
        body: {},
        fetchImpl: (async (url: unknown) => {
          urls.push(String(url));
          return new Response("Forbidden for ya29.ent-secret-token", { status: 403 });
        }) as unknown as typeof import("undici").fetch,
      });

      assert.equal(res.ok, false);
      assert.equal(res.status, 403);
      assert.equal(res.endpoint, BUSINESS_AICODE_ENDPOINT);
      assert.equal(urls.length, 1);
      assert.ok(urls[0].startsWith(BUSINESS_AICODE_ENDPOINT));
      assert.doesNotMatch(res.bodyText, /ya29\.ent-secret-token/);
    });
  });
});
