import type { BenchRequestItem, SocketStatsResponse } from '../harness/front-worker.ts';

// Server cost of an open page, from what the bench front Worker saw in a window of time
// (scripts/harness/front-worker.ts: the request log and tracked-socket stats).
//
// Prices are Cloudflare Workers Paid list prices, marginal (monthly included amounts left out),
// the same as Chronolog's in-process model (Track R, `log-server-load.test.ts` on chronolog
// `mailbox-rendezvous`): Workers $0.30/M requests, Durable Objects $0.15/M requests and
// $12.50/M GB-s at 128 MB, incoming WebSocket messages billed 20:1 as requests, outgoing messages
// and protocol pings free, a hibernated object bills no duration.
//
// What the local host shows and what is modelled:
// - every request reaches the Worker (`workerRequests`);
// - a request reaches the page's Durable Object when its Server-Timing names the object
//   (`object`/`do`: server/src/tendril.ts), and every WebSocket upgrade does;
// - every client-to-host WebSocket message wakes the object (`incoming`);
// - awake duration is modelled, not measured (Miniflare never hibernates): `doRequestMs` of wall
//   clock per object request or incoming message, and the object stays awake `hibernateAfterMs`
//   after its last event (Cloudflare hibernates an idle object with only hibernatable sockets
//   after about 10 s). `wakeups` counts events that found it asleep;
// - R2 operations, D1 statements and alarms are not visible from the front Worker (not counted).
export interface CostPrices {
  readonly workerRequest: number;
  readonly doRequest: number;
  readonly doGbSecond: number;
  readonly doMemoryGb: number;
  readonly incomingMessagesPerRequest: number;
}

export interface CostAssumptions {
  readonly doRequestMs: number;
  readonly hibernateAfterMs: number;
}

export const PRICE: CostPrices = Object.freeze({
  workerRequest: 0.30 / 1e6,
  doRequest: 0.15 / 1e6,
  doGbSecond: 12.50 / 1e6,
  doMemoryGb: 0.128,
  incomingMessagesPerRequest: 20,
});
export const ASSUME: CostAssumptions = Object.freeze({ doRequestMs: 5, hibernateAfterMs: 10_000 });
/** Socket pushes closer together than this come from one call into the object (cost model). */
export const PUSH_BURST_MS = 50;
export const MINUTES_PER_MONTH = 30 * 24 * 60;

const serverTimingNames = (header: string | undefined): string[] =>
  String(header ?? '')
    .split(',')
    .map((part) => part.trim().split(';')[0])
    .filter(Boolean);

/** Whether a logged request reached the page's Durable Object. */
export const reachesObject = (item: Pick<BenchRequestItem, 'ws' | 'serverTiming'>): boolean =>
  Boolean(item.ws) || serverTimingNames(item.serverTiming).some((name) => name === 'do' || name === 'object');

/** Normalized route without the method and page/service prefix noise, for per-route tables. */
const routeKey = (item: Pick<BenchRequestItem, 'method' | 'route' | 'ws'>): string =>
  `${item.method} ${item.route}${item.ws ? ' [ws]' : ''}`;

/**
 * Wakeups and awake time of one object from its event times (ms, any order): an event more than
 * `hibernateAfterMs` after the previous one wakes it; each awake stretch lasts until
 * `hibernateAfterMs` after its last event (at least `doRequestMs` per event).
 */
export function awake(
  times: number[],
  { hibernateAfterMs = ASSUME.hibernateAfterMs, doRequestMs = ASSUME.doRequestMs, until = Infinity }: { hibernateAfterMs?: number; doRequestMs?: number; until?: number } = {},
): { wakeups: number; awakeMs: number } {
  const sorted = [...times].sort((a, b) => a - b);
  let wakeups = 0;
  let awakeMs = 0;
  let start: number | null = null;
  let last: number | null = null;
  for (const t of sorted) {
    if (last === null || t - last > hibernateAfterMs) {
      if (start !== null && last !== null) awakeMs += Math.min(last + hibernateAfterMs, until) - start;
      wakeups++;
      start = t;
    }
    last = t;
  }
  if (start !== null && last !== null) awakeMs += Math.max(Math.min(last + hibernateAfterMs, until) - start, doRequestMs);
  return { wakeups, awakeMs: Math.round(Math.max(awakeMs, sorted.length * doRequestMs)) };
}

/**
 * Cost of one page over a window: `items` the front Worker's request log entries of the window
 * (only the page's: `page ` routes, plus service routes the page's sessions call), `sockets` the
 * socket stats at the window's start and end (`hostControl().socketStats`), `members` open
 * devices, `windowMs` its length. Returns counts per member-minute and USD per page-month.
 */
