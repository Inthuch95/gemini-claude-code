#!/usr/bin/env node
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { runMcpServer } from "../mcp/server.ts";
import { startProxyServer } from "../server/server.ts";
import type { ThinkingEffort } from "../types/upstream.ts";
import { listAccounts, removeAccount, switchAccount, upsertAccount } from "../upstream/accounts.ts";
import { getConfigDir, loadConfig, saveConfig } from "../upstream/config.ts";
import { DEFAULT_IMAGE_MODEL, generateImage } from "../upstream/image.ts";
import { loginWithGoogleOAuth } from "../upstream/oauth.ts";
import { Logger } from "../utils/logger.ts";
import { maskEmail } from "../utils/security.ts";

const VALID_EFFORTS = new Set<ThinkingEffort>(["off", "low", "medium", "high", "xhigh"]);

function parseFlags(args: string[]): {
  port?: number;
  thinking?: ThinkingEffort;
  debug: boolean;
  rest: string[];
} {
  let port: number | undefined;
  let thinking: ThinkingEffort | undefined;
  let debug = false;
  const rest: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--") {
      rest.push(...args.slice(i + 1));
      break;
    }
    if (arg === "--debug") {
      debug = true;
    } else if (arg === "--port" && args[i + 1]) {
      port = Number(args[++i]);
    } else if (arg === "--thinking" && args[i + 1]) {
      const val = args[++i] as ThinkingEffort;
      if (!VALID_EFFORTS.has(val)) {
        throw new Error(`Invalid --thinking value "${val}". Use low, medium, high, or xhigh.`);
      }
      thinking = val;
    } else {
      rest.push(arg);
    }
  }
  return { port, thinking, debug, rest };
}

function printHelp(): void {
  console.log(`gemini-cc — Local Anthropic-compatible proxy for Gemini Enterprise & Antigravity

Usage:
  gemini-cc login                                  Sign in with Google OAuth
  gemini-cc accounts [list | switch <id> | remove <id>]
  gemini-cc project [subscription | <gcp-project-id>]
  gemini-cc serve [--port 8787] [--thinking medium] [--debug]
  gemini-cc claude [--thinking medium] [--debug] [-- <claude-args...>]
  gemini-cc image <prompt> [--model ${DEFAULT_IMAGE_MODEL}] [--aspect-ratio 1:1] [--out <path>]
  gemini-cc mcp                                    Run stdio MCP server exposing generate_image
`);
}

function parseImageFlags(args: string[]): {
  prompt: string;
  model?: string;
  aspectRatio?: string;
  outputPath?: string;
} {
  let model: string | undefined;
  let aspectRatio: string | undefined;
  let outputPath: string | undefined;
  const positional: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--model" && args[i + 1]) {
      model = args[++i];
    } else if ((arg === "--aspect-ratio" || arg === "--aspect") && args[i + 1]) {
      aspectRatio = args[++i];
    } else if ((arg === "--out" || arg === "-o") && args[i + 1]) {
      outputPath = args[++i];
    } else {
      positional.push(arg);
    }
  }
  return { prompt: positional.join(" ").trim(), model, aspectRatio, outputPath };
}

function ensureServeToken(): string {
  const cfg = loadConfig();
  if (cfg.serveAuthToken) return cfg.serveAuthToken;
  const token = `gcc_${randomBytes(24).toString("hex")}`;
  saveConfig({ ...cfg, serveAuthToken: token });
  return token;
}

