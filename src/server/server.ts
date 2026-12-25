import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { resolveModelRoute } from "../translator/models.ts";
import { ThoughtSignatureCache, translateAnthropicRequest } from "../translator/request.ts";
import { AnthropicSseTranslator, formatSseEvent } from "../translator/sse.ts";
import type { AnthropicMessagesRequest, GeminiStreamChunk } from "../types/protocol.ts";
import type { ThinkingEffort, UpstreamResponse } from "../types/upstream.ts";
import { getActiveAccount } from "../upstream/accounts.ts";
import {
  loadCodeAssistProject,
  resolveBusinessLicense,
  sendUpstreamRequest,
  type UpstreamRequestOptions,
} from "../upstream/client.ts";
import { loadConfig } from "../upstream/config.ts";
import { Logger } from "../utils/logger.ts";
import { redactSecrets } from "../utils/security.ts";
import { estimateInputTokens } from "../utils/tokens.ts";

export interface ProxyServerOptions {
  port?: number;
  authToken: string;
  debug?: boolean;
  defaultThinkingEffort?: ThinkingEffort;
  logger?: Logger;
  upstreamCaller?: (opts: UpstreamRequestOptions) => Promise<UpstreamResponse>;
}

export interface RunningProxy {
  server: Server;
  host: "127.0.0.1";
  port: number;
  baseUrl: string;
  authToken: string;
  close: () => Promise<void>;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

function sendAnthropicError(
  res: ServerResponse,
  status: number,
  errorType: string,
  message: string,
): void {
  sendJson(res, status, {
    type: "error",
    error: { type: errorType, message: redactSecrets(message) },
  });
}

function isAuthorized(req: IncomingMessage, expectedToken: string): boolean {
  const apiKey = req.headers["x-api-key"];
  if (typeof apiKey === "string" && apiKey === expectedToken) return true;
  const auth = req.headers.authorization;
  if (typeof auth === "string" && auth.startsWith("Bearer ")) {
    return auth.slice("Bearer ".length) === expectedToken;
  }
  return false;
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function parseGeminiSseLine(line: string): GeminiStreamChunk | undefined {
  const trimmed = line.trim();
  if (!trimmed.startsWith("data:")) return undefined;
  const data = trimmed.slice(5).trim();
  if (!data || data === "[DONE]") return undefined;
  try {
    const parsed = JSON.parse(data) as GeminiStreamChunk & { response?: GeminiStreamChunk };
    return parsed.response ?? parsed;
  } catch {
    return undefined;
  }
}

function parseGeminiSseChunks(bodyText: string): GeminiStreamChunk[] {
  const chunks: GeminiStreamChunk[] = [];
  for (const line of bodyText.split(/\r?\n/)) {
    const chunk = parseGeminiSseLine(line);
    if (chunk) chunks.push(chunk);
  }
  if (chunks.length === 0 && bodyText.trim().startsWith("{")) {
    try {
      const parsed = JSON.parse(bodyText) as GeminiStreamChunk & { response?: GeminiStreamChunk };
      chunks.push(parsed.response ?? parsed);
    } catch {
      // ignore
    }
  }
  return chunks;
}

export async function startProxyServer(options: ProxyServerOptions): Promise<RunningProxy> {
  const logger = options.logger ?? new Logger(options.debug ?? false);
  const upstreamCaller = options.upstreamCaller ?? sendUpstreamRequest;
  const signatureCache = new ThoughtSignatureCache();

  const server = createServer(async (req, res) => {
    const requestId = `req_${randomUUID().slice(0, 8)}`;
    const startMs = Date.now();
    const url = new URL(req.url || "/", "http://127.0.0.1");

    if (req.method === "GET" && url.pathname === "/health") {
      const cfg = loadConfig();
      sendJson(res, 200, {
        ok: true,
        mode: cfg.mode,
        defaultThinkingEffort: options.defaultThinkingEffort ?? cfg.defaultThinkingEffort,
      });
      return;
    }

    if (url.pathname.startsWith("/v1/")) {
      if (!isAuthorized(req, options.authToken)) {
        sendAnthropicError(res, 401, "authentication_error", "Invalid or missing local bearer token");
        return;
      }
    }

    if (req.method === "POST" && url.pathname === "/v1/messages/count_tokens") {
      try {
        const raw = await readBody(req);
        const parsed = JSON.parse(raw) as Partial<AnthropicMessagesRequest>;
        const input_tokens = estimateInputTokens(parsed);
        sendJson(res, 200, { input_tokens });
      } catch {
        sendAnthropicError(res, 400, "invalid_request_error", "Invalid JSON body");
      }
      return;
    }

    if (req.method === "POST" && url.pathname === "/v1/messages") {
      let body: AnthropicMessagesRequest;
      try {
        body = JSON.parse(await readBody(req)) as AnthropicMessagesRequest;
      } catch {
        sendAnthropicError(res, 400, "invalid_request_error", "Invalid JSON body");
        return;
      }

      const cfg = loadConfig();
      const route = resolveModelRoute(body.model, body.thinking, {
        tiers: cfg.modelTiers,
        defaultEffort: options.defaultThinkingEffort ?? cfg.defaultThinkingEffort,
      });
      const geminiBody = translateAnthropicRequest(body, signatureCache);

      logger.debug("wire.request", { requestId, runtimeModelId: route.runtimeModelId, geminiBody });

      const abortController = new AbortController();
      res.on("close", () => {
        if (!res.writableEnded) abortController.abort();
      });

      let upstreamRes: UpstreamResponse;
      try {
        let resolvedProject = cfg.projectId;
        if (!resolvedProject && cfg.mode === "subscription" && !options.upstreamCaller) {
          const active = await getActiveAccount();
          resolvedProject = await loadCodeAssistProject(active.access);
        }

        let upstreamPath = "/v1internal:streamGenerateContent?alt=sse";
        let upstreamBody: Record<string, unknown> = {
          model: route.runtimeModelId,
          ...(resolvedProject ? { project: resolvedProject } : {}),
          request: geminiBody,
        };

        if (cfg.mode === "enterprise" && cfg.projectId) {
          let license = { userTier: "gcp-ge-standard-tier", location: "global" };
          if (!options.upstreamCaller) {
            const active = await getActiveAccount();
            license = await resolveBusinessLicense(active.access, cfg.projectId);
          }
          upstreamPath = `/v1beta/projects/${encodeURIComponent(cfg.projectId)}/locations/${encodeURIComponent(license.location)}:streamGenerateContent?alt=sse`;
          upstreamBody = {
            model: route.runtimeModelId,
            ...geminiBody,
            entitlement: { userTier: license.userTier },
          };
        }

        upstreamRes = await upstreamCaller({
          path: upstreamPath,
          method: "POST",
          body: upstreamBody,
          stream: Boolean(body.stream),
          signal: abortController.signal,
        });
      } catch (err) {
        if (abortController.signal.aborted) return;
        const msg = err instanceof Error ? err.message : String(err);
        logger.error("upstream.exception", { requestId, error: msg });
        sendAnthropicError(res, 502, "api_error", msg);
        return;
      }

      if (!upstreamRes.ok) {
        const errorType =
          upstreamRes.status === 429
            ? "rate_limit_error"
            : upstreamRes.status === 403 || upstreamRes.status === 401
              ? "permission_error"
              : "api_error";
        logger.error("upstream.error", {
          requestId,
          status: upstreamRes.status,
          endpoint: upstreamRes.endpoint,
          mappedModel: route.runtimeModelId,
          latencyMs: Date.now() - startMs,
        });
        sendAnthropicError(res, upstreamRes.status, errorType, upstreamRes.bodyText || "Upstream error");
        return;
      }

      const sse = new AnthropicSseTranslator(body.model, `msg_${requestId}`, signatureCache);

      if (body.stream && upstreamRes.bodyStream) {
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
        });
        res.flushHeaders();

        const decoder = new TextDecoder();
        let buffer = "";
        let finishReason: string | undefined;

        const processLine = (line: string) => {
          const chunk = parseGeminiSseLine(line);
          if (!chunk) return;
          const candidateFinish = chunk.candidates?.[0]?.finishReason;
          if (candidateFinish) finishReason = candidateFinish;
          for (const evt of sse.pushChunk(chunk)) {
            res.write(formatSseEvent(evt));
          }
        };

        try {
          for await (const rawChunk of upstreamRes.bodyStream) {
            if (abortController.signal.aborted) break;
            buffer += decoder.decode(rawChunk, { stream: true });
            const lines = buffer.split(/\r?\n/);
            buffer = lines.pop() ?? "";
            for (const line of lines) {
              processLine(line);
            }
          }
          buffer += decoder.decode();
          if (buffer.trim()) {
            for (const line of buffer.split(/\r?\n/)) {
              processLine(line);
            }
          }

          if (!abortController.signal.aborted) {
            for (const evt of sse.finish(finishReason)) {
              res.write(formatSseEvent(evt));
            }
            res.end();
          }
        } catch (err) {
          if (!abortController.signal.aborted) {
            const msg = redactSecrets(err instanceof Error ? err.message : String(err));
            logger.error("upstream.stream_error", { requestId, error: msg });
            res.write(
              formatSseEvent({
                event: "error",
                data: { type: "error", error: { type: "api_error", message: msg } },
              }),
            );
            res.end();
          }
          return;
        }

        logger.info("request.complete", {
          requestId,
          requestedModel: body.model,
          mappedModel: route.runtimeModelId,
          endpoint: upstreamRes.endpoint,
          status: 200,
          latencyMs: Date.now() - startMs,
          usage: sse.getUsage(),
        });
        return;
      }

      const chunks = parseGeminiSseChunks(upstreamRes.bodyText);
      const events = chunks.flatMap((chunk) => sse.pushChunk(chunk));
      const finishReason = chunks.at(-1)?.candidates?.[0]?.finishReason;
      events.push(...sse.finish(finishReason));

      logger.info("request.complete", {
        requestId,
        requestedModel: body.model,
        mappedModel: route.runtimeModelId,
        endpoint: upstreamRes.endpoint,
        status: 200,
        latencyMs: Date.now() - startMs,
        usage: sse.getUsage(),
      });

      if (body.stream) {
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        });
        for (const evt of events) {
          res.write(formatSseEvent(evt));
        }
        res.end();
      } else {
        const text = chunks
          .flatMap((c) => c.candidates?.[0]?.content?.parts ?? [])
          .filter((p) => !p.thought && typeof p.text === "string")
          .map((p) => p.text)
          .join("");
        sendJson(res, 200, {
          id: `msg_${requestId}`,
          type: "message",
          role: "assistant",
          model: body.model,
          content: [{ type: "text", text }],
          stop_reason: "end_turn",
          stop_sequence: null,
          usage: sse.getUsage(),
        });
      }
      return;
    }

    sendAnthropicError(res, 404, "not_found_error", `Route ${req.method} ${url.pathname} not found`);
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, "127.0.0.1", () => resolve());
  });

  const addr = server.address() as AddressInfo;
  return {
    server,
    host: "127.0.0.1",
    port: addr.port,
    baseUrl: `http://127.0.0.1:${addr.port}`,
    authToken: options.authToken,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}
