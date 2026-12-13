import { openNativePage } from '@tendriller/kit/native-page';
import { definition, imports, topics, observations } from './domain.mjs';
export { definition, imports, topics, observations };
export const openPage = context => openNativePage(context, { definition, imports, topics, observations });
