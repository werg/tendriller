// `tendril agent run` opens the page as an administrator device so it can admit
// new devices. It runs no process, network, compute or build service: every
// browser runs its own operations.
import { openNativePage } from '@tendriller/kit/native-page';
import { osSettlement } from '@tendriller/kit/helpers/os-settlement';
import { definition, imports, topics } from './domain.mjs';
export { definition, imports, topics };
export const openPage = context => openNativePage(context, { definition, imports, topics, derive: 'submitters', settlement: osSettlement });
