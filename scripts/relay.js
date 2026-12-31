#!/usr/bin/env node
'use strict';

/**
 * relay — planner agent writes the plan, coder agent implements it (via Paseo).
 *
 *   npm run relay -- "<task>" [--yes] [--plan-only] [--review] [--test "<cmd>"]
 *
 * All Paseo calls go through spawn() with argument arrays (never a shell
 * string); the binary comes from $PASEO_BIN (default `paseo`).
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const http = require('node:http');
const https = require('node:https');
const { spawn, spawnSync, execFile } = require('node:child_process');
const { promisify } = require('node:util');

const execFileAsync = promisify(execFile);

const {
  USAGE,
  MONTHLY_RESERVE_PCT,
  HYDROGEN_SKIP_PER_DAY_PCT,
  DEFAULT_CODER_FREE_FALLBACKS,
  parseArgs,
  extractPlan,
  extractPlanFromFile,
  parseVerdict,
  assistantTextAfterLastUser,
  stripMarkers,
  codeReport,
  isRateLimitOrQuotaError,
  parseDurationMs,
  capHead,
  capTail,
  makeTitle,
  shortModel,
  isGeminiBridgeProvider,
  parseQuotaWindows,
  daysUntil,
  pruneSnapshots,
  computeBurnRate,
  quotaZone,
  coderChainForZone,
  isServerPlan,
  CODER_EMBER,
  freeModelsFromList,
  orderFreeFallbacks,
  buildCoderAttempts,
  isFreeUsageLimitError,
  isEnterpriseQuotaError,
  CODER_HYDROGEN,
  hydrogenUsageCycle,
  hydrogenSoftCapTokens,
  shouldSoftGuardHydrogen,
  nextUtcMidnight,
  recordModelExhausted,
  freePool,
  parseOpencodeStatsUsage,
  isPoolExhaustedToday,
  recordPoolExhausted,
  isModelExhausted,
  shouldSoftGuardPool,
  bridgeStatusUrl,
  hasEnterpriseTab,
  formatTimestamp,
  parseJsonOutput,
  plannerPrompt,
  coderPrompt,
  coderFixPrompt,
  reviewPrompt
} = require('../lib/relay');
const { statePath } = require('../lib/statedir');

const PASEO_BIN = process.env.PASEO_BIN || 'paseo';

// Agent currently being waited on, so Ctrl-C can stop it before exiting.
let activeAgentId = null;
let activeChild = null;
let activeCwd = null;
let activeLockFile = null;
let stopping = false;

function stopActiveAgentSync() {
  try {
    if (activeAgentId) {
      spawnSync(PASEO_BIN, ['stop', activeAgentId], { stdio: 'ignore', timeout: 10000 });
    } else if (activeCwd) {
      spawnSync(PASEO_BIN, ['stop', '--cwd', activeCwd], { stdio: 'ignore', timeout: 10000 });
    }
  } catch {
    // best effort only
  }
}

process.on('SIGINT', () => {
  if (stopping) process.exit(130);
  stopping = true;
  console.log('\n[relay] interrupted; stopping the running agent…');
  stopActiveAgentSync();
  if (activeChild) {
    try { activeChild.kill('SIGKILL'); } catch { /* already gone */ }
  }
  releaseCwdLock(activeLockFile);
  activeLockFile = null;
  process.exit(130);
});

function cwdLockPath(cwd) {
  const lockDir = process.env.RELAY_LOCK_DIR || path.join(os.tmpdir(), 'gemini-bridge-relay-locks');
  const hash = crypto.createHash('sha256').update(cwd).digest('hex').slice(0, 16);
  return { lockDir, lockFile: path.join(lockDir, `${hash}.lock`) };
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === 'EPERM');
  }
}

function acquireCwdLock({ cwd, title }) {
  const { lockDir, lockFile } = cwdLockPath(cwd);
  fs.mkdirSync(lockDir, { recursive: true });
  const payload = JSON.stringify({
    pid: process.pid,
    cwd,
    title: title || '',
    startedAt: new Date().toISOString()
  }) + '\n';
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(lockFile, 'wx');
      try {
        fs.writeFileSync(fd, payload, 'utf8');
      } finally {
        fs.closeSync(fd);
      }
      return { acquired: true, lockFile };
    } catch (err) {
      if (!err || err.code !== 'EEXIST') throw err;
      let existing = null;
      try {
        existing = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
      } catch {
        existing = null;
      }
      const existingPid = existing && Number(existing.pid);
      if (existingPid && isPidAlive(existingPid)) {
        return { acquired: false, pid: existingPid, lockFile };
      }
      try { fs.unlinkSync(lockFile); } catch {}
    }
  }
  let fallbackPid = 'unknown';
  try {
    const existing = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
    if (existing && existing.pid) fallbackPid = existing.pid;
  } catch {}
  return { acquired: false, pid: fallbackPid, lockFile };
}

function releaseCwdLock(lockFile) {
  if (!lockFile) return;
  try {
    const existing = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
    if (existing && Number(existing.pid) === process.pid) {
      fs.unlinkSync(lockFile);
    }
  } catch {
    // already gone or unreadable
  }
}

// --- small io helpers ------------------------------------------------------

