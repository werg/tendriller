import { prepareHost } from '@tendriller/kit/helpers/prepare-host';
import { initializePageData } from '@tendriller/kit/helpers/page-data';
import { definition, groups as ballotGroups, imports, topics } from './domain.mjs';

/**
 * A verified poll lives on a public page log: anyone reads its question and checks its proved
 * tally, while the ballots stay in the `ballots` key group, which only the page's writers hold.
 * Invite the voters as writers (`--access read`, the default: a signed-in stranger joins as a
 * reader and cannot vote). The outbox is installed and the tally's consent declared by the first
 * administrator device that opens the page: the agent program or the owner's browser.
 */
export async function initializePage(context, { browserFirst = false, ownerGrant, access, paranoid, groups = null } = {}) {
  if (access === 'private') throw Object.assign(Error('A verified poll publishes its tally: its log is public, and its ballots stay in a key group. Use --access read.'), { code: 'page_setting_invalid' });
  const prepared = await prepareHost(context, { definition });
  return { ...prepared, ...await initializePageData(context, { imports, topics, groups: groups ?? ballotGroups, browserFirst, ownerGrant, access: access ?? 'read', paranoid }) };
}
