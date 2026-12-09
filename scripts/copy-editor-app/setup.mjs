import { prepareHost } from '../../shared/helpers/prepare-host.mjs';
import { initializePageData } from '../../shared/helpers/page-data.mjs';
import { definition, imports, topics } from './domain.mjs';

export async function initializePage(context, { groups = null, browserFirst = false, ownerGrant, access, paranoid } = {}) {
  const prepared = await prepareHost(context, { definition });
  return { ...prepared, ...await initializePageData(context, { imports, topics, groups, browserFirst, ownerGrant, access, paranoid }) };
}