function runProcess(bin, args, { cwd } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { cwd: cwd || process.cwd(), stdio: ['ignore', 'pipe', 'pipe'] });
    activeChild = child;
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (err) => {
      if (activeChild === child) activeChild = null;
      if (err && err.code === 'ENOENT') {
        reject(new Error(`paseo binary not found: ${bin} (set PASEO_BIN to its full path)`));
      } else {
        reject(err);
      }
    });
    child.on('close', (code) => {
      if (activeChild === child) activeChild = null;
      resolve({ code, stdout, stderr });
    });
  });
}

async function paseo(args, { cwd } = {}) {
  const res = await runProcess(PASEO_BIN, args, { cwd });
  if (res.code !== 0) {
    const detail = capTail((res.stderr || res.stdout || '').trim(), 2000);
    throw new Error(`paseo ${args[0]} failed (exit ${res.code})${detail ? `: ${detail}` : ''}`);
  }
  return res.stdout;
}

async function git(args, cwd) {
  try {
    const { stdout } = await execFileAsync('git', args, { cwd, maxBuffer: 10 * 1024 * 1024 });
    return stdout;
  } catch (err) {
    if (err && typeof err.stdout === 'string') {
      if (err.code !== undefined && err.code !== null && err.code !== 0 && args[0] === 'diff') return err.stdout || '';
      return err.stdout || '';
    }
    return '';
  }
}

function startProgress(label) {
  const started = Date.now();
  const elapsed = () => Math.round((Date.now() - started) / 1000);
  console.log(label);
  const timer = setInterval(() => {
    console.log(`${label} (${elapsed()}s)`);
  }, 15000);
  timer.unref();
  return () => {
    clearInterval(timer);
    return elapsed();
  };
}

function fetchJson(url, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const lib = url.startsWith('https:') ? https : http;
    const req = lib.get(url, { timeout: timeoutMs, headers: { accept: 'application/json' } }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => {
        if (res.statusCode < 200 || res.statusCode >= 300) {
          reject(new Error(`HTTP ${res.statusCode} from ${url}`));
          return;
        }
        try {
          resolve(JSON.parse(body));
        } catch {
          reject(new Error(`non-JSON response from ${url}`));
        }
      });
    });
    req.on('timeout', () => req.destroy(new Error(`timed out contacting ${url}`)));
    req.on('error', reject);
  });
}

async function checkBridge(bridgeUrl) {
  const statusUrl = bridgeStatusUrl(bridgeUrl);
  let status;
  try {
    status = await fetchJson(statusUrl);
  } catch (err) {
    throw new Error(
      `bridge is down or not reachable at ${statusUrl} (${err.message}). ` +
      `Start the Gemini bridge (npm start) and connect a Gemini Enterprise tab in Chrome, or pass --bridge <url>.`
    );
  }
  if (!hasEnterpriseTab(status)) {
    throw new Error(
      `bridge is up at ${statusUrl} but no Gemini Enterprise tab is connected. ` +
      `Open a Gemini Enterprise tab in Chrome with the bridge extension connected, then retry.`
    );
  }
  return status;
}

// Which Gemini Enterprise accounts the bridge has paused:
// { blockedUntil, accounts }, blockedUntil null while one still has quota.
async function enterpriseQuota(bridgeUrl) {
  try {
    const { quota } = await fetchJson(bridgeStatusUrl(bridgeUrl));
    return (quota && quota['Gemini Enterprise']) || null;
  } catch {
    return null;
  }
}

// --- paseo agent helpers ---------------------------------------------------

// `paseo run` prints its JSON only when the agent finishes, so the agent id
// is unknown until then; Ctrl-C falls back to `paseo stop --cwd` in that window.
async function runAgent({ provider, mode, cwd, title, timeout, prompt }) {
  activeCwd = cwd;
  const previousId = activeAgentId;
  activeAgentId = null;
  try {
    const out = await paseo(
      ['run', '--provider', provider, '--mode', mode, '--cwd', cwd, '--title', title, '--wait-timeout', timeout, '--json', prompt],
      { cwd }
    );
    const parsed = parseJsonOutput(out);
    const id = parsed && (parsed.id || parsed.agentId);
    const status = parsed && parsed.status;
    if (!id) {
      throw new Error(`paseo run (${title}) returned no agent id: ${capTail(out.trim(), 500)}`);
    }
    activeAgentId = id;
    const state = String(status || '').toLowerCase();
    if (state === 'timeout') {
      const err = new Error(`agent ${id} is still running after ${timeout}`);
      err.stillRunning = true;
      err.agentId = id;
      throw err;
    }
    const reportedError = parsed
      ? [parsed.error, parsed.lastError].find((value) => typeof value === 'string' && value.trim())
      : null;
    if (state && !['completed', 'idle', 'done', 'success'].includes(state)) {
      // "permission": it waits for an answer nobody gives here, for example to
      // the bridge's quota question. Stop it, or it could go on later beside
      // the next model, and pass on what it said.
      const detail = reportedError
        ? reportedError.trim()
        : capTail((await agentAssistantText(id, cwd).catch(() => '')).trim(), 500);
      if (state === 'permission') {
        await paseo(['stop', id], { cwd }).catch(() => {});
      }
      throw new Error(`agent ${id} finished with status "${status}" instead of completed${detail ? `: ${detail}` : ''}`);
    }
    if (reportedError) {
      throw new Error(`agent ${id} reported an error: ${reportedError.trim()}`);
    }
    return { id, status: status || 'completed', raw: parsed };
  } finally {
    if (!activeAgentId) activeAgentId = previousId;
  }
}

