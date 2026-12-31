'use strict';

/**
 * Who may talk to the bridge. It has no password, so there are two modes:
 *
 *   BRIDGE_HOST=127.0.0.1  (default) only programs on this machine
 *   BRIDGE_HOST=0.0.0.0    every IP address that can reach this machine
 *
 * In both modes a web page of another site is refused, and only a caller on
 * this machine may name local files or act as a webchat tab.
 */

const WEBCHAT_HOST_RE =
  /^(?:gemini\.google\.com|(?:[\w-]+\.)*vertexaisearch\.cloud\.google(?:\.com)?|chatgpt\.com|chat\.openai\.com|claude\.ai|de\.aipass\.net)$/;

function isLoopbackAddress(address) {
  return /^(?:(?:::ffff:)?127\.\d+\.\d+\.\d+|::1)$/i.test(String(address || ''));
}

function isLoopbackName(name) {
  return name === 'localhost' || String(name).endsWith('.localhost') || isLoopbackAddress(name);
}

function parseUrl(value) {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

/** The host name in a Host header, without port and brackets; '' when there is none. */
function hostnameOf(req) {
  const url = parseUrl(`http://${req.headers.host || ''}`);
  return url ? url.hostname.replace(/^\[|\]$/g, '') : '';
}

/** A caller on this machine. A tunnel or proxy running here passes on its own host name, so it is not one. */
function isLocalRequest(req) {
  const name = hostnameOf(req);
  return isLoopbackAddress(req.socket && req.socket.remoteAddress) && (!name || isLoopbackName(name));
}

/**
 * Why this request must be refused, or null. `webchat` also lets the pages in
 * that the extension's content script connects from.
 */
function refusal(req, { localOnly = true, webchat = false } = {}) {
  const name = hostnameOf(req);
  // A site can point its own name at 127.0.0.1 to look like this machine.
  if (localOnly && name && !isLoopbackName(name) && name !== 'host.docker.internal') {
    return `This bridge answers only as localhost, not as "${name}". Set BRIDGE_HOST=0.0.0.0 to accept every address.`;
  }
  const origin = req.headers.origin;
  if (!origin) return null; // not a web page
  const page = parseUrl(origin);
  // App and extension pages (chrome-extension:, app:, vscode-webview:): no site can claim to be one.
  if (page && !/^https?:$/.test(page.protocol)) return null;
  if (page && isLoopbackName(page.hostname.replace(/^\[|\]$/g, ''))) return null;
  if (page && page.host === req.headers.host) return null; // the bridge's own control panel
  if (page && webchat && page.protocol === 'https:' && WEBCHAT_HOST_RE.test(page.hostname)) return null;
  return `Web pages of ${origin} may not use this bridge.`;
}

module.exports = { isLoopbackName, isLocalRequest, refusal };
