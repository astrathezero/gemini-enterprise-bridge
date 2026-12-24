'use strict';

/**
 * Where the bridge keeps what it writes while running: conversation threads,
 * the usage log, blocked prompts and the masking key.
 *
 * One folder per user, outside the checkout: these files are private, and a
 * checkout may lie in a folder that OneDrive, iCloud or Dropbox uploads. The
 * service, `npm run usage`, the relay and free-state.js read the same files,
 * so all of them ask here.
 */

const os = require('os');
const path = require('path');

function stateDir(env = process.env) {
  const chosen = String(env.BRIDGE_STATE_DIR || '').trim();
  if (chosen) return path.resolve(chosen);
  // A test must not read or change the files of the bridge running beside it.
  if (env.NODE_TEST_CONTEXT) return path.join(os.tmpdir(), 'gemini-bridge-test');
  if (process.platform === 'win32') {
    return path.join(env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'gemini-bridge', 'state');
  }
  return path.join(os.homedir(), '.local', 'state', 'gemini-bridge');
}

/** Full path of a file or folder in it. */
function statePath(...names) {
  return path.join(stateDir(), ...names);
}

module.exports = { stateDir, statePath };
