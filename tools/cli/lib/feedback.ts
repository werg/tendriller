// SPDX-License-Identifier: MIT
/**
 * Local agent & CLI feedback stash (`~/.tendriller/feedback/reports.jsonl`) with optional
 * remote forwarding to a Tendriller host's `POST /api/feedback` for the admin dashboard tendril.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { normalizeFeedbackReport } from '@tendriller/core/feedback';

export function feedbackStorePath(dir: string | undefined = process.env.TENDRILLER_FEEDBACK_DIR): string {
  const base = dir && String(dir).trim()
    ? resolve(String(dir).trim())
    : join(homedir(), '.tendriller', 'feedback');
  return join(base, 'reports.jsonl');
}

export interface StashLocalFeedbackOptions {
  surface?: string;
  author?: string | null;
  context?: Record<string, unknown>;
  dir?: string;
  remoteUrl?: string | null;
  bearerToken?: string | null;
  fetchFn?: typeof fetch;
}

export async function stashLocalFeedback(
  raw: unknown,
  {
    surface = 'cli',
    author = null,
    context = {},
    dir = process.env.TENDRILLER_FEEDBACK_DIR,
    remoteUrl = null,
    bearerToken = null,
    fetchFn = globalThis.fetch,
  }: StashLocalFeedbackOptions = {},
) {
  const report = normalizeFeedbackReport(raw, {
    surface,
    author,
    context: { node: process.version, platform: process.platform, arch: process.arch, ...context },
  });
  const filePath = feedbackStorePath(dir);
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  appendFileSync(filePath, JSON.stringify(report) + '\n', { encoding: 'utf8', mode: 0o600 });

  let forwarded = false;
  let forwardError: string | null = null;
  if (typeof remoteUrl === 'string' && remoteUrl.trim() && typeof fetchFn === 'function') {
    try {
      const endpoint = remoteUrl.replace(/\/+$/u, '') + '/api/feedback';
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (typeof bearerToken === 'string' && bearerToken.trim()) {
        headers.Authorization = `Bearer ${bearerToken.trim()}`;
      }
      const res = await fetchFn(endpoint, { method: 'POST', headers, body: JSON.stringify(report) });
      forwarded = res.ok;
      if (!res.ok) forwardError = `HTTP ${res.status}`;
    } catch (err) {
      forwardError = err instanceof Error ? err.message : String(err);
    }
  }

  return {
    ok: true,
    stored: filePath,
    forwarded,
    ...(forwardError ? { forwardError } : {}),
    report,
  };
}

export interface ReadLocalFeedbackOptions {
  dir?: string;
  limit?: number;
  kind?: string | null;
  severity?: string | null;
}

export function readLocalFeedback({
  dir = process.env.TENDRILLER_FEEDBACK_DIR,
  limit = 50,
  kind = null,
  severity = null,
}: ReadLocalFeedbackOptions = {}) {
  const filePath = feedbackStorePath(dir);
  if (!existsSync(filePath)) return { path: filePath, reports: [] as Record<string, unknown>[] };
  const lines = readFileSync(filePath, 'utf8').split('\n').filter(Boolean);
  const parsed: Record<string, unknown>[] = [];
  for (const line of lines) {
    try {
      const item = JSON.parse(line) as Record<string, unknown>;
      if (kind && item.kind !== kind) continue;
      if (severity && item.severity !== severity) continue;
      parsed.push(item);
    } catch {}
  }
  const safeLimit = Math.max(1, Math.min(500, Number.isSafeInteger(limit) ? limit : 50));
  return { path: filePath, reports: parsed.slice(-safeLimit).reverse() };
}
