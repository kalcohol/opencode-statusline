import { createHash } from "node:crypto";
import type { CredentialEntry } from "@opencode/client";

export type CredentialSet = readonly CredentialEntry[];

export type CredentialSource =
  | { type: "env"; label: string }
  | { type: "credential"; label: string };

export type ApiCredential = {
  token: string;
  source: CredentialSource;
  orgID?: string;
};

export type OAuthCredential = {
  access: string;
  refresh?: string;
  expires?: number;
  accountId?: string;
  source: CredentialSource;
};

function trimmed(value: string | undefined): string | undefined {
  const text = value?.trim();
  return text ? text : undefined;
}

function credentialSource(entry: CredentialEntry): CredentialSource {
  return { type: "credential", label: entry.label || entry.integrationID };
}

function credentialOrgID(entry: CredentialEntry): string | undefined {
  const metadata = entry.value.metadata;
  if (!metadata) return undefined;
  for (const key of ["orgID", "orgId", "organizationID", "organizationId"]) {
    const value = metadata[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

function tokenFromEntry(entry: CredentialEntry): string | undefined {
  return entry.value.type === "key" ? trimmed(entry.value.key) : undefined;
}

function accessFromEntry(entry: CredentialEntry): string | undefined {
  return entry.value.type === "oauth" ? trimmed(entry.value.access) : undefined;
}

function hasUsableValue(entry: CredentialEntry, valueType?: "key" | "oauth"): boolean {
  if (valueType === "key") return tokenFromEntry(entry) !== undefined;
  if (valueType === "oauth") return accessFromEntry(entry) !== undefined;
  return tokenFromEntry(entry) !== undefined || accessFromEntry(entry) !== undefined;
}

function findEntry(
  credentials: CredentialSet | undefined,
  integrationIDs: readonly string[],
  valueType?: "key" | "oauth"
): CredentialEntry | undefined {
  if (!credentials?.length) return undefined;
  for (const integrationID of integrationIDs) {
    if (!integrationID) continue;
    const matches = credentials.filter(
      (entry) =>
        entry.active &&
        entry.integrationID === integrationID &&
        (valueType === undefined || entry.value.type === valueType) &&
        hasUsableValue(entry, valueType)
    );
    if (matches.length) return matches.at(-1);
  }
  return undefined;
}

export function resolveApiCredential(input: {
  env: readonly string[];
  credentials?: CredentialSet;
  integrationIDs: readonly string[];
}): ApiCredential | undefined {
  const entry = findEntry(input.credentials, input.integrationIDs, "key");
  const token = entry ? tokenFromEntry(entry) : undefined;
  if (entry && token) {
    return { token, source: credentialSource(entry), orgID: credentialOrgID(entry) };
  }

  for (const env of input.env) {
    const value = process.env[env]?.trim();
    if (value) return { token: value, source: { type: "env", label: env } };
  }

  return undefined;
}

export function resolveOAuthCredential(input: {
  credentials?: CredentialSet;
  integrationIDs: readonly string[];
}): OAuthCredential | undefined {
  const entry = findEntry(input.credentials, input.integrationIDs, "oauth");
  if (!entry || entry.value.type !== "oauth") return undefined;
  const access = accessFromEntry(entry);
  if (!access) return undefined;
  const metadata = entry.value.metadata;
  const accountId =
    (typeof metadata?.accountID === "string" ? trimmed(metadata.accountID) : undefined) ??
    (typeof metadata?.accountId === "string" ? trimmed(metadata.accountId) : undefined);
  return {
    access,
    refresh: trimmed(entry.value.refresh),
    expires: typeof entry.value.expires === "number" ? entry.value.expires : undefined,
    accountId,
    source: credentialSource(entry)
  };
}

export function describeCredentialSource(source: CredentialSource | undefined): string | undefined {
  if (!source) return undefined;
  if (source.type === "env") return `env:${source.label}`;
  return `credential:${source.label}`;
}

function fingerprintEntry(entry: CredentialEntry): readonly unknown[] {
  const value = entry.value.type === "key"
    ? { type: entry.value.type, key: entry.value.key, metadata: entry.value.metadata ?? null }
    : entry.value.type === "oauth"
      ? {
          type: entry.value.type,
          methodID: entry.value.methodID,
          refresh: entry.value.refresh,
          access: entry.value.access,
          expires: entry.value.expires,
          metadata: entry.value.metadata ?? null
        }
      : {
          type: entry.value.type,
          methodID: entry.value.methodID,
          metadata: entry.value.metadata ?? null
        };
  return [entry.id, entry.integrationID, entry.label, entry.active ? "1" : "0", value];
}

export function credentialFingerprint(credentials: CredentialSet | undefined): string {
  if (!credentials?.length) return "none";
  return createHash("sha256")
    .update(JSON.stringify(credentials.map(fingerprintEntry)))
    .digest("hex");
}
