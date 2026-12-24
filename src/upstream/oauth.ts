import { createHash, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import { fetch as undiciFetch } from "undici";
import type { OAuthCredentials } from "../types/upstream.ts";
import { redactSecrets, resolveCallbackHost } from "../utils/security.ts";

export const REDIRECT_PORT = 51121;
export const REDIRECT_PATH = "/oauth-callback";
export const REDIRECT_URI = `http://localhost:${REDIRECT_PORT}${REDIRECT_PATH}`;
export const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
export const TOKEN_URL = "https://oauth2.googleapis.com/token";
export const OAUTH_CALLBACK_TIMEOUT_MS = 5 * 60 * 1000;

export const SCOPES = [
  "https://www.googleapis.com/auth/aicode",
  "https://www.googleapis.com/auth/cloud-platform",
  "https://www.googleapis.com/auth/userinfo.email",
  "https://www.googleapis.com/auth/userinfo.profile",
  "https://www.googleapis.com/auth/cclog",
  "https://www.googleapis.com/auth/experimentsandconfigs",
];

export const CLIENT_ID =
  process.env.GEMINI_CC_CLIENT_ID ||
  atob(
    "MTA3MTAwNjA2MDU5MS10bWhzc2luMmgyMWxjcmUyMzV2dG9sb2poNGc0MDNlc" +
      "C5hcHBzLmdvb2dsZXVzZXJjb250ZW50LmNvbQ==",
  );

export const CLIENT_SECRET =
  process.env.GEMINI_CC_CLIENT_SECRET ||
  atob("R09DU1BYLUs1OEZXUjQ" + "4NkxkTEoxbUxCOHNYQzR6NnFEQWY=");

export function generatePKCE(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

export function buildAuthUrl(challenge: string, state: string): string {
  const url = new URL(AUTH_URL);
  url.searchParams.set("client_id", CLIENT_ID);
  url.searchParams.set("redirect_uri", REDIRECT_URI);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", SCOPES.join(" "));
  url.searchParams.set("code_challenge", challenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("state", state);
  url.searchParams.set("access_type", "offline");
  url.searchParams.set("prompt", "consent");
  return url.toString();
}

function callbackHeaders(contentType = "text/html; charset=utf-8"): Record<string, string> {
  return {
    "Content-Type": contentType,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'; base-uri 'none'; form-action 'none'",
    "Referrer-Policy": "no-referrer",
  };
}

function closeServerGracefully(server: Server): void {
  if ("closeAllConnections" in server && typeof server.closeAllConnections === "function") {
    server.closeAllConnections();
  }
  server.close();
}

export interface CallbackHandle {
  codePromise: Promise<{ code: string; state: string }>;
  close: () => void;
}

export function startCallbackServer(expectedState: string): Promise<CallbackHandle> {
  const host = resolveCallbackHost();
  return new Promise((resolve, reject) => {
    let settled = false;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let resolveCode!: (value: { code: string; state: string }) => void;
    let rejectCode!: (error: Error) => void;

    const codePromise = new Promise<{ code: string; state: string }>((res, rej) => {
      resolveCode = res;
      rejectCode = rej;
    });

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      if (timeout) clearTimeout(timeout);
      fn();
    };

    const server = createServer((req, res) => {
      if (req.method !== "GET" && req.method !== "HEAD") {
        res.writeHead(405, callbackHeaders("text/plain; charset=utf-8"));
        res.end("Method Not Allowed");
        return;
      }
      const reqUrl = new URL(req.url || "/", `http://${host}:${REDIRECT_PORT}`);
      if (reqUrl.pathname !== REDIRECT_PATH) {
        res.writeHead(404, callbackHeaders("text/plain; charset=utf-8"));
        res.end("Not Found");
        return;
      }

      const error = reqUrl.searchParams.get("error");
      const code = reqUrl.searchParams.get("code");
      const state = reqUrl.searchParams.get("state");

      if (error) {
        res.writeHead(400, callbackHeaders());
        res.end("<h1>Authentication failed</h1><p>You may close this tab.</p>");
        finish(() => rejectCode(new Error(`OAuth error: ${redactSecrets(error)}`)));
        return;
      }
      if (!code || state !== expectedState) {
        res.writeHead(400, callbackHeaders());
        res.end("<h1>Invalid OAuth callback</h1><p>State mismatch or missing code.</p>");
        finish(() => rejectCode(new Error("OAuth callback state mismatch or missing code")));
        return;
      }

      res.writeHead(200, callbackHeaders());
      res.end("<h1>Authentication complete</h1><p>You may close this tab and return to the CLI.</p>");
      finish(() => resolveCode({ code, state }));
    });

    server.on("error", (err) => reject(err));
    server.listen(REDIRECT_PORT, host, () => {
      timeout = setTimeout(() => {
        closeServerGracefully(server);
        finish(() => rejectCode(new Error("OAuth callback timed out")));
      }, OAUTH_CALLBACK_TIMEOUT_MS);
      resolve({
        codePromise,
        close: () => {
          if (timeout) clearTimeout(timeout);
          closeServerGracefully(server);
        },
      });
    });
  });
}

async function fetchUserEmail(accessToken: string, fetchImpl = undiciFetch): Promise<string | undefined> {
  try {
    const res = await fetchImpl("https://www.googleapis.com/oauth2/v1/userinfo?alt=json", {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!res.ok) return undefined;
    const data = (await res.json()) as { email?: string };
    return typeof data.email === "string" ? data.email : undefined;
  } catch {
    return undefined;
  }
}

export async function exchangeAuthorizationCode(
  code: string,
  verifier: string,
  fetchImpl = undiciFetch,
): Promise<OAuthCredentials> {
  const body = new URLSearchParams({
    client_id: CLIENT_ID,
    client_secret: CLIENT_SECRET,
    code,
    code_verifier: verifier,
    grant_type: "authorization_code",
    redirect_uri: REDIRECT_URI,
  });

  const res = await fetchImpl(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`OAuth token exchange failed (${res.status}): ${redactSecrets(text)}`);
  }

  const data = JSON.parse(text) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
  };
  if (!data.access_token || !data.refresh_token) {
    throw new Error("OAuth token exchange response missing access_token or refresh_token");
  }

  const email = await fetchUserEmail(data.access_token, fetchImpl);
  return {
    access: data.access_token,
    refresh: data.refresh_token,
    expires: Date.now() + (data.expires_in ?? 3600) * 1000,
    email,
  };
}

export async function refreshAccessToken(
  credentials: OAuthCredentials,
  fetchImpl = undiciFetch,
): Promise<OAuthCredentials> {
  const body = new URLSearchParams({
    client_id: CLIENT_ID,
    client_secret: CLIENT_SECRET,
    refresh_token: credentials.refresh,
    grant_type: "refresh_token",
  });

  const res = await fetchImpl(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`OAuth token refresh failed (${res.status}): ${redactSecrets(text)}`);
  }

  const data = JSON.parse(text) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
  };
  if (!data.access_token) {
    throw new Error("OAuth token refresh response missing access_token");
  }

  return {
    ...credentials,
    access: data.access_token,
    refresh: data.refresh_token || credentials.refresh,
    expires: Date.now() + (data.expires_in ?? 3600) * 1000,
  };
}

export async function loginWithGoogleOAuth(onAuthUrl: (url: string) => void): Promise<OAuthCredentials> {
  const { verifier, challenge } = generatePKCE();
  const state = randomBytes(16).toString("hex");
  const server = await startCallbackServer(state);
  try {
    onAuthUrl(buildAuthUrl(challenge, state));
    const { code } = await server.codePromise;
    return await exchangeAuthorizationCode(code, verifier);
  } finally {
    server.close();
  }
}
