/**
 * The account sign-in providers. Everything that offers, starts or completes a sign-in reads this
 * list, so a provider is one entry: where its endpoints are, what it is asked for, and how its
 * token response becomes a profile. All use the authorization code flow with PKCE and state, and
 * return to `<service>/auth/callback/<id>`.
 */
import type { Env } from "../env";
import { publicBase } from "../urls";
import { validName } from "./names";

export interface ProviderProfile {
  subject: string;
  login: string;
  name: string | null;
  /** The primary verified address; null when the provider gives none. */
  email: string | null;
  emails: string[];
  hostedDomain?: string | null;
}

export interface ProviderToken { access_token?: string; scope?: string; sub?: unknown; handle?: unknown }

export interface LoginProvider {
  readonly label: string;
  /** The client to sign in as, or null when this host has not configured the provider. */
  client(env: Env): { id: string; secret: string | null } | null;
  endpoints(env: Env): Promise<{ authorize: string; token: string }>;
  scope(request: URL): string;
  /** The person the token endpoint's answer is about; null when it cannot be verified. */
  profile(token: ProviderToken, env: Env): Promise<ProviderProfile | null>;
}

const profileName = (name: unknown): string | null => typeof name === "string" && validName(name.trim()) ? name.trim() : null;
const credentials = (id?: string, secret?: string) => id && secret ? { id, secret } : null;
const apiHeaders = (token: string) => ({ Authorization: `Bearer ${token}`, Accept: "application/json", "User-Agent": "Tendriller" });

const github: LoginProvider = {
  label: "GitHub",
  client: env => credentials(env.GITHUB_CLIENT_ID, env.GITHUB_CLIENT_SECRET),
  endpoints: async () => ({ authorize: "https://github.com/login/oauth/authorize", token: "https://github.com/login/oauth/access_token" }),
  scope: request => request.searchParams.get("org_sync") === "1" ? "read:user user:email read:org" : "read:user user:email",
  async profile(token) {
    if (!token.access_token) return null;
    const headers = apiHeaders(token.access_token);
    const [userRes, emailRes] = await Promise.all([
      fetch("https://api.github.com/user", { headers }),
      fetch("https://api.github.com/user/emails", { headers }),
    ]);
    if (!userRes.ok || !emailRes.ok) return null;
    const user = await userRes.json() as { id?: number; login?: string; name?: string | null };
    const emails = await emailRes.json() as { email: string; verified: boolean; primary: boolean }[];
    if (!Number.isSafeInteger(user.id) || !user.login || !Array.isArray(emails)) return null;
    const verified = emails.filter((e) => e.verified && typeof e.email === "string").map((e) => e.email);
    const email = emails.find((e) => e.verified && e.primary)?.email ?? verified[0] ?? null;
    return { subject: String(user.id), login: user.login, name: profileName(user.name), email, emails: verified };
  },
};

const google: LoginProvider = {
  label: "Google",
  client: env => credentials(env.GOOGLE_CLIENT_ID, env.GOOGLE_CLIENT_SECRET),
  endpoints: async () => ({ authorize: "https://accounts.google.com/o/oauth2/v2/auth", token: "https://oauth2.googleapis.com/token" }),
  scope: () => "openid email profile",
  async profile(token) {
    if (!token.access_token) return null;
    const res = await fetch("https://openidconnect.googleapis.com/v1/userinfo", { headers: apiHeaders(token.access_token) });
    if (!res.ok) return null;
    const user = await res.json() as { sub?: string; email?: string; email_verified?: boolean; name?: string; hd?: string };
    if (!user.sub) return null;
    const email = user.email_verified ? user.email ?? null : null;
    const hostedDomain = user.email_verified && typeof user.hd === "string" ? user.hd : null;
    return { subject: user.sub, login: user.name ?? user.email ?? user.sub, name: profileName(user.name), email, emails: email ? [email] : [], hostedDomain };
  },
};

/** The configured Namlu issuer's origin: https, or loopback for development. */
function namluIssuer(env: Env): string | null {
  try {
    const url = new URL(env.NAMLU_ISSUER_URL ?? "");
    const loopback = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname.endsWith(".localhost");
    return url.protocol === "https:" || loopback ? url.origin : null;
  } catch { return null; }
}

const namluEndpoints = new Map<string, { at: number; value: { authorize: string; token: string } }>();

/**
 * Sign in with Namlu (its pages protocol): a public client, identified by this service's origin,
 * that learns a stable id and perhaps a handle. There is no access token and no email address.
 */
const namlu: LoginProvider = {
  label: "Namlu",
  client: env => namluIssuer(env) ? { id: env.NAMLU_CLIENT_ID || new URL(publicBase(env)).origin, secret: null } : null,
  async endpoints(env) {
    const issuer = namluIssuer(env)!;
    const known = namluEndpoints.get(issuer);
    if (known && Date.now() - known.at < 300_000) return known.value;
    const res = await fetch(`${issuer}/.well-known/namlu.json`, { headers: { Accept: "application/json" } });
    const found = res.ok ? await res.json() as { authorize?: unknown; token?: unknown } : null;
    if (typeof found?.authorize !== "string" || typeof found.token !== "string") throw new Error("Namlu discovery failed");
    const value = { authorize: found.authorize, token: found.token };
    namluEndpoints.set(issuer, { at: Date.now(), value });
    return value;
  },
  scope: () => "namlu:signin",
  async profile(token) {
    if (token.scope !== "namlu:signin" || typeof token.sub !== "string" || !token.sub || token.sub.length > 255) return null;
    const handle = profileName(token.handle);
    return { subject: token.sub, login: handle ?? "Namlu account", name: handle, email: null, emails: [] };
  },
};

/** In the order their buttons are offered. */
export const LOGIN_PROVIDERS = { github, google, namlu } as const;
export type OAuthProvider = keyof typeof LOGIN_PROVIDERS;
export const OAUTH_PROVIDER_IDS = Object.keys(LOGIN_PROVIDERS) as OAuthProvider[];
export const isOAuthProvider = (value: unknown): value is OAuthProvider => typeof value === "string" && Object.hasOwn(LOGIN_PROVIDERS, value);
