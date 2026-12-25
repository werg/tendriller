// The tab's half of money on a ledger, as Namlu builds it (../vendor/namlu-money).
export * from '../vendor/namlu-money/page.js';

const DAY_MS = 86_400_000;

/**
 * Share of a device's daily spending limit at or above which a standing order / allowance
 * warns and offers passkey + recovery code signing so the phone's daily limit stays intact.
 */
export const STANDING_ORDER_DAILY_LIMIT_WARN_RATIO = 0.25;

/**
 * @typedef {object} StandingOrderLimitInput
 * @property {number} deviceDailyLimit This device's daily spending limit (whole units, > 0).
 * @property {number} [perDay] Requested standing-order daily cap (`AllowanceTerms.perDay`).
 * @property {{ readonly amount: number, readonly length: number }} [perPeriod] Requested period cap (`AllowanceTerms.perPeriod`), converted to an average daily rate.
 * @property {number} [perPayment] Fallback per-payment cap when neither `perDay` nor `perPeriod` is given.
 * @property {number} [existingDailyUsed] Daily allowance already committed to other standing orders on this device (default 0).
 * @property {number} [thresholdRatio] Warning ratio in (0, 1] (default `STANDING_ORDER_DAILY_LIMIT_WARN_RATIO`, 0.25).
 * @property {string} [deviceLabel] Human label for the device whose limit would be shared (default `'this phone'`).
 * @property {string} [unit] Optional unit label for copy formatting (e.g. `'ku'`).
 */

/**
 * @typedef {object} StandingOrderLimitWarning
 * @property {'device-daily-limit'} kind
 * @property {boolean} exceedsDeviceLimit True when the requested daily amount alone exceeds `deviceDailyLimit`.
 * @property {number} requestedPerDay Effective daily amount of the standing order.
 * @property {number} projectedPerDay `existingDailyUsed + requestedPerDay`.
 * @property {number} deviceDailyLimit The device's daily limit.
 * @property {number} share `requestedPerDay / deviceDailyLimit` (exact ratio).
 * @property {number} projectedShare `projectedPerDay / deviceDailyLimit`.
 * @property {number} sharePct Rounded integer percentage of `deviceDailyLimit` (for display).
 * @property {number} thresholdRatio Threshold ratio that triggered this warning (default `0.25`).
 * @property {readonly ['passkey', 'recovery-code']} recommendedAuth Signing methods offered so the phone's daily limit stays intact.
 * @property {string} title Short plain-language heading.
 * @property {string} message Plain-language explanation of the impact on the device's daily limit.
 * @property {string} actionLabel Primary CTA label offering passkey + recovery code signing.
 * @property {string} fallbackLabel Secondary action label for proceeding under the device's daily limit (or lowering it).
 */

/**
 * Check whether a standing order / allowance would consume a large share (`>= 25%` by default) of
 * this device's daily spending limit. When it would, returns plain-language UX copy offering
 * passkey + recovery code approval so the phone's daily limit stays intact; otherwise returns null.
 *
 * @param {StandingOrderLimitInput} input
 * @returns {StandingOrderLimitWarning | null}
 */
export function standingOrderLimitWarning(input) {
  if (!input || typeof input !== 'object') return null;
  const { deviceDailyLimit, perDay, perPeriod, perPayment, existingDailyUsed = 0, thresholdRatio, deviceLabel, unit } = input;
  if (typeof deviceDailyLimit !== 'number' || !Number.isFinite(deviceDailyLimit) || deviceDailyLimit <= 0) return null;
  let requestedPerDay = 0;
  if (typeof perDay === 'number' && Number.isFinite(perDay) && perDay > 0) {
    requestedPerDay = perDay;
  } else if (perPeriod && typeof perPeriod.amount === 'number' && Number.isFinite(perPeriod.amount) && perPeriod.amount > 0
    && typeof perPeriod.length === 'number' && Number.isFinite(perPeriod.length) && perPeriod.length > 0) {
    requestedPerDay = (perPeriod.amount * DAY_MS) / perPeriod.length;
  } else if (typeof perPayment === 'number' && Number.isFinite(perPayment) && perPayment > 0) {
    requestedPerDay = perPayment;
  } else {
    return null;
  }
  const existing = typeof existingDailyUsed === 'number' && Number.isFinite(existingDailyUsed) && existingDailyUsed > 0 ? existingDailyUsed : 0;
  const ratio = typeof thresholdRatio === 'number' && Number.isFinite(thresholdRatio) && thresholdRatio > 0 && thresholdRatio <= 1
    ? thresholdRatio
    : STANDING_ORDER_DAILY_LIMIT_WARN_RATIO;
  const share = requestedPerDay / deviceDailyLimit;
  const projectedPerDay = existing + requestedPerDay;
  const projectedShare = projectedPerDay / deviceDailyLimit;
  if (share < ratio && projectedShare < ratio) return null;

  const sharePct = Math.round(share * 100);
  const exceedsDeviceLimit = requestedPerDay > deviceDailyLimit;
  const device = typeof deviceLabel === 'string' && deviceLabel.trim() ? deviceLabel.trim() : 'this phone';
  const unitSuffix = typeof unit === 'string' && unit.trim() ? ` ${unit.trim()}` : '';
  const shownRequested = Number.isInteger(requestedPerDay) ? String(requestedPerDay) : String(Math.round(requestedPerDay * 100) / 100);
  const title = exceedsDeviceLimit
    ? `Exceeds ${device}’s daily limit`
    : `Uses ${sharePct}% of ${device}’s daily limit`;
  const message = `This standing order (${shownRequested}${unitSuffix}/day) counts against ${device}’s daily limit (${deviceDailyLimit}${unitSuffix}/day). Approve it with your passkey and recovery code instead so ${device}’s daily limit stays intact.`;
  return Object.freeze({
    kind: 'device-daily-limit',
    exceedsDeviceLimit,
    requestedPerDay,
    projectedPerDay,
    deviceDailyLimit,
    share,
    projectedShare,
    sharePct,
    thresholdRatio: ratio,
    recommendedAuth: Object.freeze(/** @type {const} */ (['passkey', 'recovery-code'])),
    title,
    message,
    actionLabel: 'Approve with passkey + recovery code',
    fallbackLabel: exceedsDeviceLimit ? 'Lower the standing order limit' : `Use ${device}’s daily limit anyway`,
  });
}
