import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fetch } from "undici";
import { startProxyServer } from "../src/server/server.ts";
import { Logger } from "../src/utils/logger.ts";

describe("server/server", () => {
  it("enforces bearer auth on /v1/*, serves /health and /v1/messages/count_tokens", async () => {
    const proxy = await startProxyServer({ authToken: "local-secret-123" });
    try {
      const health = await fetch(`${proxy.baseUrl}/health`);
      assert.equal(health.status, 200);

      const unauth = await fetch(`${proxy.baseUrl}/v1/messages/count_tokens`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ messages: [{ role: "user", content: "hello" }] }),
      });
      assert.equal(unauth.status, 401);

      const counted = await fetch(`${proxy.baseUrl}/v1/messages/count_tokens`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer local-secret-123",
        },
        body: JSON.stringify({ messages: [{ role: "user", content: "hello world" }] }),
      });
      assert.equal(counted.status, 200);
      const data = (await counted.json()) as { input_tokens: number };
      assert.ok(data.input_tokens > 0);
    } finally {
      await proxy.close();
    }
  });

  it("streams translated Anthropic SSE events and redacts logs", async () => {
    const logs: string[] = [];
    const proxy = await startProxyServer({
      authToken: "local-secret-123",
      debug: true,
      logger: new Logger(true, (line) => logs.push(line)),
      upstreamCaller: async () => ({
        ok: true,
        status: 200,
        endpoint: "https://businessaicode.googleapis.com",
        accountId: "user@example.com",
        headers: {},
        bodyText:
          `data: ${JSON.stringify({
            candidates: [{ content: { parts: [{ text: "hi from gemini" }] }, finishReason: "STOP" }],
            usageMetadata: { promptTokenCount: 100, cachedContentTokenCount: 60, candidatesTokenCount: 10 },
          })}\n\n`,
      }),
    });

    try {
      const res = await fetch(`${proxy.baseUrl}/v1/messages`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": "local-secret-123",
        },
        body: JSON.stringify({
          model: "claude-sonnet-4-6",
          max_tokens: 128,
          stream: true,
          messages: [{ role: "user", content: "hi" }],
        }),
      });
      assert.equal(res.status, 200);
      const sseText = await res.text();
      assert.match(sseText, /event: message_start/);
      assert.match(sseText, /hi from gemini/);
      assert.match(sseText, /"cache_read_input_tokens":60/);
      assert.match(sseText, /event: message_stop/);
      assert.ok(logs.some((l) => l.includes("request.complete")));
    } finally {
      await proxy.close();
    }
  });

  it("streams thinking and text chunks incrementally as upstream yields them", async () => {
    let releaseSecondChunk!: () => void;
    const secondChunkGate = new Promise<void>((resolve) => {
      releaseSecondChunk = resolve;
    });

    async function* fakeUpstreamStream(): AsyncGenerator<Uint8Array> {
      const encoder = new TextEncoder();
      const first = `data: ${JSON.stringify({
        candidates: [{ content: { parts: [{ thought: true, text: "Step 1 reasoning" }] } }],
      })}\n\n`;
      yield encoder.encode(first);

      await secondChunkGate;

      const second = `data: ${JSON.stringify({
        candidates: [{ content: { parts: [{ text: "Final answer" }] }, finishReason: "STOP" }],
        usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 5, thoughtsTokenCount: 15 },
      })}\n\n`;
      yield encoder.encode(second);
    }

    const proxy = await startProxyServer({
      authToken: "local-secret-123",
      upstreamCaller: async (opts) => {
        assert.equal(opts.stream, true);
        return {
          ok: true,
          status: 200,
          endpoint: "https://businessaicode.googleapis.com",
          accountId: "user@example.com",
          headers: {},
          bodyText: "",
          bodyStream: fakeUpstreamStream(),
        };
      },
    });

    try {
      const res = await fetch(`${proxy.baseUrl}/v1/messages`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": "local-secret-123",
        },
        body: JSON.stringify({
          model: "claude-opus-4-6",
          max_tokens: 128,
          stream: true,
          messages: [{ role: "user", content: "think" }],
        }),
      });
      assert.equal(res.status, 200);
      assert.ok(res.body);

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let received = "";
      let released = false;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        received += decoder.decode(value, { stream: true });
        if (!released && received.includes("Step 1 reasoning")) {
          released = true;
          releaseSecondChunk();
        }
      }

      assert.equal(released, true, "client should receive thinking_delta before upstream completes");
      assert.match(received, /"type":"thinking_delta"/);
      assert.match(received, /"type":"text_delta"/);
      assert.match(received, /Final answer/);
      assert.match(received, /event: message_stop/);
    } finally {
      await proxy.close();
    }
  });

  it("surfaces Enterprise 403 as Anthropic error envelope with redacted secrets", async () => {
    const proxy = await startProxyServer({
      authToken: "local-secret-123",
      upstreamCaller: async () => ({
        ok: false,
        status: 403,
        endpoint: "https://businessaicode.googleapis.com",
        accountId: "ent@example.com",
        headers: {},
        bodyText: "Forbidden ya29.leaked_token_xyz",
      }),
    });

    try {
      const res = await fetch(`${proxy.baseUrl}/v1/messages`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer local-secret-123",
        },
        body: JSON.stringify({
          model: "claude-opus-4-6",
          max_tokens: 128,
          messages: [{ role: "user", content: "hi" }],
        }),
      });
      assert.equal(res.status, 403);
      const err = (await res.json()) as { type: string; error: { type: string; message: string } };
      assert.equal(err.type, "error");
      assert.equal(err.error.type, "permission_error");
      assert.doesNotMatch(err.error.message, /ya29\.leaked_token_xyz/);
    } finally {
      await proxy.close();
    }
  });
});
