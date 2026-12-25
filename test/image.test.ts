import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { handleMcpMessage } from "../src/mcp/server.ts";
import { DEFAULT_CONFIG, saveConfig } from "../src/upstream/config.ts";
import { DEFAULT_IMAGE_MODEL, generateImage } from "../src/upstream/image.ts";
import type { UpstreamRequestOptions } from "../src/upstream/client.ts";

function withTempDir(fn: (dir: string) => Promise<void> | void): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "gemini-cc-img-test-"));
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

describe("generateImage", () => {
  it("generates and saves an image in subscription mode", () =>
    withTempDir(async (dir) => {
      saveConfig({ ...DEFAULT_CONFIG, mode: "subscription" });

      const pngBytes = Buffer.from("fake-png-binary-content");
      let captured: UpstreamRequestOptions | undefined;

      const outFile = join(dir, "out", "cat.png");
      const result = await generateImage({
        prompt: "a cyberpunk cat",
        aspectRatio: "16:9",
        outputPath: outFile,
        upstreamCaller: async (opts) => {
          captured = opts;
          const chunk = {
            response: {
              candidates: [
                {
                  content: {
                    parts: [
                      { text: "Here is your cat." },
                      {
                        inlineData: {
                          mimeType: "image/png",
                          data: pngBytes.toString("base64"),
                        },
                      },
                    ],
                  },
                },
              ],
            },
          };
          return {
            ok: true,
            status: 200,
            endpoint: "https://cloudcode-pa.googleapis.com",
            accountId: "test@example.com",
            headers: {},
            bodyText: `data: ${JSON.stringify(chunk)}\n\n`,
          };
        },
      });

      assert.equal(captured?.path, "/v1internal:streamGenerateContent?alt=sse");
      const body = captured?.body as Record<string, unknown>;
      assert.equal(body.model, DEFAULT_IMAGE_MODEL);
      const req = body.request as Record<string, unknown>;
      assert.deepEqual(req.generationConfig, {
        responseModalities: ["TEXT", "IMAGE"],
        imageConfig: { aspectRatio: "16:9" },
      });

      assert.equal(result.path, outFile);
      assert.equal(result.mimeType, "image/png");
      assert.equal(result.bytes, pngBytes.byteLength);
      assert.equal(result.text, "Here is your cat.");
      assert.deepEqual(readFileSync(outFile), pngBytes);
    }));

  it("routes to enterprise endpoint when configured", () =>
    withTempDir(async (dir) => {
      saveConfig({ ...DEFAULT_CONFIG, mode: "enterprise", projectId: "my-ent-proj" });

      const jpgBytes = Buffer.from("fake-jpg-bytes");
      let captured: UpstreamRequestOptions | undefined;

      const result = await generateImage({
        prompt: "minimalist logo",
        model: "gemini-3.1-flash-image",
        cwd: dir,
        upstreamCaller: async (opts) => {
          captured = opts;
          return {
            ok: true,
            status: 200,
            endpoint: "https://businessaicode.googleapis.com",
            accountId: "test@example.com",
            headers: {},
            bodyText: JSON.stringify({
              candidates: [
                {
                  content: {
                    parts: [
                      {
                        inlineData: {
                          mimeType: "image/jpeg",
                          data: jpgBytes.toString("base64"),
                        },
                      },
                    ],
                  },
                },
              ],
            }),
          };
        },
      });

      assert.equal(
        captured?.path,
        "/v1beta/projects/my-ent-proj/locations/global:streamGenerateContent?alt=sse",
      );
      const body = captured?.body as Record<string, unknown>;
      assert.equal(body.model, "gemini-3.1-flash-image");
      assert.deepEqual(body.entitlement, { userTier: "gcp-ge-standard-tier" });
      assert.ok(result.path.endsWith(".jpg"));
      assert.deepEqual(readFileSync(result.path), jpgBytes);
    }));

  it("rejects invalid aspect ratios and missing images", () =>
    withTempDir(async () => {
      await assert.rejects(
        () => generateImage({ prompt: "test", aspectRatio: "7:5" }),
        /Invalid aspectRatio/,
      );

      await assert.rejects(
        () =>
          generateImage({
            prompt: "test",
            upstreamCaller: async () => ({
              ok: true,
              status: 200,
              endpoint: "https://cloudcode-pa.googleapis.com",
              accountId: "test@example.com",
              headers: {},
              bodyText: JSON.stringify({
                candidates: [{ content: { parts: [{ text: "No image generated" }] } }],
              }),
            }),
          }),
        /did not return an image/,
      );
    }));
});

describe("MCP server", () => {
  it("handles initialize, tools/list, and tools/call for generate_image", async () => {
    const init = await handleMcpMessage({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26" },
    });
    assert.equal(init?.id, 1);
    assert.equal((init?.result as Record<string, unknown>).protocolVersion, "2025-03-26");

    const notif = await handleMcpMessage({
      jsonrpc: "2.0",
      method: "notifications/initialized",
    });
    assert.equal(notif, null);

    const list = await handleMcpMessage({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
    });
    const tools = (list?.result as { tools: Array<{ name: string }> }).tools;
    assert.equal(tools.length, 1);
    assert.equal(tools[0].name, "generate_image");

    const call = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "generate_image",
          arguments: { prompt: "a red apple", aspectRatio: "1:1" },
        },
      },
      {
        generateImageFn: async (opts) => ({
          path: "/tmp/apple.png",
          mimeType: "image/png",
          bytes: 1234,
          model: opts.model ?? DEFAULT_IMAGE_MODEL,
        }),
      },
    );
    const content = (call?.result as { content: Array<{ type: string; text: string }> }).content;
    assert.match(content[0].text, /Path: \/tmp\/apple\.png/);
    assert.match(content[0].text, /1234 bytes/);
  });

  it("returns isError result when image generation throws", async () => {
    const call = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "generate_image", arguments: { prompt: "fail" } },
      },
      {
        generateImageFn: async () => {
          throw new Error("Quota exceeded");
        },
      },
    );
    const result = call?.result as { isError?: boolean; content: Array<{ text: string }> };
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /Quota exceeded/);
  });
});