async function agentAssistantText(id, cwd) {
  const out = await paseo(['logs', id, '--json'], { cwd });
  const parsed = parseJsonOutput(out);
  const items = parsed && (parsed.items || parsed.log || parsed.entries);
  return assistantTextAfterLastUser(Array.isArray(items) ? items : []);
}

// Sends a follow-up and returns the assistant text that answers it
// (from `paseo logs` after the send; the send JSON is the fallback).
async function sendAndCollect(id, prompt, cwd) {
  activeAgentId = id;
  activeCwd = cwd;
  const out = await paseo(['send', id, prompt, '--json'], { cwd });
  let text = await agentAssistantText(id, cwd);
  if (!text.trim()) {
    const parsed = parseJsonOutput(out);
    const candidate = parsed && (parsed.text || parsed.message || (parsed.lastMessage && parsed.lastMessage.text));
    if (typeof candidate === 'string') text = candidate;
  }
  return stripMarkers(text);
}

// --- plan file -------------------------------------------------------------

function planFileContent({ task, plannerId, plan }) {
  return [
    `# Relay plan`,
    ``,
    `- Task: ${task}`,
    `- Planner agent: ${plannerId}`,
    `- Created: ${formatTimestamp()}`,
    ``,
    `## Plan`,
    ``,
    '```plan',
    plan,
    '```',
    ``
  ].join('\n');
}

function ensureGitignore(cwd) {
  const target = path.join(cwd, '.gitignore');
  let current = '';
  try {
    current = fs.readFileSync(target, 'utf8');
  } catch {
    current = '';
  }
  const lines = current.split(/\r?\n/);
  if (lines.some((line) => line.trim() === '.bridge/')) return;
  const needsNewline = current.length > 0 && !current.endsWith('\n');
  fs.writeFileSync(target, `${current}${needsNewline ? '\n' : ''}.bridge/\n`);
}

function ask(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: false });
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      resolve(String(answer || '').trim());
    });
    rl.on('close', () => resolve(''));
  });
}

async function openEditor(file) {
  const editor = process.env.EDITOR || 'vi';
  await new Promise((resolve, reject) => {
    const child = spawn(editor, [file], { stdio: 'inherit' });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0 || code === null) resolve();
      else reject(new Error(`editor "${editor}" exited with code ${code}`));
    });
  });
}

// --- test command ----------------------------------------------------------

// A time limit kills the whole process group, so nothing it started stays behind.
function runShellCommand(command, cwd, timeoutMs = 0) {
  return new Promise((resolve) => {
    const child = spawn(command, { cwd, shell: true, detached: timeoutMs > 0, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let timedOut = false;
    const timer = timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ }
        }, timeoutMs)
      : null;
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.stderr.on('data', (chunk) => { out += chunk; });
    child.on('error', (err) => {
      if (timer) clearTimeout(timer);
      resolve({ code: 1, output: String(err && err.message || err) });
    });
    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      if (timedOut) resolve({ code: 124, output: `${out}\n[stopped after ${Math.round(timeoutMs / 1000)}s]` });
      else resolve({ code: code === null ? 1 : code, output: out });
    });
  });
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

// What the work tree holds before the coder starts, so the report shows only
// what this run changed: a commit object of the tracked files (`git stash
// create` changes nothing), and size and time of the untracked ones.
async function snapshotWorkTree(cwd) {
  const inside = (await git(['rev-parse', '--is-inside-work-tree'], cwd)).trim();
  if (inside !== 'true') return { isGit: false };
  const stash = (await git(['stash', 'create'], cwd)).trim();
  const base = stash || 'HEAD';
  const rawUntracked = await git(['ls-files', '--others', '--exclude-standard', '-z'], cwd);
  const untracked = new Map();
  for (const rel of rawUntracked.split('\0').filter(Boolean)) {
    try {
      const st = fs.statSync(path.join(cwd, rel));
      untracked.set(rel, { size: st.size, mtimeMs: st.mtimeMs });
    } catch {
      // ignore unreadable entry
    }
  }
  return { isGit: true, base, untracked };
}

// A bigger new file is data or a build result, not code to review.
const MAX_NEW_FILE_BYTES = 100 * 1024;

async function collectWorkTreeDiff(snapshot, cwd) {
  if (!snapshot || !snapshot.isGit) {
    return { diffStat: '', newFiles: [], diff: 'Not a git repository; diff unavailable.' };
  }
  const diffStat = (await git(['diff', '--stat', snapshot.base], cwd)).trim();
  let diff = await git(['diff', snapshot.base], cwd);
  const rawUntracked = await git(['ls-files', '--others', '--exclude-standard', '-z'], cwd);
  const newFiles = [];
  for (const rel of rawUntracked.split('\0').filter(Boolean)) {
    let st;
    try {
      st = fs.statSync(path.join(cwd, rel));
    } catch {
      continue;
    }
    const prev = snapshot.untracked.get(rel);
    if (!prev || prev.size !== st.size || prev.mtimeMs !== st.mtimeMs) {
      const shown = st.size <= MAX_NEW_FILE_BYTES;
      newFiles.push(`${rel} (${prev ? 'untracked, changed' : 'new'}${shown ? '' : `, ${Math.round(st.size / 1024)} KB, not shown`})`);
      if (!shown) continue;
      const fileDiff = await git(['diff', '--no-index', '--', '/dev/null', rel], cwd);
      if (fileDiff) {
        diff += (diff && !diff.endsWith('\n') ? '\n' : '') + fileDiff;
      }
    }
  }
  return { diffStat, newFiles, diff };
}

