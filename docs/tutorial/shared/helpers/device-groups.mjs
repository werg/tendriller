/** A group is scoped to one Home and anchored to a Home browser signing key.
 * Only quorum-approved native grants establish membership; names never do. */
export function deviceGroupKey(grant) { return grant.device ?? grant.publicKey; }
export function collectDeviceGroups(grants, members = []) {
  const groups = new Map();
  for (const [generation, row] of Object.entries(grants ?? {}).sort()) {
    const grant = row.grant, key = deviceGroupKey(grant);
    let group = groups.get(key);
    if (!group) {
      group = {key, label: members.find(member => member.publicKey === key)?.label || `Browser ${key.slice(-4).toUpperCase()}`, grants: []};
      groups.set(key, group);
    }
    group.grants.push({generation, grant});
  }
  return [...groups.values()];
}
