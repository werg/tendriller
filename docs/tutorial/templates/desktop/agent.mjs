import { openNativePage } from '@tendriller/kit/native-page';
import { definition, imports, topics } from './domain.mjs';
export { definition, imports, topics };
export const openPage = context => openNativePage(context, { definition, imports, topics, derive: 'submitters' });
