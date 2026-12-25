import { fetch as undiciFetch } from "undici";
import type {
  BackendMode,
  OAuthCredentials,
  StoredAccount,
  UpstreamResponse,
} from "../types/upstream.ts";
import { assertSafeApiBaseUrl, redactSecrets } from "../utils/security.ts";
import { failoverToNextAccount, getActiveAccount } from "./accounts.ts";
import { loadConfig } from "./config.ts";
import { refreshAccessToken } from "./oauth.ts";

export const BUSINESS_AICODE_ENDPOINT = "https://businessaicode.googleapis.com";
export const CLOUDCODE_PA_ENDPOINT = "https://cloudcode-pa.googleapis.com";

export interface BusinessLicense {
  userTier: string;
  location: string;
}

const licenseCache = new Map<string, { license: BusinessLicense; expiresAt: number }>();
const projectCache = new Map<string, { projectId?: string; expiresAt: number }>();
const LICENSE_CACHE_TTL_MS = 10 * 60 * 1000;

export async function loadCodeAssistProject(
  token: string,
  fetchImpl = undiciFetch,
): Promise<string | undefined> {
  const cached = projectCache.get(token);
  if (cached && cached.expiresAt > Date.now()) return cached.projectId;

  try {
    const res = await fetchImpl(`${CLOUDCODE_PA_ENDPOINT}/v1internal:loadCodeAssist`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        "User-Agent": "antigravity/1.0.0",
      },
      body: JSON.stringify({ metadata: { ideType: "ANTIGRAVITY" } }),
    });
    if (res.ok) {
      const data = (await res.json()) as {
        cloudaicompanionProject?: string | { id?: string };
      };
      const raw = data.cloudaicompanionProject;
      const projectId =
        typeof raw === "string" ? raw : typeof raw?.id === "string" ? raw.id : undefined;
      projectCache.set(token, { projectId, expiresAt: Date.now() + LICENSE_CACHE_TTL_MS });
      return projectId;
    }
  } catch {
    // ignore discovery error
  }
  return undefined;
}

export async function resolveBusinessLicense(
  token: string,
  projectId: string,
  fetchImpl = undiciFetch,
): Promise<BusinessLicense> {
  const key = `${projectId}`;
  const cached = licenseCache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.license;

  const fallback: BusinessLicense = {
    userTier: process.env.GEMINI_CC_USER_TIER?.trim() || "gcp-ge-standard-tier",
    location: process.env.GEMINI_CC_LOCATION?.trim() || "global",
  };

  try {
    const res = await fetchImpl(`${BUSINESS_AICODE_ENDPOINT}/v1beta:fetchLicenses`, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        "User-Agent": "antigravity/1.0.0",
        "X-Goog-User-Project": projectId,
      },
    });
    if (res.ok) {
      const data = (await res.json()) as {
        licenses?: Array<{ userTier?: string; projectId?: string; location?: string }>;
      };
      const licenses = Array.isArray(data.licenses) ? data.licenses : [];
      const matched = licenses.find((l) => l.projectId === projectId) ?? licenses[0];
      if (matched?.userTier) {
        const license: BusinessLicense = {
          userTier: matched.userTier,
          location: matched.location || fallback.location,
        };
        licenseCache.set(key, { license, expiresAt: Date.now() + LICENSE_CACHE_TTL_MS });
        return license;
      }
    }
  } catch {
    // fall back to default license tier/location
  }
  return fallback;
}

export function resolveBackendEndpoint(mode: BackendMode, overrideUrl?: string): string {
  const raw =
    overrideUrl?.trim() ||
    (mode === "enterprise" ? BUSINESS_AICODE_ENDPOINT : CLOUDCODE_PA_ENDPOINT);
  return assertSafeApiBaseUrl(raw);
}

export interface UpstreamRequestOptions {
  path: string;
  method?: "GET" | "POST";
  body?: unknown;
  headers?: Record<string, string>;
  mode?: BackendMode;
  baseUrlOverride?: string;
  stream?: boolean;
  signal?: AbortSignal;
  fetchImpl?: typeof undiciFetch;
  refreshFn?: (creds: OAuthCredentials) => Promise<OAuthCredentials>;
}

export async function sendUpstreamRequest(
  options: UpstreamRequestOptions,
): Promise<UpstreamResponse> {
  const config = loadConfig();
  const mode = options.mode ?? config.mode;
  const endpoint = resolveBackendEndpoint(mode, options.baseUrlOverride);
  const fetchImpl = options.fetchImpl ?? undiciFetch;
  const refreshFn = options.refreshFn ?? refreshAccessToken;

  let account: StoredAccount = await getActiveAccount(refreshFn);
  const attempted = new Set<string>();

  while (true) {
    attempted.add(account.accountId);
    const url = `${endpoint}${options.path.startsWith("/") ? options.path : `/${options.path}`}`;
    const res = await fetchImpl(url, {
      method: options.method ?? "POST",
      headers: {
        "Content-Type": "application/json",
        "User-Agent": "antigravity/1.0.0",
        Authorization: `Bearer ${account.access}`,
        ...(options.headers ?? {}),
      },
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
      signal: options.signal,
    });

    const headers: Record<string, string> = {};
    res.headers.forEach((value, key) => {
      headers[key.toLowerCase()] = value;
    });

    if (res.status === 429) {
      const bodyText = await res.text();
      const next = await failoverToNextAccount(account.accountId, undefined, refreshFn);
      if (next && !attempted.has(next.accountId)) {
        account = next;
        continue;
      }
      return {
        ok: false,
        status: 429,
        endpoint,
        accountId: account.accountId,
        headers,
        bodyText: redactSecrets(bodyText),
      };
    }

    if (res.ok && options.stream && res.body) {
      return {
        ok: true,
        status: res.status,
        endpoint,
        accountId: account.accountId,
        headers,
        bodyText: "",
        bodyStream: res.body as AsyncIterable<Uint8Array>,
      };
    }

    const bodyText = await res.text();

    // AD-1: Enterprise 403/404 and all other non-429 responses surface directly without backend fallback.
    return {
      ok: res.ok,
      status: res.status,
      endpoint,
      accountId: account.accountId,
      headers,
      bodyText: res.ok ? bodyText : redactSecrets(bodyText),
    };
  }
}