async function collectTestResult(testCommand, cwd) {
  const { code, output } = await runShellCommand(testCommand, cwd);
  return `Command: ${testCommand}\nExit code: ${code}\n--- output (tail) ---\n${capTail(output, 4000)}`;
}

// Free fallbacks: resolved lazily, only after every configured attempt failed.
// 'auto' discovers the free models available to this opencode workspace.
async function resolveFreeFallbacks(opts) {
  if (Array.isArray(opts.coderFreeFallbacks)) return opts.coderFreeFallbacks;
  try {
    const bin = process.env.OPENCODE_BIN || 'opencode';
    const { stdout } = await execFileAsync(bin, ['models'], { timeout: 30000, maxBuffer: 10 * 1024 * 1024 });
    return orderFreeFallbacks(freeModelsFromList(stdout));
  } catch {
    return [...DEFAULT_CODER_FREE_FALLBACKS];
  }
}

// Best-effort OpenCode Go monthly and weekly quota for the adaptive coder
// chain. RELAY_OPENCODE_GO_USAGE_JSON supplies raw paseo usage --json output
// instead of running the CLI (for tests). Never fails the run.
async function resolveQuota(cwd) {
  try {
    const override = process.env.RELAY_OPENCODE_GO_USAGE_JSON;
    const raw = override !== undefined && override !== null && override !== ''
      ? override
      : await paseo(['usage', '--json'], { cwd });
    return parseQuotaWindows(raw);
  } catch {
    return null;
  }
}

// Local snapshot history of monthly remainingPct, used for the 7-day burn
// rate. RELAY_USAGE_STATE_FILE overrides the default path.
function usageStateFilePath() {
  const override = process.env.RELAY_USAGE_STATE_FILE;
  if (override && override.trim()) return override;
  return path.join(os.homedir(), '.cache', 'relay', 'opencode-go-usage.json');
}

function loadUsageSnapshots(file) {
  try {
    const raw = fs.readFileSync(file, 'utf8').trim();
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed;
      if (parsed && Array.isArray(parsed.snapshots)) return parsed.snapshots;
      if (parsed && Array.isArray(parsed.history)) return parsed.history;
      return [];
    } catch {
      const out = [];
      for (const line of raw.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const parsed = JSON.parse(trimmed);
          if (Array.isArray(parsed)) out.push(...parsed);
          else if (parsed && typeof parsed === 'object') out.push(parsed);
        } catch {
          // ignore corrupt lines
        }
      }
      return out;
    }
  } catch {
    return [];
  }
}

function writeUsageSnapshots(file, snapshots) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify(snapshots, null, 2)}\n`);
  } catch {
    // best effort only
  }
}

// Persisted free-pool exhaustion and calibration. RELAY_FREE_STATE_FILE
// overrides the default path.
function freeStateFilePath() {
  const override = process.env.RELAY_FREE_STATE_FILE;
  if (override && override.trim()) return override;
  return path.join(os.homedir(), '.cache', 'relay', 'opencode-free-state.json');
}

function emptyFreeState() {
  return { exhaustedPools: {}, calibration: {} };
}

function loadFreeState(file) {
  try {
    const raw = fs.readFileSync(file, 'utf8').trim();
    if (!raw) return emptyFreeState();
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return emptyFreeState();
    return {
      ...parsed,
      exhaustedPools: parsed.exhaustedPools && typeof parsed.exhaustedPools === 'object'
        ? parsed.exhaustedPools
        : {},
      calibration: parsed.calibration && typeof parsed.calibration === 'object'
        ? parsed.calibration
        : {}
    };
  } catch {
    return emptyFreeState();
  }
}

function writeFreeState(file, state) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`);
  } catch {
    // best effort only
  }
}

function envPositiveNumber(name) {
  const raw = process.env[name];
  if (raw === undefined || raw === null || String(raw).trim() === '') return null;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : null;
}

// Bridge usage log for the Hydrogen daily soft cap since 15:00 Bangkok: BRIDGE_USAGE_LOG
// (0/off/false/no/none disables it) or usage.jsonl in the bridge's state folder.
function bridgeUsageLogPath() {
  const override = process.env.BRIDGE_USAGE_LOG;
  if (override !== undefined && override !== null && String(override).trim() !== '') {
    if (/^(0|off|false|no|none)$/i.test(String(override).trim())) return null;
    return path.resolve(String(override).trim());
  }
  return statePath('usage.jsonl');
}

