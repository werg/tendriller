import { prepareHost } from '@tendriller/kit/helpers/prepare-host';
import { initializePageData } from '@tendriller/kit/helpers/page-data';
import { definition, imports, topics } from './domain.mjs';

/**
 * A verified poll lives on a public page log: its ballots are signed public facts that anyone can
 * re-fold, and its outbox (installed by the first administrator device that opens the page: the
 * agent program or the owner's browser) delivers the tally to other pages. Signed-in visitors vote
 * unless the owner chose another access level (`--access read`: members only).
 */
export async function initializePage(context, { browserFirst = false, ownerGrant, access, paranoid } = {}) {
  if (access === 'private') throw Object.assign(Error('A verified poll is read by anyone: its log is public. Use --access read for a members-only vote.'), { code: 'page_setting_invalid' });
  const prepared = await prepareHost(context, { definition });
  return { ...prepared, ...await initializePageData(context, { imports, topics, browserFirst, ownerGrant, access: access ?? 'write', paranoid }) };
}
