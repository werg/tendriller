import { openNativePage } from '@tendriller/kit/native-page';
import { definition, groups, imports, topics, observations } from './domain.mjs';
export { definition, groups, imports, topics, observations };
export const openPage = context => openNativePage(context, { definition, imports, topics, groups, observations });
