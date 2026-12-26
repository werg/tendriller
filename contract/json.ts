/**
 * Small typed JSON wire-boundary helpers.
 *
 * `JSON.parse` and `Response.json()` return `any` in lib.dom/lib.es5; these
 * helpers narrow the boundary to `unknown` (or validate through a caller-supplied
 * type guard) without unsafe casts.
 */

export function isJsonRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function parseJson(text: string): unknown {
  return JSON.parse(text) as unknown;
}

export function parseJsonObject(text: string, label = 'JSON payload'): Record<string, unknown> {
  const value = parseJson(text);
  if (!isJsonRecord(value)) {
    throw new Error(`Expected ${label} to be a JSON object.`);
  }
  return value;
}

export function parseJsonAs<T>(
  text: string,
  guard: (value: unknown) => value is T,
  label = 'JSON payload',
): T {
  const value = parseJson(text);
  if (!guard(value)) {
    throw new Error(`Invalid ${label}.`);
  }
  return value;
}

export async function readJsonResponse(response: { json(): Promise<unknown> }): Promise<unknown> {
  return response.json();
}
