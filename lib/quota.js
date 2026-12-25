'use strict';

/**
 * Which accounts have used up their daily quota, and until when.
 *
 * Gemini Enterprise counts one daily quota per account for all models and
 * resets it at midnight Pacific time:
 * https://docs.cloud.google.com/gemini/enterprise/docs/quotas-and-overages
 * Until then every prompt fails the same way, so the bridge sends nothing to
 * that account. A login is anything with an account and a URL: a tab, a saved
 * conversation, or a quota line of the usage log.
 */

const { loginOf, loginLabel, sameLogin } = require('./accounts');

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const RESET_CLOCK = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Los_Angeles',
  hourCycle: 'h23',
  hour: 'numeric',
  minute: 'numeric',
  second: 'numeric'
});
// A refusal this soon after the reset may still be about the day before.
const RESET_SLACK_MS = 15 * MINUTE;
// Other platforms do not say when their quota comes back.
const DEFAULT_COOLDOWN_MS = 30 * MINUTE;

function msSinceMidnight(at) {
  const part = Object.fromEntries(RESET_CLOCK.formatToParts(new Date(at)).map((p) => [p.type, Number(p.value)]));
  return part.hour * HOUR + part.minute * MINUTE + part.second * 1000 + (at % 1000);
}

/** The first midnight Pacific time after `at` (both in ms). */
function nextDailyReset(at) {
  const reset = at + DAY - msSinceMidnight(at);
  // The day the clocks change has 23 or 25 hours.
  const off = msSinceMidnight(reset);
  if (off === HOUR) return reset - HOUR;
  if (off === 23 * HOUR) return reset + HOUR;
  return reset;
}

class QuotaPauses {
  /** `cooldownMs`: null waits for the daily reset, 0 never pauses, any other value is a fixed time. */
  constructor({ cooldownMs = null } = {}) {
    this.cooldownMs = cooldownMs;
    this.pauses = []; // { platform, login, label, until }
  }

  _end(platform, at) {
    if (this.cooldownMs !== null) return at + this.cooldownMs;
    if (platform !== 'Gemini Enterprise') return at + DEFAULT_COOLDOWN_MS;
    return msSinceMidnight(at) < RESET_SLACK_MS ? at + RESET_SLACK_MS : nextDailyReset(at);
  }

  _find(platform, source) {
    const now = Date.now();
    this.pauses = this.pauses.filter((p) => p.until > now);
    const login = loginOf(source);
    return this.pauses.filter((p) => p.platform === platform && sameLogin(p.login, login));
  }

  /** Pauses the login of `source`. Returns when the pause ends, or 0 when there is none. */
  pause(platform, source, at = Date.now()) {
    const until = this._end(platform, at);
    if (this.cooldownMs === 0 || until <= Date.now()) return 0;
    this.clear(platform, source);
    this.pauses.push({ platform, login: loginOf(source), label: loginLabel(source), until });
    return until;
  }

  /** When the pause of this login ends, or 0 when it is not paused. */
  until(platform, source) {
    return Math.max(0, ...this._find(platform, source).map((p) => p.until));
  }

  clear(platform, source) {
    const found = this._find(platform, source);
    this.pauses = this.pauses.filter((p) => !found.includes(p));
  }

  /** The paused logins of a platform: [{ label, until }]. */
  list(platform) {
    const now = Date.now();
    return this.pauses.filter((p) => p.platform === platform && p.until > now).map(({ label, until }) => ({ label, until }));
  }

  platforms() {
    return [...new Set(this.pauses.map((p) => p.platform))];
  }
}

module.exports = { QuotaPauses, nextDailyReset };
