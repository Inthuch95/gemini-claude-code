import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { runCli } from "../src/cli/main.ts";
import { loadConfig } from "../src/upstream/config.ts";

describe("cli/main", () => {
  it("switches project mode between enterprise and subscription", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gemini-cc-cli-"));
    const prev = process.env.GEMINI_CC_CONFIG_DIR;
    process.env.GEMINI_CC_CONFIG_DIR = dir;
    try {
      assert.equal(await runCli(["project", "my-gcp-project"]), 0);
      assert.equal(loadConfig().mode, "enterprise");
      assert.equal(loadConfig().projectId, "my-gcp-project");

      assert.equal(await runCli(["project", "subscription"]), 0);
      assert.equal(loadConfig().mode, "subscription");
      assert.equal(loadConfig().projectId, undefined);
    } finally {
      if (prev === undefined) delete process.env.GEMINI_CC_CONFIG_DIR;
      else process.env.GEMINI_CC_CONFIG_DIR = prev;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("launches claude wrapper with ephemeral proxy and tears down on exit", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gemini-cc-wrap-"));
    const stubBin = join(dir, "fake-claude.mjs");
    writeFileSync(
      stubBin,
      `#!/usr/bin/env node
const baseUrl = process.env.ANTHROPIC_BASE_URL;
const token = process.env.ANTHROPIC_AUTH_TOKEN;
if (!baseUrl || !baseUrl.startsWith("http://127.0.0.1:") || !token) process.exit(2);
const res = await fetch(baseUrl + "/v1/messages/count_tokens", {
  method: "POST",
  headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
  body: JSON.stringify({ messages: [{ role: "user", content: "hi" }] }),
});
if (res.status !== 200) process.exit(3);
process.exit(0);
`,
      "utf8",
    );
    chmodSync(stubBin, 0o755);

    const prevBin = process.env.GEMINI_CC_CLAUDE_BIN;
    const prevCfg = process.env.GEMINI_CC_CONFIG_DIR;
    process.env.GEMINI_CC_CLAUDE_BIN = stubBin;
    process.env.GEMINI_CC_CONFIG_DIR = dir;
    try {
      const code = await runCli(["claude", "--thinking", "high"]);
      assert.equal(code, 0);
    } finally {
      if (prevBin === undefined) delete process.env.GEMINI_CC_CLAUDE_BIN;
      else process.env.GEMINI_CC_CLAUDE_BIN = prevBin;
      if (prevCfg === undefined) delete process.env.GEMINI_CC_CONFIG_DIR;
      else process.env.GEMINI_CC_CONFIG_DIR = prevCfg;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
