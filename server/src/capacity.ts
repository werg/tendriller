/**
 * Budget keys (`participantIdentity(...).budget`): the human account, an unclaimed page's creating
 * agent, or `public:<page>` for the page's anonymous visitors. Account request-rate charging
 * derives from the key (`traffic-budget.ts`).
 */

/** Whether a budget key is the page's anonymous visitors' (no owner charge). */
export const isPublicBudget = (budget: string): boolean => budget.startsWith('public:');
/** Whether traffic charged to `budget` also charges the page owner's account request rate. */
export const chargesOwner = (budget: string | null): boolean => budget !== null && !isPublicBudget(budget);
