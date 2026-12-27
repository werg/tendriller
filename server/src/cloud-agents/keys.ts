/**
 * Encrypted BYOK LLM provider key custody (`account_llm_keys`) and
 * post-quantum Chronolog identity key generation/sealing for Cloud Agents.
 *
 * All secrets are encrypted at rest via HKDF-SHA256 + AES-256-GCM
 * (`sealHostConfigSecret` / `unsealHostConfigSecret`) with bound AAD context,
 * and unsealed strictly in RAM during a turn.
 */
import { createLogIdentity } from "@chronolog/peer-session/log-service";
import type { Credential, CredentialInfo, CredentialStore } from "@earendil-works/pi-ai";
import type { Env } from "../env";
import { HttpError } from "../http";
import { bytesToHex, hexToBytes } from "../mcp-crypto";
import { sealHostConfigSecret, unsealHostConfigSecret } from "../oauth-outbound/crypto";
import {
  isSupportedProvider,
  maskKeyHint,
  validateBaseUrl,
  type AccountLlmKeySummary,
  type CloudAgentProviderId,
} from "./types";

const llmKeyContext = (accountId: string, provider: string) => `llm-key:${accountId}:${provider}`;
const agentIdentityContext = (accountId: string, agentId: string) => `cloud-agent-identity:${accountId}:${agentId}`;

export interface StoredLlmKeyRow {
  account_id: string;
  provider: string;
  label: string;
  key_hint: string;
  base_url: string | null;
  sealed_key: string;
  created_at: number;
  updated_at: number;
}

export interface UnsealedCloudAgentKeys {
  readonly signingSeedHex: string;
  readonly wrapSeedHex: string;
  readonly signingPublicKey: string;
  readonly wrapPublicKey: string;
}

/** Generate a fresh ML-DSA-65 + ML-KEM-768 Chronolog identity and seal its private seeds for D1 storage. */
export async function generateSealedCloudAgentIdentity(
  env: Env,
  accountId: string,
  agentId: string,
): Promise<{ publicKey: string; wrapKey: string; sealedKeys: string }> {
  const signingSeed = crypto.getRandomValues(new Uint8Array(32));
  const wrapSeed = crypto.getRandomValues(new Uint8Array(64));
  const identity = createLogIdentity({ signingSeed, wrapSeed });
  const wrapPublicKeyHex = bytesToHex(identity.wrapPublicKey);
  const payload = JSON.stringify({
    v: 1,
    signingSeedHex: bytesToHex(signingSeed),
    wrapSeedHex: bytesToHex(wrapSeed),
    signingPublicKey: identity.publicKeyHex,
    wrapPublicKey: wrapPublicKeyHex,
  });
  signingSeed.fill(0);
  wrapSeed.fill(0);
  identity.signingSeed.fill(0);
  identity.wrapSecretKey.fill(0);
  const sealedKeys = await sealHostConfigSecret(env, payload, agentIdentityContext(accountId, agentId));
  return {
    publicKey: identity.publicKeyHex,
    wrapKey: wrapPublicKeyHex,
    sealedKeys,
  };
}

/** Unseal a Cloud Agent's private ML-DSA-65 + ML-KEM-768 seeds strictly in RAM. */
export async function unsealCloudAgentIdentity(
  env: Env,
  accountId: string,
  agentId: string,
  sealedKeys: string,
): Promise<{ signingSeed: Uint8Array; wrapSeed: Uint8Array; signingPublicKey: string; wrapPublicKey: string }> {
  const plain = await unsealHostConfigSecret(env, sealedKeys, agentIdentityContext(accountId, agentId));
  const parsed = JSON.parse(plain) as Partial<UnsealedCloudAgentKeys>;
  if (
    typeof parsed.signingSeedHex !== "string" ||
    typeof parsed.wrapSeedHex !== "string" ||
    typeof parsed.signingPublicKey !== "string" ||
    typeof parsed.wrapPublicKey !== "string"
  ) {
    throw new HttpError(500, "cloud_agent_keys_corrupt", "Cloud agent identity keys are malformed.");
  }
  return {
    signingSeed: hexToBytes(parsed.signingSeedHex),
    wrapSeed: hexToBytes(parsed.wrapSeedHex),
    signingPublicKey: parsed.signingPublicKey,
    wrapPublicKey: parsed.wrapPublicKey,
  };
}

/** List configured BYOK provider keys for an account (never returns plaintext keys). */
export async function listAccountLlmKeys(env: Env, accountId: string): Promise<AccountLlmKeySummary[]> {
  if (!env.ACCOUNTS) return [];
  const rows = await env.ACCOUNTS.prepare(
    `SELECT provider, label, key_hint, base_url, created_at, updated_at
     FROM account_llm_keys WHERE account_id = ? ORDER BY provider ASC`,
  ).bind(accountId).all<Omit<StoredLlmKeyRow, "account_id" | "sealed_key">>();
  return rows.results
    .filter((r): r is Omit<StoredLlmKeyRow, "account_id" | "sealed_key"> & { provider: CloudAgentProviderId } => isSupportedProvider(r.provider))
    .map(r => ({
      provider: r.provider,
      label: r.label,
      key_hint: r.key_hint,
      base_url: r.base_url,
      created_at: r.created_at,
      updated_at: r.updated_at,
    }));
}

