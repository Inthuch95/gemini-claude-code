export type BackendMode = "enterprise" | "subscription";

export type ThinkingEffort = "off" | "low" | "medium" | "high" | "xhigh";

export interface OAuthCredentials {
  access: string;
  refresh: string;
  expires: number;
  email?: string;
  projectId?: string;
}

export interface StoredAccount extends OAuthCredentials {
  accountId: string;
  addedAt: number;
  lastUsedAt: number;
  rateLimitedUntil?: number;
}

export interface AccountsFile {
  version: 1;
  activeAccountId?: string;
  accounts: Record<string, StoredAccount>;
}

export interface AccountSummary {
  accountId: string;
  email?: string;
  active: boolean;
  lastUsedAt: number;
  rateLimitedUntil?: number;
}

export interface ModelTierMap {
  opus: string;
  sonnet: string;
  haiku: string;
}

export interface AppConfig {
  version: 1;
  mode: BackendMode;
  projectId?: string;
  defaultThinkingEffort: ThinkingEffort;
  modelTiers: ModelTierMap;
  serveAuthToken?: string;
}

export interface UpstreamResponse {
  ok: boolean;
  status: number;
  endpoint: string;
  accountId: string;
  headers: Record<string, string>;
  bodyText: string;
  bodyStream?: AsyncIterable<Uint8Array>;
}