export async function runCli(argv: string[]): Promise<number> {
  const [cmd, ...args] = argv;
  if (!cmd || cmd === "-h" || cmd === "--help" || cmd === "help") {
    printHelp();
    return 0;
  }

  if (cmd === "login") {
    const creds = await loginWithGoogleOAuth((url) => {
      console.log(`Open this URL in your browser to sign in:\n${url}`);
    });
    const stored = upsertAccount(creds, true);
    console.log(`Signed in as ${maskEmail(stored.email) ?? stored.accountId}`);
    return 0;
  }

  if (cmd === "accounts") {
    const [sub = "list", target] = args;
    if (sub === "list") {
      const accounts = listAccounts();
      if (accounts.length === 0) {
        console.log("No linked accounts. Run `gemini-cc login`.");
        return 0;
      }
      accounts.forEach((a, idx) => {
        const marker = a.active ? "*" : " ";
        console.log(`${marker} ${idx + 1}. ${maskEmail(a.email) ?? a.accountId}`);
      });
      return 0;
    }
    if (sub === "switch" && target) {
      const switched = switchAccount(target);
      console.log(`Active account: ${maskEmail(switched.email) ?? switched.accountId}`);
      return 0;
    }
    if (sub === "remove" && target) {
      const removed = removeAccount(target);
      console.log(removed ? `Removed account ${target}` : `Account ${target} not found`);
      return removed ? 0 : 1;
    }
    throw new Error("Usage: gemini-cc accounts [list | switch <index|email> | remove <email>]");
  }

  if (cmd === "project") {
    const cfg = loadConfig();
    const target = args[0];
    if (!target) {
      console.log(
        cfg.mode === "enterprise"
          ? `mode: enterprise (project: ${cfg.projectId ?? "unset"})`
          : "mode: subscription",
      );
      return 0;
    }
    if (target === "subscription") {
      saveConfig({ ...cfg, mode: "subscription", projectId: undefined });
      console.log("Switched to Subscription mode (cloudcode-pa.googleapis.com)");
      return 0;
    }
    saveConfig({ ...cfg, mode: "enterprise", projectId: target });
    console.log(`Switched to Enterprise mode (businessaicode.googleapis.com, project: ${target})`);
    return 0;
  }

  if (cmd === "serve") {
    const flags = parseFlags(args);
    const authToken = ensureServeToken();
    const proxy = await startProxyServer({
      port: flags.port ?? 8787,
      authToken,
      debug: flags.debug,
      defaultThinkingEffort: flags.thinking,
    });
    console.log(`gemini-cc proxy listening on ${proxy.baseUrl}`);
    console.log(`export ANTHROPIC_BASE_URL=${proxy.baseUrl}`);
    console.log(`export ANTHROPIC_AUTH_TOKEN=${authToken}`);

    await new Promise<void>((resolve) => {
      const shutdown = () => {
        void proxy.close().then(() => resolve());
      };
      process.once("SIGINT", shutdown);
      process.once("SIGTERM", shutdown);
    });
    return 0;
  }

  if (cmd === "claude") {
    const flags = parseFlags(args);
    const sessionToken = `gcc_sess_${randomBytes(24).toString("hex")}`;
    const logDir = getConfigDir();
    mkdirSync(logDir, { recursive: true, mode: 0o700 });
    const logFile = join(logDir, "proxy.log");
    const fileLogger = new Logger(flags.debug, (line) => {
      try {
        appendFileSync(logFile, `${line}\n`, { encoding: "utf8", mode: 0o600 });
      } catch {
        // ignore log write errors
      }
    });
    const proxy = await startProxyServer({
      port: 0,
      authToken: sessionToken,
      debug: flags.debug,
      defaultThinkingEffort: flags.thinking,
      logger: fileLogger,
    });

    const claudeBin = process.env.GEMINI_CC_CLAUDE_BIN || "claude";
    try {
      const exitCode = await new Promise<number>((resolve, reject) => {
        const child = spawn(claudeBin, flags.rest, {
          stdio: "inherit",
          env: {
            ...process.env,
            ANTHROPIC_BASE_URL: proxy.baseUrl,
            ANTHROPIC_AUTH_TOKEN: sessionToken,
          },
        });
        child.once("error", reject);
        child.once("exit", (code) => resolve(code ?? 0));
      });
      return exitCode;
    } finally {
      await proxy.close();
    }
  }

  if (cmd === "image") {
    const flags = parseImageFlags(args);
    if (!flags.prompt) {
      throw new Error(
        `Usage: gemini-cc image <prompt> [--model ${DEFAULT_IMAGE_MODEL}] [--aspect-ratio 1:1] [--out <path>]`,
      );
    }
    const result = await generateImage({
      prompt: flags.prompt,
      model: flags.model,
      aspectRatio: flags.aspectRatio,
      outputPath: flags.outputPath,
    });
    console.log(result.path);
    return 0;
  }

  if (cmd === "mcp") {
    await runMcpServer();
    return 0;
  }

  throw new Error(`Unknown command "${cmd}". Run \`gemini-cc --help\`.`);
}

const isDirectRun =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;

if (isDirectRun) {
  runCli(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exitCode = 1;
    });
}