function readBridgeUsageLog() {
  const file = bridgeUsageLogPath();
  if (!file) return '';
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

// Per-pool usage from `opencode stats --days 0 --models --cost --json`, used
// by the soft guard. RELAY_OPENCODE_STATS_JSON supplies raw output instead of
// running the CLI; empty or {} disables the lookup. Never fails the run.
async function resolveFreeStatsUsage() {
  try {
    const override = process.env.RELAY_OPENCODE_STATS_JSON;
    if (override !== undefined && override !== null) {
      const trimmed = String(override).trim();
      if (!trimmed || trimmed === '{}') return null;
      return parseOpencodeStatsUsage(trimmed);
    }
    const bin = process.env.OPENCODE_BIN || 'opencode';
    const { stdout } = await execFileAsync(
      bin,
      ['stats', '--days', '0', '--models', '--cost', '--json'],
      { timeout: 15000, maxBuffer: 10 * 1024 * 1024 }
    );
    return parseOpencodeStatsUsage(stdout);
  } catch {
    return null;
  }
}

// --- main flow -------------------------------------------------------------

async function main(argv) {
  // `npm --prefix <bridge> run relay` hands the prefix on to the check command,
  // where it would mean "global packages live in the bridge folder".
  if (process.env.npm_lifecycle_event === 'relay') delete process.env.npm_config_prefix;
  const envNow = process.env.RELAY_NOW_ISO ? new Date(process.env.RELAY_NOW_ISO) : null;
  const now = envNow && !Number.isNaN(envNow.getTime()) ? envNow : new Date();
  let opts;
  try {
    opts = parseArgs(argv, now);
  } catch (err) {
    console.error(err.message);
    process.exit(2);
  }
  if (opts.help) {
    console.log(USAGE);
    return 0;
  }

  const cwd = path.resolve(opts.cwd);
  activeCwd = cwd;

  if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
    console.error(`relay: --cwd does not exist or is not a directory: ${cwd}`);
    return 1;
  }

  const lock = acquireCwdLock({ cwd, title: opts.title || opts.task });
  if (!lock.acquired) {
    console.error(`relay: another coder is already running for ${cwd} (pid ${lock.pid}); do not start another coder`);
    return 3;
  }
  activeLockFile = lock.lockFile;
  try {
  // In code-only mode stdout holds the report and nothing else.
  const note = opts.codeOnly ? console.error : console.log;
  let planner = null;
  let plan;
  let planPath = null;
  let coderTitle;
  let coderPromptText;
  let workTreeSnapshot = null;

  if (opts.codeOnly) {
    plan = opts.task === '-' ? await readStdin() : opts.task;
    if (!String(plan || '').trim()) {
      console.error('relay: empty plan');
      return 2;
    }
    const titleSource = opts.title || plan.split(/\r?\n/).find((line) => line.trim()) || '';
    coderTitle = makeTitle('code', titleSource);
    coderPromptText = coderPrompt('', plan);
    workTreeSnapshot = await snapshotWorkTree(cwd);
  } else {
    const planResult = await makePlan(opts, cwd);
    if (planResult.exitCode !== undefined) return planResult.exitCode;
    ({ planner, plan, planPath } = planResult);
    coderTitle = makeTitle('code', opts.task);
    coderPromptText = coderPrompt(opts.task, plan);
  }

  // 4. Code.
  if (!opts.coderExplicit && !opts.coderFallbackExplicit) {
    let zone = 'green';
    let skipHydrogen = false;
    try {
      const resolved = await resolveQuota(cwd);
      const monthly = resolved ? resolved.monthly : null;
      const weekly = resolved ? resolved.weekly : null;
      let burnRate = null;
      if (monthly) {
        const stateFile = usageStateFilePath();
        const history = pruneSnapshots(loadUsageSnapshots(stateFile), now);
        const snapshots = history.concat([
          { at: now.toISOString(), remainingPct: monthly.remainingPct }
        ]);
        writeUsageSnapshots(stateFile, snapshots);
        burnRate = computeBurnRate(snapshots, now);
        zone = quotaZone({ quota: monthly, weekly, burnRate, now });
        const days = daysUntil(monthly.resetsAt, now);
        const usablePct = Math.max(0, monthly.remainingPct - MONTHLY_RESERVE_PCT);
        const perDay = days > 0 ? usablePct / days : null;
        skipHydrogen = zone === 'green' && perDay !== null && perDay > HYDROGEN_SKIP_PER_DAY_PCT;
        const parts = [
          `[2/4] OpenCode Go monthly quota: ${monthly.remainingPct.toFixed(1)}% remaining`,
          `${days.toFixed(2)} day(s) until reset`
        ];
        if (perDay !== null) parts.push(`${perDay.toFixed(2)}%/day`);
        parts.push(`burn rate ${burnRate === null ? 'none' : `${burnRate.toFixed(2)}%/day`}`);
        parts.push(`weekly ${weekly ? `${weekly.remainingPct.toFixed(1)}% remaining` : 'unavailable'}`);
        parts.push(`${MONTHLY_RESERVE_PCT}% monthly reserve floor kept (usable ${usablePct.toFixed(1)}%)`);
        note(`${parts.join(', ')} -> ${zone} chain${skipHydrogen ? ' (Hydrogen skipped)' : ''}`);
      } else {
        note('[2/4] OpenCode Go monthly quota unavailable; using time-based chain');
      }
    } catch (err) {
      note(`[2/4] OpenCode Go quota check failed (${err && err.message ? err.message : err}); using time-based chain`);
      zone = 'green';
      skipHydrogen = false;
    }
    const chain = coderChainForZone({ now, zone, skipHydrogen });
    opts.coder = chain.coder;
    opts.coderFallback = chain.fallbacks.length ? chain.fallbacks[0] : null;
    opts.coderFallbacks = [...chain.fallbacks];
    if (isServerPlan(plan)) {
      opts.coder = CODER_EMBER;
      opts.coderFallbacks = chain.fallbacks
        .filter((p) => p !== CODER_HYDROGEN && p !== CODER_EMBER);
      note(`[2/4] the plan works on a server; coding with ${shortModel(CODER_EMBER)}`);
    }
  }
  activeAgentId = null;

  let fallbackChain;
  if (Array.isArray(opts.coderFallbacks)) {
    fallbackChain = opts.coderFallbacks;
  } else if (opts.coderFallback) {
    fallbackChain = [opts.coderFallback];
  } else {
    fallbackChain = [];
  }

  // Explicit or default coder first, then the configured chain, then the
  // free opencode fallbacks (resolved lazily once the configured ones fail).
  const attempts = buildCoderAttempts([opts.coder, ...fallbackChain]);
  let freeResolved = false;

  let stopCodeProgress = null;
  const beginCodeProgress = (provider) => {
    if (opts.codeOnly) return;
    if (stopCodeProgress) stopCodeProgress();
    stopCodeProgress = startProgress(`[2/4] coding with ${shortModel(provider)}…`);
  };
  const endCodeProgress = () => {
    if (stopCodeProgress) {
      stopCodeProgress();
      stopCodeProgress = null;
    }
  };

  let coder = null;
  let coderProvider = null;
  let coderSeconds = 0;
  const failures = [];
  const exhaustedPools = new Set();
  let pausedAccounts = 0;
  const totalBudgetMs = opts.codeOnly ? (parseDurationMs(opts.timeout) || 14 * 60 * 1000) : null;
  const deadlineMs = totalBudgetMs ? Date.now() + totalBudgetMs : null;

  // Free pool state for this UTC day: a pool exhausted earlier today (or
  // soft-guarded from opencode stats) is skipped from the start. The state
  // file is only written after a real free usage limit error in this run.
  const freeStateFile = freeStateFilePath();
  let freeState = loadFreeState(freeStateFile);
  const statsUsage = await resolveFreeStatsUsage();
  const freeStepLimitOverride = envPositiveNumber('RELAY_FREE_STEP_LIMIT');
  const freeTokenLimitOverride = envPositiveNumber('RELAY_FREE_TOKEN_LIMIT');
  for (const pool of ['opencode', 'opencode-go']) {
    if (isPoolExhaustedToday(freeState, pool, now)) {
      exhaustedPools.add(pool);
      console.error(`[2/4] ${pool} free pool exhausted until 00:00 UTC (07:00 Bangkok); skipping its free models`);
      continue;
    }
    const guard = shouldSoftGuardPool({
      pool,
      usage: statsUsage ? statsUsage[pool] : null,
      freeState,
      stepLimitOverride: freeStepLimitOverride,
      tokenLimitOverride: freeTokenLimitOverride
    });
    if (guard.guarded) {
      exhaustedPools.add(pool);
      console.error(
        `[2/4] ${pool} free pool soft guard: ${guard.metric} ${guard.used} >= ${guard.threshold} ` +
        `(limit ${guard.limit}); skipping its free models`
      );
    }
  }

  let index = 0;
  for (;;) {
    if (index >= attempts.length) {
      if (freeResolved) break;
      freeResolved = true;
      const freeList = await resolveFreeFallbacks(opts);
      const merged = buildCoderAttempts(attempts.concat(freeList));
      const added = merged.length - attempts.length;
      attempts.length = 0;
      attempts.push(...merged);
      if (added > 0) {
        note(`[2/4] configured coders failed; trying ${added} free opencode model(s)…`);
      }
      continue;
    }
    const provider = attempts[index++];
    const pool = freePool(provider);
    const modelEntry = freeState.exhaustedModels && freeState.exhaustedModels[provider];
    // A coder the caller named is always tried, whatever was recorded earlier.
    const named = opts.coderExplicit && provider === opts.coder;
    const skipReason = named ? null : pool && exhaustedPools.has(pool)
      ? `${pool} free usage limit reached`
      : isModelExhausted(freeState, provider, now)
        ? `model exhausted${modelEntry && modelEntry.until ? ` until ${modelEntry.until}` : ''}`
        : null;
    if (skipReason) {
      console.error(`relay: skipping ${provider}: ${skipReason}`);
      failures.push({ provider, skipped: true, error: new Error(skipReason) });
      continue;
    }
    // Hydrogen soft cap: skip to Paid Go once the sent tokens since
    // 15:00 Bangkok reach the daily cap.
    if (provider === CODER_HYDROGEN && !named) {
      const usage = hydrogenUsageCycle(readBridgeUsageLog(), now);
      const limit = hydrogenSoftCapTokens(envPositiveNumber('RELAY_HYDROGEN_TOKEN_LIMIT'));
      const guard = shouldSoftGuardHydrogen({ sentTokens: usage.sentTokens, limit });
      if (guard.guarded) {
        const reason =
          `hydrogen soft cap reached: ${guard.used} sent tokens since 15:00 Bangkok >= ${guard.limit} ` +
          `(${usage.requests} requests); skipping Hydrogen to Paid Go overflow`;
        console.error(`relay: skipping ${provider}: ${reason}`);
        failures.push({ provider, skipped: true, error: new Error(reason) });
        continue;
      }
    }
    beginCodeProgress(provider);
    const attemptStarted = Date.now();
    const attemptTimeout = opts.codeOnly
      ? `${Math.max(60, Math.ceil((deadlineMs - Date.now()) / 1000))}s`
      : opts.timeout;
    try {
      coder = await runAgent({
        provider,
        mode: 'build',
        cwd,
        title: coderTitle,
        timeout: attemptTimeout,
        prompt: coderPromptText
      });
      coderProvider = provider;
      coderSeconds = Math.round((Date.now() - attemptStarted) / 1000);
      break;
    } catch (err) {
      endCodeProgress();
      if (err && err.stillRunning) {
        const runningId = err.agentId || activeAgentId || 'unknown';
        console.error(`relay: coder ${runningId} is still running (status: timeout); do not start another coder`);
        console.error(`relay: wait for it with: paseo wait ${runningId} --timeout 840`);
        return 3;
      }
      failures.push({ provider, error: err });
      console.error(`relay: coding with ${provider} failed: ${err.message}`);
      if (isFreeUsageLimitError(err.message) && pool) {
        exhaustedPools.add(pool);
        freeState = recordPoolExhausted(freeState, pool, {
          now,
          usage: statsUsage && statsUsage[pool],
          provider,
          reason: err.message
        });
        writeFreeState(freeStateFile, freeState);
      } else if (pool && isRateLimitOrQuotaError(err.message)) {
        freeState = recordModelExhausted(freeState, provider, {
          now,
          until: '1h',
          reason: err.message
        });
        writeFreeState(freeStateFile, freeState);
      }
      if (provider === CODER_HYDROGEN && isEnterpriseQuotaError(err.message)) {
        const quota = await enterpriseQuota(opts.bridge);
        const paused = quota ? Object.keys(quota.accounts || {}).length : 0;
        // One account ran out and another has quota left: a new agent goes
        // there. Every round needs one more paused account, so this ends.
        if (quota && !quota.blockedUntil && paused > pausedAccounts) {
          pausedAccounts = paused;
          index--;
          note(`[2/4] retrying coding with ${shortModel(provider)} on the next account…`);
          continue;
        }
        freeState = recordModelExhausted(freeState, provider, {
          now,
          until: (quota && quota.blockedUntil) || nextUtcMidnight(now),
          reason: err.message
        });
        writeFreeState(freeStateFile, freeState);
      }
      if (index < attempts.length) {
        const next = attempts[index];
        note(`[2/4] retrying coding with fallback ${shortModel(next)} (${next})…`);
      }
    }
  }
  endCodeProgress();
  if (!coder) {
    console.error(
      `relay: coding failed (${failures.map((f) => `${f.provider}: ${f.error.message}`).join('; ')})`
    );
    return 1;
  }
  if (opts.codeOnly) {
    let check = null;
    if (opts.testCommand) {
      const res = await runShellCommand(opts.testCommand, cwd, 4 * 60 * 1000);
      check = { command: opts.testCommand, code: res.code, output: res.output };
    }
    let summary = '';
    try {
      summary = stripMarkers(await agentAssistantText(coder.id, cwd));
    } catch {
      summary = '';
    }
    const { diffStat, newFiles, diff } = await collectWorkTreeDiff(workTreeSnapshot, cwd);
    console.log(codeReport({
      provider: coderProvider,
      agentId: coder.id,
      seconds: coderSeconds,
      diffStat,
      newFiles,
      check,
      summary,
      diff
    }));
    return check && check.code !== 0 ? 1 : 0;
  }
  console.log(`[2/4] coder agent: ${coder.id}`);

  // 5. Review (optional).
  let verdict = null;
  if (opts.review) {
    for (let round = 1; round <= opts.rounds; round++) {
      console.log(`[3/4] reviewing (round ${round}/${opts.rounds}) with ${shortModel(opts.planner)}…`);
      const diffStat = await git(['diff', '--stat'], cwd);
      const diff = await git(['diff'], cwd);
      let testResult = null;
      if (opts.testCommand) {
        console.log(`[3/4] running test command: ${opts.testCommand}`);
        testResult = await collectTestResult(opts.testCommand, cwd);
      }
      const prompt = reviewPrompt({
        task: opts.task,
        plan,
        diffStat: capHead(diffStat, 40000),
        diff: capHead(diff, 40000),
        testResult
      });
      let reply;
      try {
        reply = await sendAndCollect(planner.id, prompt, cwd);
      } catch (err) {
        console.error(`relay: review failed: ${err.message}`);
        return 1;
      }
      const parsed = parseVerdict(reply);
      verdict = parsed.verdict;
      if (!verdict) {
        console.error(`relay: planner ${planner.id} gave no APPROVED/CHANGES verdict in round ${round}. Logs: paseo logs ${planner.id}`);
        await printSummary({ plannerId: planner.id, coderId: coder.id, verdict: null, planPath, cwd, note: 'no verdict parsed' });
        return 1;
      }
      console.log(`[3/4] verdict (round ${round}): ${verdict}`);
      if (verdict === 'APPROVED') break;
      // CHANGES
      if (round >= opts.rounds) break;
      const fixes = parsed.plan || reply;
      console.log(`[3/4] sending fixes to coder ${coder.id}…`);
      try {
        await sendAndCollect(coder.id, coderFixPrompt(fixes), cwd);
      } catch (err) {
        console.error(`relay: sending fixes to the coder failed: ${err.message}`);
        return 1;
      }
    }
  }

  // 6. Summary.
  await printSummary({ plannerId: planner.id, coderId: coder.id, verdict, planPath, cwd });
  if (opts.review && verdict !== 'APPROVED') return 1;
  return 0;
  } finally {
    releaseCwdLock(activeLockFile);
    activeLockFile = null;
  }
}

