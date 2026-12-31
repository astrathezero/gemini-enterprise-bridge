'use strict';

/** Files the relay and `npm run free-state` share: free limits seen so far, and the bridge's usage log. */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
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

module.exports = { freeStateFilePath, loadFreeState, writeFreeState, envPositiveNumber, readBridgeUsageLog };
