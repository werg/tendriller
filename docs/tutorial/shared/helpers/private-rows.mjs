// Row-level privacy with Chronolog private key groups (`session.groups`, registry topic bound to
// `chronolog/groups:privateGroups`). A private group's existence and membership are sealed in the
// encrypted partition; a cell sealed to it (`chronolog-group-box/v1`) opens only for its members.
// Every other page member still replicates the row, but reads the cell as null.

/** The encrypted registry topic the starter templates bind to `chronolog/groups:privateGroups`. */
export const PRIVATE_GROUPS_TOPIC = 'groups';
export const privateGroupsTopic = Object.freeze({ module: 'chronolog/groups', export: 'privateGroups' });

const registry = Object.freeze({ registry: PRIVATE_GROUPS_TOPIC });

/** Private groups this device holds a key for (attached sessions answer asynchronously). */
export async function listPrivateGroups(session) {
  if (typeof session?.groups?.list !== 'function') return [];
  const ids = await session.groups.list(registry);
  const held = await Promise.all(ids.map(async id => (await session.groups.hasKey(id, undefined, registry)) ? id : null));
  return held.filter(Boolean);
}

/**
 * Create a private group sealed to `members` (public keys; the author is always included).
 * @param {any} session
 * @param {{ members?: any[], admins?: any }} [options]
 */
export async function createPrivateGroup(session, { members = [], admins } = {}) {
  const created = await session.groups.create({ ...registry, members: [...members], ...(admins ? { admins: [...admins] } : {}) });
  await created.operation.materialized?.();
  return created.groupId;
}

/** Add a page member to a private group (O(1) lockboxes for the epochs this device holds). */
export async function addPrivateGroupMember(session, groupId, publicKey) {
  const operation = await session.groups.addMember(groupId, publicKey, registry);
  await operation.materialized?.();
}

/** Seal text to a private group; the result is a JSON string to store in an ordinary TEXT cell. */
export async function sealForGroup(session, groupId, text) {
  return JSON.stringify(await session.groups.seal(groupId, text, registry));
}

/** True when a stored cell holds a sealed group box rather than plaintext. */
export function isSealedCell(value) {
  if (typeof value !== 'string' || !value.startsWith('{')) return false;
  try { return JSON.parse(value)?.format === 'chronolog-group-box/v1'; } catch { return false; }
}

/** The sealed cell's group id, or null. */
export function sealedGroupOf(value) {
  if (!isSealedCell(value)) return null;
  try { const group = JSON.parse(value).group; return typeof group === 'string' ? group : null; } catch { return null; }
}

/**
 * Replace every sealed cell of `rows` (objects) with its plaintext, or null where this device is
 * not in the group. Plain cells are returned unchanged.
 */
export async function unsealRows(session, rows) {
  if (!Array.isArray(rows) || !rows.length || typeof session?.groups?.unsealRows !== 'function') return rows;
  if (!rows.some(row => row && Object.values(row).some(isSealedCell))) return rows;
  return session.groups.unsealRows(rows);
}
