// The page's application definition: its commands and queries, routed to topics. The owner's
// device or an agent that manages the page states it; hosted MCP binds its session to it.
import { defineApplication } from '@chronolog/peer-session';
import { HttpError, json, readJson } from './http';
import { requireWritesOpen } from './service-state';
import type { Tendril } from './tendril';

/** Where the page keeps the application definition its owner's device or agent stated. */
export const DEFINITION_KEY = 'log_application_definition';
const DEFINITION_BYTES = 256 * 1024;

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
  return json({ stated: true });
}