export function pageCost({
  items,
  sockets,
  members,
  windowMs,
  startMs,
  price = PRICE,
  assume = ASSUME,
}: {
  items: BenchRequestItem[];
  sockets?: { start?: SocketStatsResponse; end?: SocketStatsResponse } | null;
  members: number;
  windowMs: number;
  startMs: number;
  price?: CostPrices;
  assume?: CostAssumptions;
}) {
  const minutes = windowMs / 60_000;
  const routes: Record<string, { count: number; object: number; bytes: number }> = {};
  let workerRequests = 0;
  let objectRequests = 0;
  let upgrades = 0;
  let bytesDown = 0;
  let bytesUp = 0;
  const objectTimes: number[] = [];
  for (const item of items) {
    workerRequests++;
    const key = routeKey(item);
    const row = (routes[key] ??= { count: 0, object: 0, bytes: 0 });
    row.count++;
    row.bytes += item.bytes ?? 0;
    bytesDown += item.bytes ?? 0;
    bytesUp += item.requestBytes ?? 0;
    if (item.ws) upgrades++;
    if (reachesObject(item)) {
      objectRequests++;
      row.object++;
      objectTimes.push(item.t);
    }
  }
  const delta = (field: 'messagesIn' | 'messagesOut'): number =>
    Object.values(sockets?.end?.routes ?? {}).reduce((sum, route) => sum + (route[field] ?? 0), 0) -
    Object.values(sockets?.start?.routes ?? {}).reduce((sum, route) => sum + (route[field] ?? 0), 0);
  const inWindow = (item: { t: number }): boolean => item.t > startMs && item.t <= startMs + windowMs;
  const incoming = (sockets?.end?.incoming ?? []).filter(inWindow);
  // A push to the sockets means the object ran: the Worker called it (a Durable Object request the
  // front cannot see). Pushes within PUSH_BURST_MS of each other count as one such call.
  const pushes = (sockets?.end?.outgoing ?? [])
    .filter(inWindow)
    .map((item) => item.t)
    .sort((a, b) => a - b);
  const pushCalls = pushes.filter((t, index) => index === 0 || t - pushes[index - 1] > PUSH_BURST_MS).length;
  objectRequests += pushCalls;
  const messagesIn = sockets ? delta('messagesIn') : 0;
  const messagesOut = sockets ? delta('messagesOut') : 0;
  const { wakeups, awakeMs } = awake([...objectTimes, ...incoming.map((item) => item.t), ...pushes], { ...assume, until: startMs + windowMs });
  const openSockets = sockets?.end?.open ?? null;
  const usd = {
    workerRequests: workerRequests * price.workerRequest,
    objectRequests: (objectRequests + messagesIn / price.incomingMessagesPerRequest) * price.doRequest,
    objectDuration: (awakeMs / 1000) * price.doMemoryGb * price.doGbSecond,
  };
  const perMonth = MINUTES_PER_MONTH / minutes;
  const round = (value: number, digits = 3): number => Math.round(value * 10 ** digits) / 10 ** digits;
  return {
    windowMs,
    members,
    workerRequests,
    objectRequests,
    pushCalls,
    upgrades,
    messagesIn,
    messagesOut,
    bytesDown,
    bytesUp,
    wakeups,
    awakeMs,
    openSockets,
    socketsPerMember: openSockets === null || !members ? null : round(openSockets / members, 2),
    requestsPerMinute: round(workerRequests / minutes, 2),
    requestsPerMemberMinute: round(workerRequests / minutes / Math.max(1, members), 2),
    objectRequestsPerMemberMinute: round(objectRequests / minutes / Math.max(1, members), 2),
    messagesInPerMemberMinute: round(messagesIn / minutes / Math.max(1, members), 2),
    bytesPerMemberMinute: Math.round((bytesDown + bytesUp) / minutes / Math.max(1, members)),
    wakeupsPerMinute: round(wakeups / minutes, 2),
    awakeFraction: round(awakeMs / windowMs, 3),
    usdPerPageMonth: round((usd.workerRequests + usd.objectRequests + usd.objectDuration) * perMonth, 4),
    usdPerPageMonthBy: Object.fromEntries(Object.entries(usd).map(([key, value]) => [key, round(value * perMonth, 4)])),
    routes: Object.entries(routes)
      .sort((a, b) => b[1].count - a[1].count)
      .slice(0, 20)
      .map(([route, value]) => ({ route, ...value })),
    assumptions: { ...assume, price: 'Cloudflare Workers Paid list prices, Dec 2026, marginal', notCounted: ['R2 operations', 'D1 statements', 'alarms'] },
  };
}
