'use strict';

/** Reading request bodies: one reader for the API, uploads and the control panel. */

const MB = 1024 * 1024;

function httpError(status, code, message) {
  return Object.assign(new Error(message), { status, code });
}

/** The whole body as a Buffer. Past `limit` it fails with 413; the rest is read and dropped, so the answer arrives. */
function readBody(req, limit = 100 * MB) {
  return new Promise((resolve, reject) => {
    let chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size <= limit) {
        chunks.push(chunk);
      } else {
        chunks = [];
        reject(httpError(413, 'request_too_large', `Request body is larger than ${Math.round(limit / MB)} MB`));
      }
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/** The body as a JSON object ({} when empty); anything else fails with 400. */
async function readJson(req, limit) {
  const text = (await readBody(req, limit)).toString('utf8');
  let value;
  try {
    value = JSON.parse(text || '{}');
  } catch (err) {
    throw httpError(400, 'invalid_json', `Invalid JSON body: ${err.message}`);
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw httpError(400, 'invalid_json', 'Invalid JSON body: expected an object');
  return value;
}

module.exports = { MB, readBody, readJson };
