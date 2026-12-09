// Agent-first page data. `npm run init -- <slug>` opens the page's log as this agent before any
// browser exists: the agent creates the log (its app topics bound to their pinned modules, the
// app's domain encrypted under a key group unless the page is public), holds the page's keys, and
// gives the owner's account the owner role once someone claims the page. A browser-first page
// (`browserFirst: true`) leaves the log to the owner's first browser.
import { setAccess, accessOf } from '@tendriller/core/log-admission';
import { openNativePage } from '../native-page.mjs';

// Genesis settings of the old page session that the page log does not take yet. A page that
// names one is refused rather than created without it (see docs/design/CUTOVER.md).
const UNPORTED = ['agentGrant', 'homeGovernance', 'runtime', 'interpretation',
  'executionEnvironment', 'consensus', 'admissionSchedule', 'seals', 'signalPolicy', 'minClientVersion', 'fuel'];
// Log roles for the owner grant (the devices view's words: admin, writer, reader)
const OWNER_GRANT_ROLES = { admin: 'owner', administrator: 'owner', owner: 'owner', writer: 'writer', reader: 'reader' };

export async function initializePageData(context, { imports, topics, browserFirst = false, privateLog, privateReducers, paranoid = false, ownerGrant, groups: givenGroups, ...settings } = {}) {
  // Declared key groups: `tendril.json` "groups" as the CLI reads them, or the declarations themselves
  const groups = givenGroups?.declarations ?? givenGroups ?? null;
  const declaredLabels = Object.keys(groups ?? {});
  const named = UNPORTED.filter(name => settings[name] !== undefined && settings[name] !== null);
  // `--access`: who reads and writes without an invite (private, read, write = signed-in accounts
  // write, write-anonymous), the same setting `tendril page access` changes later. A page log has
  // no other authority presets: its administrators are its owners and admins
  const { access = null, authority } = settings;
  if (authority !== undefined && authority !== null) {
    throw Object.assign(Error('--authority is gone: choose who reads and writes with --access private|read|write|write-anonymous.'), { code: 'page_setting_invalid' });
  }
  if (named.length) {
    throw Object.assign(Error(`The page log does not take ${named.join(', ')} yet; initialize without ${named.length === 1 ? 'it' : 'them'}.`), { code: 'page_setting_unported', settings: named });
  }
  const grantRole = ownerGrant === undefined || ownerGrant === null ? null : OWNER_GRANT_ROLES[ownerGrant];
  if (grantRole === undefined) throw Object.assign(Error('--owner-grant takes admin, writer or reader.'), { code: 'page_setting_invalid' });
  if (access !== null && !['private', 'read', 'write', 'write-anonymous'].includes(access)) {
    throw Object.assign(Error('--access takes private, read, write or write-anonymous.'), { code: 'page_setting_invalid' });
  }
  // A page anyone may read keeps its data unencrypted: its log is made public. Encryption is fixed
  // when the log is created; a private page is opened to everyone by publishing a public copy
  const publicAccess = access !== null && access !== 'private';
  if (publicAccess && privateLog === true) {
    throw Object.assign(Error(`--access ${access} opens the page to everyone, so its log cannot be private: drop privateLog, or publish a public copy of a private page instead.`), { code: 'page_setting_invalid' });
  }
  if (publicAccess) privateLog = false;
  if (browserFirst && (paranoid || grantRole || access !== null)) {
    // The owner's first browser creates a browser-first log: set these once it exists
    throw Object.assign(Error('A browser-first page takes paranoid mode, the owner grant and its access level after its first open: run `tendril page paranoid <slug> on`, `tendril page owner-grant <slug> <role>` or `tendril page access <slug> <level>` then.'), { code: 'page_setting_browser_first' });
  }
  void privateReducers; // A private log's bindings are under its key group already
  const marker = { applicationId: context.page.applicationId, publicKey: context.signer.publicKey, creator: browserFirst ? 'browser' : 'agent' };
  const existing = await context.readPrivate('initialized.json', true);
  if (existing && JSON.stringify({ ...existing, creator: marker.creator }) !== JSON.stringify(marker)) {
    throw Object.assign(Error('Retained initialized.json belongs to another page or signer; inspect it, nothing was replaced.'), { code: 'page_marker_mismatch' });
  }
  const page = await context.host.request('/log/page', { signal: context.signal });
  let created = false;
  let dataInitialized = typeof page?.logId === 'string';
  if (!browserFirst || dataInitialized) {
    const owner = await openNativePage(context, { imports, topics, ...(groups ? { groups } : {}), ...(privateLog === undefined ? {} : { privateLog }) });
    try {
      created = owner.created;
      // Key groups are domains of the log's genesis: a log made without a declared group cannot gain it
      const present = new Set(owner.app.genesis.domains.map(d => d.domain));
      const missing = declaredLabels.filter(label => !present.has(`g-${label}`));
      if (missing.length) {
        throw Object.assign(Error(`The page log was created without groups ${missing.join(', ')}; key groups are fixed when a page log is created.`), { code: 'page_groups_fixed', groups: missing });
      }
      // The agent created the log, so it holds the owner role these settings need
      if (paranoid && owner.app.admissionMode !== 'approval') await owner.app.setAdmissionMode('approval');
      if (grantRole && owner.app.ownerGrant !== grantRole) await owner.app.setOwnerGrant(grantRole);
      if (access !== null && accessOf(owner.app) !== access) await setAccess(owner.app, access);
      dataInitialized = true;
    } finally {
      await owner.close();
    }
  }
  const creator = existing?.creator ?? (created ? 'agent' : marker.creator);
  if (!existing) await context.savePrivate('initialized.json', { ...marker, creator });
  return { created, dataInitialized, creator };
}
