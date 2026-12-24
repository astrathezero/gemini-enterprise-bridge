#!/usr/bin/env node
'use strict';

/**
 * Cross-platform launcher for gemini-bridge as a per-user background service.
 *
 * Loads an optional env file (see defaultEnvFile()) into process.env, then
 * starts the bridge in-process by requiring the repo's cli.js with
 * --no-repl. Values from the env file overwrite process.env and are never
 * printed (they may be secrets).
 *
 * The service log has no other clock, so every console line gets the local
 * time. launchd appends to its log files for ever; one over 10 MB is moved
 * aside at start (on Windows run.ps1 does that).
 *
 * When this module is required (instead of run as main) it only exports its
 * helpers and does not start the bridge, so unit tests can exercise them.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Default env file path, honouring GEMINI_BRIDGE_ENV_FILE when set. */
function defaultEnvFile() {
  if (process.env.GEMINI_BRIDGE_ENV_FILE) return process.env.GEMINI_BRIDGE_ENV_FILE;
  if (process.platform === 'win32') {
    const base = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    return path.join(base, 'gemini-bridge', 'service.env');
  }
  return path.join(os.homedir(), '.config', 'gemini-bridge', 'service.env');
}

/**
 * Parses the contents of a service.env file into an object.
 *
 * Lines are `KEY=VALUE`; blank lines and lines starting with `#` are
 * ignored, an optional leading `export ` is allowed, keys and values are
 * trimmed, and one pair of matching surrounding `"` or `'` is stripped
 * from the value. Invalid lines are skipped with a warning to stderr
 * (values are never included in warnings). Later keys overwrite earlier.
 */
function parseEnvFile(text, warn) {
  const warnFn = typeof warn === 'function' ? warn : (message) => console.error(message);
  const result = {};
  if (typeof text !== 'string') return result;
  const clean = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  for (const rawLine of clean.split(/\r\n|\r|\n/)) {
    let line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('export ') || line.startsWith('export\t')) {
      line = line.replace(/^export\s+/, '').trim();
    }
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) {
      warnFn('[service] warning: skipping invalid env line (no "=" found)');
      continue;
    }
    const key = line.slice(0, eq).trim();
    if (!KEY_RE.test(key)) {
      warnFn(`[service] warning: skipping env line with invalid key "${key}"`);
      continue;
    }
    let value = line.slice(eq + 1).trim();
    if (value.length >= 2) {
      const first = value[0];
      const last = value[value.length - 1];
      if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
        value = value.slice(1, -1);
      }
    }
    result[key] = value;
  }
  return result;
}

/** Puts the local time, to the millisecond, in front of every console line. */
function stampConsole(target = console, now = () => new Date()) {
  for (const name of ['log', 'info', 'warn', 'error']) {
    const write = target[name].bind(target);
    target[name] = (first = '', ...rest) => {
      const at = now();
      // sv-SE writes a date the ISO way, but in local time.
      const stamp = `${at.toLocaleString('sv-SE')}.${String(at.getMilliseconds()).padStart(3, '0')}`;
      // A string may hold %s for the arguments after it, so it stays first; the
      // time goes behind the blank lines it may start with.
      if (typeof first === 'string') write(first.replace(/^\n*/, (blank) => `${blank}${stamp} `), ...rest);
      else write(stamp, first, ...rest);
    };
  }
}

/** Moves a log over `maxBytes` to <file>.1; true when it did. */
function rotateLog(file, maxBytes = 10 * 1024 * 1024) {
  try {
    if (fs.statSync(file).size <= maxBytes) return false;
    // launchd has the file open for appending: empty it, a rename would take
    // the coming lines along.
    fs.copyFileSync(file, `${file}.1`);
    fs.truncateSync(file);
    return true;
  } catch {
    return false; // no log yet, or not ours to change: never a reason not to start
  }
}

function main() {
  if (process.platform === 'darwin') {
    const logDir = path.join(os.homedir(), 'Library', 'Logs', 'gemini-bridge');
    for (const name of ['bridge.log', 'bridge.err.log']) rotateLog(path.join(logDir, name));
  }
  stampConsole();

  const repoRoot = path.resolve(__dirname, '..', '..');
  const cliPath = path.join(repoRoot, 'cli.js');
  const envFile = defaultEnvFile();

  let loaded = 0;
  if (fs.existsSync(envFile)) {
    try {
      const parsed = parseEnvFile(fs.readFileSync(envFile, 'utf8'));
      for (const key of Object.keys(parsed)) {
        process.env[key] = parsed[key];
        loaded += 1;
      }
      console.log(`[service] loaded ${loaded} variable(s) from ${envFile}`);
    } catch (err) {
      console.error(`[service] warning: could not read env file at ${envFile}: ${err.message}`);
      console.log(`[service] no env file at ${envFile}`);
    }
  } else {
    console.log(`[service] no env file at ${envFile}`);
  }

  console.log(`[service] starting gemini-bridge pid=${process.pid} node=${process.version}`);

  const extraArgs = process.argv.slice(2);
  process.argv = extraArgs.includes('--no-repl')
    ? [process.argv[0], cliPath, ...extraArgs]
    : [process.argv[0], cliPath, '--no-repl', ...extraArgs];
  process.chdir(repoRoot);
  require(cliPath);
}

if (require.main === module) main();
module.exports = { parseEnvFile, defaultEnvFile, stampConsole, rotateLog };
