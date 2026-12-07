// Agent-first page data. `npm run init -- <slug>` opens the page's log as this agent before any
// browser exists: the agent creates the log (its app topics bound to their pinned modules, the
// app's domain encrypted under a key group unless the page is public), holds the page's keys, and
// gives the owner's account the owner role once someone claims the page. A browser-first page
// (`browserFirst: true`) leaves the log to the owner's first browser.
import { openNativePage } from '../native-page.mjs';

// Genesis settings of the old page session that the page log does not take yet. A page that
// names one is refused rather than created without it (see docs/design/CUTOVER.md).
const UNPORTED = ['groups', 'ownerGrant', 'agentGrant', 'authority', 'homeGovernance', 'runtime', 'interpretation',
  'executionEnvironment', 'consensus', 'admissionSchedule', 'seals', 'signalPolicy', 'minClientVersion', 'fuel', 'paranoid'];

export async function initializePageData(context, { imports, topics, browserFirst = false, privateLog, privateReducers, ...settings } = {}) {
  const named = UNPORTED.filter(name => settings[name] !== undefined && settings[name] !== null
    && !(name === 'paranoid' && settings[name] === false));
  if (named.length) {
    throw Object.assign(Error(`The page log does not take ${named.join(', ')} yet; initialize without ${named.length === 1 ? 'it' : 'them'}.`), { code: 'page_setting_unported', settings: named });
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
    const owner = await openNativePage(context, { imports, topics, ...(privateLog === undefined ? {} : { privateLog }) });
    try {
      created = owner.created;
      dataInitialized = true;
    } finally {
      await owner.close();
    }
  }
  const creator = existing?.creator ?? (created ? 'agent' : marker.creator);
  if (!existing) await context.savePrivate('initialized.json', { ...marker, creator });
  return { created, dataInitialized, creator };
}