/** Save or update an encrypted BYOK provider API key for an account. */
export async function saveAccountLlmKey(
  env: Env,
  accountId: string,
  input: { provider: unknown; apiKey: unknown; label?: unknown; baseUrl?: unknown },
): Promise<AccountLlmKeySummary> {
  if (!isSupportedProvider(input.provider) || input.provider === "workers-ai") {
    throw new HttpError(400, "invalid_provider", "Select a BYOK provider (anthropic, openai, google, openrouter, cloudflare-ai-gateway, or openai-compatible).");
  }
  if (typeof input.apiKey !== "string" || input.apiKey.trim().length < 6 || input.apiKey.trim().length > 512) {
    throw new HttpError(400, "invalid_api_key", "Provide a valid API key.");
  }
  const apiKey = input.apiKey.trim();
  const baseUrl = validateBaseUrl(input.baseUrl);
  if (input.provider === "openai-compatible" && !baseUrl) {
    throw new HttpError(400, "base_url_required", "Custom OpenAI-compatible providers require an https:// base URL.");
  }
  const label = typeof input.label === "string" ? input.label.trim().slice(0, 64) : "";
  const hint = maskKeyHint(apiKey);
  const sealed = await sealHostConfigSecret(env, apiKey, llmKeyContext(accountId, input.provider));
  const now = Date.now();
  await env.ACCOUNTS.prepare(
    `INSERT INTO account_llm_keys (account_id, provider, label, key_hint, base_url, sealed_key, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(account_id, provider) DO UPDATE SET
       label = excluded.label,
       key_hint = excluded.key_hint,
       base_url = excluded.base_url,
       sealed_key = excluded.sealed_key,
       updated_at = excluded.updated_at`,
  ).bind(accountId, input.provider, label, hint, baseUrl, sealed, now, now).run();
  return {
    provider: input.provider,
    label,
    key_hint: hint,
    base_url: baseUrl,
    created_at: now,
    updated_at: now,
  };
}

/** Remove an account's stored BYOK key for a provider. */
export async function deleteAccountLlmKey(env: Env, accountId: string, provider: string): Promise<boolean> {
  if (!isSupportedProvider(provider)) return false;
  const res = await env.ACCOUNTS.prepare("DELETE FROM account_llm_keys WHERE account_id = ? AND provider = ?")
    .bind(accountId, provider).run();
  return Boolean(res.meta?.changes);
}

/** Read and unseal a specific provider's BYOK key + optional baseUrl for an account. */
export async function readUnsealedLlmKey(
  env: Env,
  accountId: string,
  provider: CloudAgentProviderId,
): Promise<{ apiKey: string; baseUrl: string | null } | null> {
  if (provider === "workers-ai" || !env.ACCOUNTS) return null;
  const row = await env.ACCOUNTS.prepare(
    "SELECT sealed_key, base_url FROM account_llm_keys WHERE account_id = ? AND provider = ?",
  ).bind(accountId, provider).first<{ sealed_key: string; base_url: string | null }>();
  if (!row) return null;
  const apiKey = await unsealHostConfigSecret(env, row.sealed_key, llmKeyContext(accountId, provider));
  return { apiKey, baseUrl: row.base_url };
}

/**
 * Ephemeral, read-only `pi-ai` `CredentialStore` scoped to one account's encrypted D1 BYOK keys.
 * Unseals keys on demand in RAM and never mutates stored secrets.
 */
export function createAccountCredentialStore(env: Env, accountId: string): CredentialStore {
  return {
    async read(providerId: string): Promise<Credential | undefined> {
      if (!isSupportedProvider(providerId) || providerId === "workers-ai") return undefined;
      const found = await readUnsealedLlmKey(env, accountId, providerId);
      if (!found) return undefined;
      const credEnv: Record<string, string> = {};
      if (found.baseUrl) {
        credEnv.BASE_URL = found.baseUrl;
        if (providerId === "cloudflare-ai-gateway") {
          const match = found.baseUrl.match(/\/v1\/([^/]+)\/([^/]+)/);
          if (match && match[1] && match[2]) {
            credEnv.CLOUDFLARE_ACCOUNT_ID = match[1];
            credEnv.CLOUDFLARE_GATEWAY_ID = match[2];
          }
        }
      }
      return {
        type: "api_key",
        key: found.apiKey,
        ...(Object.keys(credEnv).length ? { env: credEnv } : {}),
      };
    },
    async list(): Promise<readonly CredentialInfo[]> {
      const keys = await listAccountLlmKeys(env, accountId);
      return keys.map(k => ({ providerId: k.provider, type: "api_key" as const }));
    },
    async modify(): Promise<Credential | undefined> {
      throw new HttpError(403, "read_only_credentials", "Manage provider API keys in /dashboard/cloud-agents.");
    },
    async delete(): Promise<void> {
      throw new HttpError(403, "read_only_credentials", "Manage provider API keys in /dashboard/cloud-agents.");
    },
  };
}
