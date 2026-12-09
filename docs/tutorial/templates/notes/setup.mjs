import { prepareHost } from '@tendriller/kit/helpers/prepare-host';
import { initializePageData } from '@tendriller/kit/helpers/page-data';
import { definition, imports, topics } from './domain.mjs';

export async function initializePage(context, { groups = null, browserFirst = false, ownerGrant, access, paranoid } = {}) {
  const prepared = await prepareHost(context, { definition });
  return { ...prepared, ...await initializePageData(context, { imports, topics, groups, browserFirst, ownerGrant, access, paranoid }) };
}
