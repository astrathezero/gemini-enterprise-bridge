'use strict';

/** What the relay, `npm run free-state` and the bridge share: free limits seen so far, and Hydrogen's use today. */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { bridgeStatusUrl, hydrogenUsageCycle } = require('./relay');
const { statePath } = require('./statedir');

function freeStateFilePath() {
  const override = process.env.RELAY_FREE_STATE_FILE;
  if (override && override.trim()) return override;
  return path.join(os.homedir(), '.cache', 'relay', 'opencode-free-state.json');
}

const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

function loadFreeState(file) {
  let saved = null;
  try {
    saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    // none yet, or unreadable
  }
  const state = isObject(saved) ? saved : {};
  return {
    ...state,
    exhaustedPools: isObject(state.exhaustedPools) ? state.exhaustedPools : {},
    calibration: isObject(state.calibration) ? state.calibration : {}
  };
}

function writeFreeState(file, state) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`);
}

function envPositiveNumber(name) {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : null;
}

/** Contents of BRIDGE_USAGE_LOG (0/off/false/no/none disables it) or usage.jsonl in the bridge's state folder. */
function readBridgeUsageLog() {
  const override = String(process.env.BRIDGE_USAGE_LOG || '').trim();
  if (/^(0|off|false|no|none)$/i.test(override)) return '';
  try {
    return fs.readFileSync(override ? path.resolve(override) : statePath('usage.jsonl'), 'utf8');
  } catch {
    return '';
  }
}

/**
 * { sentTokens, requests } of Hydrogen since 15:00 Bangkok. BRIDGE_USAGE_LOG
 * names the log to count. When it is not set the bridge is asked, because it
 * may run on another machine and keep its log there; a bridge that is down or
 * too old to say leaves the log of this machine.
 */
async function hydrogenUsage(bridge, now) {
  if (!String(process.env.BRIDGE_USAGE_LOG || '').trim()) {
    try {
      const url = bridgeStatusUrl(bridge).replace(/\/api\/status$/, '/v1/usage');
      const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
      const { hydrogen_cycle: cycle } = await res.json();
      if (cycle && Number.isFinite(cycle.sentTokens)) return cycle;
    } catch {
      // counted from the local log below
    }
  }
  return hydrogenUsageCycle(readBridgeUsageLog(), now);
}

module.exports = { freeStateFilePath, loadFreeState, writeFreeState, envPositiveNumber, readBridgeUsageLog, hydrogenUsage };
