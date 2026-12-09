// The page's application definition: its commands and queries, routed to topics. The owner's
// device or an agent that manages the page states it; hosted MCP binds its session to it.
import { defineApplication } from '@chronolog/peer-session';
import { HttpError, json, readJson } from './http';
import { requireWritesOpen } from './service-state';
import type { Tendril } from './tendril';

/** Where the page keeps the application definition its owner's device or agent stated. */
export const DEFINITION_KEY = 'log_application_definition';
const DEFINITION_BYTES = 256 * 1024;

/** The SHA-256 (hex) of the definition as last stated, its JSON as sent: a device that holds the same one does not state it again. */
const DEFINITION_DIGEST_KEY = 'log_application_definition_digest';

/** The digest of the definition last stated (`log/page` names it), or null. */
export function statedDefinitionDigest(tendril: Tendril): string | null {
  return tendril.db.get<string | null>(DEFINITION_DIGEST_KEY, null);
}

/** The stated application definition (`null` before any). */
export function pageDefinition(tendril: Tendril): Record<string, unknown> | null {
  return tendril.db.get<Record<string, unknown> | null>(DEFINITION_KEY, null);
}

export async function handleDefinition(tendril: Tendril, req: Request): Promise<Response> {
  if (req.method === 'GET') return json({ definition: pageDefinition(tendril) });
  if (req.method !== 'PUT') throw new HttpError(405, 'method_not_allowed');
  await requireWritesOpen(tendril.env);
  const body = await readJson<{ definition?: unknown }>(req, DEFINITION_BYTES + 1024);
  let definition: Record<string, unknown>;
  try { definition = JSON.parse(JSON.stringify(defineApplication(body.definition as never))) as Record<string, unknown>; }
  catch (error) { throw new HttpError(400, 'definition_invalid', error instanceof Error ? error.message : String(error)); }
  if (JSON.stringify(definition) !== JSON.stringify(pageDefinition(tendril))) tendril.db.set(DEFINITION_KEY, definition);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(body.definition))));
  tendril.db.set(DEFINITION_DIGEST_KEY, Array.from(digest, b => b.toString(16).padStart(2, '0')).join(''));
  return json({ stated: true });
}

