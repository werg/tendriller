/**
 * Small typed JSON wire-boundary helpers for CLI tools (kept inside tools/cli/lib
 * so built tools never depend on private contract/ source paths).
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
