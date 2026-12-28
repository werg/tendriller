/**
 * The account sign-in providers. Everything that offers, starts or completes a sign-in reads this
 * list, so a provider is one entry: where its endpoints are, what it is asked for, and how its
 * token response becomes a profile. All use the authorization code flow with PKCE and state, and
 * return to `<service>/auth/callback/<id>`.
 */
import type { Env } from "../env";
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

export interface ProviderToken { access_token?: string; scope?: string }

export interface LoginProvider {
  readonly label: string;
  /** The client to sign in as, or null when this host has not configured the provider. */
  client(env: Env): { id: string; secret: string } | null;
  readonly endpoints: { readonly authorize: string; readonly token: string };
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
  endpoints: { authorize: "https://github.com/login/oauth/authorize", token: "https://github.com/login/oauth/access_token" },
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
  endpoints: { authorize: "https://accounts.google.com/o/oauth2/v2/auth", token: "https://oauth2.googleapis.com/token" },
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

/** In the order their buttons are offered. */
export const LOGIN_PROVIDERS = { github, google } as const;
export type OAuthProvider = keyof typeof LOGIN_PROVIDERS;
export const OAUTH_PROVIDER_IDS = Object.keys(LOGIN_PROVIDERS) as OAuthProvider[];
export const isOAuthProvider = (value: unknown): value is OAuthProvider => typeof value === "string" && Object.hasOwn(LOGIN_PROVIDERS, value);