async function makePlan(opts, cwd) {
  // 1. Preflight: a gemini-bridge planner needs the bridge + an Enterprise tab.
  if (isGeminiBridgeProvider(opts.planner)) {
    console.log(`[preflight] checking bridge at ${bridgeStatusUrl(opts.bridge)}…`);
    try {
      await checkBridge(opts.bridge);
    } catch (err) {
      console.error(`relay: ${err.message}`);
      return { exitCode: 1 };
    }
    console.log('[preflight] bridge up, Gemini Enterprise tab connected');
  }

  // 2. Plan.
  const stopPlanProgress = startProgress(`[1/4] planning with ${shortModel(opts.planner)}…`);
  activeAgentId = null;
  let planner;
  try {
    planner = await runAgent({
      provider: opts.planner,
      mode: 'plan',
      cwd,
      title: makeTitle('plan', opts.task),
      timeout: opts.timeout,
      prompt: plannerPrompt(opts.task)
    });
  } catch (err) {
    stopPlanProgress();
    console.error(`relay: planning failed: ${err.message}`);
    return { exitCode: 1 };
  }
  stopPlanProgress();
  console.log(`[1/4] planner agent: ${planner.id}`);

  let assistantText;
  try {
    assistantText = await agentAssistantText(planner.id, cwd);
  } catch (err) {
    console.error(`relay: could not read planner logs (${planner.id}): ${err.message}`);
    return { exitCode: 1 };
  }
  let plan = extractPlan(assistantText);
  if (!plan) {
    console.error(`relay: planner ${planner.id} produced no plan (empty assistant reply). Logs: paseo logs ${planner.id}`);
    return { exitCode: 1 };
  }

  // 3. Save + show.
  ensureGitignore(cwd);
  const plansDir = path.join(cwd, '.bridge', 'plans');
  fs.mkdirSync(plansDir, { recursive: true });
  const planPath = path.join(plansDir, `${formatTimestamp()}.md`);
  const writePlanFile = (currentPlan) =>
    fs.writeFileSync(planPath, planFileContent({ task: opts.task, plannerId: planner.id, plan: currentPlan }));
  writePlanFile(plan);

  console.log(`\n--- plan (${planPath}) ---\n${plan}\n--- end plan ---`);
  console.log(`Plan saved to ${planPath}`);

  if (opts.planOnly) {
    await printSummary({ plannerId: planner.id, coderId: null, verdict: null, planPath, cwd, note: 'plan only (coder not called)' });
    return { exitCode: 0 };
  }

  if (!opts.yes) {
    for (;;) {
      const answer = await ask('Send this plan to the coder? [y/N/e] ');
      const choice = answer.toLowerCase();
      if (choice === 'y' || choice === 'yes') break;
      if (choice === 'e') {
        try {
          await openEditor(planPath);
        } catch (err) {
          console.error(`relay: editor failed: ${err.message}`);
          continue;
        }
        const edited = extractPlanFromFile(fs.readFileSync(planPath, 'utf8'));
        if (!edited) {
          console.error('relay: edited plan is empty; keeping the previous plan text');
          writePlanFile(plan);
        } else {
          plan = edited;
          writePlanFile(plan);
        }
        console.log(`\n--- edited plan ---\n${plan}\n--- end plan ---`);
        continue;
      }
      console.log('Not sent. Plan kept at ' + planPath);
      await printSummary({ plannerId: planner.id, coderId: null, verdict: null, planPath, cwd, note: 'coder not called (declined)' });
      return { exitCode: 0 };
    }
  }

  return { planner, plan, planPath };
}

async function printSummary({ plannerId, coderId, verdict, planPath, cwd, note }) {
  console.log(`[4/4] summary`);
  if (plannerId) console.log(`  planner agent: ${plannerId}`);
  if (coderId) console.log(`  coder agent:   ${coderId}`);
  if (verdict) console.log(`  verdict:       ${verdict}`);
  if (note) console.log(`  note:          ${note}`);
  console.log(`  plan:          ${planPath}`);
  const status = await git(['status', '--short'], cwd);
  console.log(`  changed files (git status --short):`);
  console.log(status.trim() ? status.trimEnd().split('\n').map((l) => `    ${l}`).join('\n') : '    (none)');
  console.log(`  inspect with:`);
  if (plannerId) console.log(`    paseo logs ${plannerId}    paseo attach ${plannerId}`);
  if (coderId) console.log(`    paseo logs ${coderId}    paseo attach ${coderId}`);
}

if (require.main === module) {
  main(process.argv.slice(2))
    .then((code) => process.exit(code || 0))
    .catch((err) => {
      console.error(`relay: ${err && err.message ? err.message : err}`);
      process.exit(1);
    });
}

module.exports = { main };
