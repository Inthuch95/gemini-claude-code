import { createHash } from "node:crypto";
import { join } from "node:path";
import type {
  AccountsFile,
  AccountSummary,
  OAuthCredentials,
  StoredAccount,
} from "../types/upstream.ts";
import { getConfigDir, readJsonObject, writePrivateJson } from "./config.ts";
import { refreshAccessToken } from "./oauth.ts";

const ACCOUNTS_FILENAME = "accounts.json";
export const REFRESH_SKEW_MS = 5 * 60 * 1000;
export const DEFAULT_RATE_LIMIT_COOLDOWN_MS = 60 * 1000;

export function getAccountsPath(): string {
  return join(getConfigDir(), ACCOUNTS_FILENAME);
}

function emptyStore(): AccountsFile {
  return { version: 1, accounts: {} };
}

function isStoredAccount(value: unknown): value is StoredAccount {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<StoredAccount>;
  return typeof candidate.refresh === "string" && candidate.refresh.length > 0;
}

function normalizeStore(raw: Record<string, unknown> | undefined): AccountsFile {
  if (!raw || raw.version !== 1 || !raw.accounts || typeof raw.accounts !== "object") {
    return emptyStore();
  }
  const accounts: Record<string, StoredAccount> = {};
  for (const [key, entry] of Object.entries(raw.accounts as Record<string, unknown>)) {
    if (!isStoredAccount(entry)) continue;
    const accountId =
      typeof entry.accountId === "string" && entry.accountId.trim() ? entry.accountId : key;
    accounts[accountId] = { ...entry, accountId };
  }
  const activeAccountId =
    typeof raw.activeAccountId === "string" && accounts[raw.activeAccountId]
      ? raw.activeAccountId
      : Object.keys(accounts)[0];
  return { version: 1, activeAccountId, accounts };
}

export function loadAccountStore(): AccountsFile {
  return normalizeStore(readJsonObject(getAccountsPath()));
}

export function saveAccountStore(store: AccountsFile): void {
  writePrivateJson(getAccountsPath(), store);
}

export function accountIdFor(credentials: OAuthCredentials): string {
  const email = credentials.email?.trim().toLowerCase();
  if (email) return email;
  return `account-${createHash("sha256").update(credentials.refresh).digest("hex").slice(0, 16)}`;
}

export function upsertAccount(credentials: OAuthCredentials, makeActive = true): StoredAccount {
  const store = loadAccountStore();
  const id = accountIdFor(credentials);
  const existing = store.accounts[id];
  const now = Date.now();
  const stored: StoredAccount = {
    ...existing,
    ...credentials,
    accountId: id,
    addedAt: existing?.addedAt ?? now,
    lastUsedAt: now,
  };
  store.accounts[id] = stored;
  if (makeActive || !store.activeAccountId) {
    store.activeAccountId = id;
  }
  saveAccountStore(store);
  return stored;
}

export function listAccounts(): AccountSummary[] {
  const store = loadAccountStore();
  return Object.values(store.accounts)
    .map((account) => ({
      accountId: account.accountId,
      email: account.email,
      active: account.accountId === store.activeAccountId,
      lastUsedAt: account.lastUsedAt,
      rateLimitedUntil: account.rateLimitedUntil,
    }))
    .sort((a, b) => Number(b.active) - Number(a.active) || b.lastUsedAt - a.lastUsedAt);
}

export function switchAccount(target: string): StoredAccount {
  const store = loadAccountStore();
  const entries = Object.values(store.accounts);
  const index = Number(target);
  let found: StoredAccount | undefined;
  if (Number.isInteger(index) && index >= 1 && index <= entries.length) {
    found = entries[index - 1];
  } else {
    const normalized = target.trim().toLowerCase();
    found = entries.find(
      (a) => a.accountId.toLowerCase() === normalized || a.email?.toLowerCase() === normalized,
    );
  }
  if (!found) {
    throw new Error(`Account "${target}" not found`);
  }
  store.activeAccountId = found.accountId;
  found.lastUsedAt = Date.now();
  saveAccountStore(store);
  return found;
}

export function removeAccount(target: string): boolean {
  const store = loadAccountStore();
  const normalized = target.trim().toLowerCase();
  const match = Object.values(store.accounts).find(
    (a) => a.accountId.toLowerCase() === normalized || a.email?.toLowerCase() === normalized,
  );
  if (!match) return false;
  delete store.accounts[match.accountId];
  if (store.activeAccountId === match.accountId) {
    store.activeAccountId = Object.keys(store.accounts)[0];
  }
  saveAccountStore(store);
  return true;
}

export async function getActiveAccount(
  refreshFn: (creds: OAuthCredentials) => Promise<OAuthCredentials> = refreshAccessToken,
): Promise<StoredAccount> {
  const store = loadAccountStore();
  const id = store.activeAccountId;
  if (!id || !store.accounts[id]) {
    throw new Error("No Google account linked. Run `gemini-cc login` first.");
  }
  return ensureFreshAccount(store, id, refreshFn);
}

async function ensureFreshAccount(
  store: AccountsFile,
  accountId: string,
  refreshFn: (creds: OAuthCredentials) => Promise<OAuthCredentials>,
): Promise<StoredAccount> {
  const account = store.accounts[accountId];
  if (!account) {
    throw new Error(`Account "${accountId}" not found`);
  }
  if (account.expires - Date.now() <= REFRESH_SKEW_MS) {
    const refreshed = await refreshFn(account);
    const updated: StoredAccount = {
      ...account,
      ...refreshed,
      accountId,
      lastUsedAt: Date.now(),
    };
    store.accounts[accountId] = updated;
    saveAccountStore(store);
    return updated;
  }
  return account;
}

export async function failoverToNextAccount(
  failedAccountId: string,
  cooldownMs = DEFAULT_RATE_LIMIT_COOLDOWN_MS,
  refreshFn: (creds: OAuthCredentials) => Promise<OAuthCredentials> = refreshAccessToken,
): Promise<StoredAccount | undefined> {
  const store = loadAccountStore();
  const now = Date.now();
  if (store.accounts[failedAccountId]) {
    store.accounts[failedAccountId].rateLimitedUntil = now + cooldownMs;
  }

  const candidates = Object.values(store.accounts).filter(
    (account) =>
      account.accountId !== failedAccountId &&
      (!account.rateLimitedUntil || account.rateLimitedUntil <= now),
  );
  if (candidates.length === 0) {
    saveAccountStore(store);
    return undefined;
  }

  candidates.sort((a, b) => a.lastUsedAt - b.lastUsedAt);
  const next = candidates[0];
  store.activeAccountId = next.accountId;
  next.lastUsedAt = now;
  saveAccountStore(store);
  return ensureFreshAccount(store, next.accountId, refreshFn);
}
