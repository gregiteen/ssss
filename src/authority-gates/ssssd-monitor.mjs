/**
 * Gate 6: Unix-Socket Reference Monitor (ssssd) & Fixture Virtualization.
 *
 * Isolates the Markdown vault behind a local Unix-domain socket broker with
 * strict 0700 directory permissions, NDJSON request/response framing, fail-closed
 * capability authorization, and NOOP_SINK fixture virtualization so evolutionary
 * discovery workers never leak external alerts or live side effects.
 */

import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import crypto from 'node:crypto';

export const NOOP_SINK = Object.freeze({
  name: 'NOOP_SINK',
  virtualized: true,
  deliver(envelope) {
    return {
      delivered: false,
      virtualized: true,
      sink: 'NOOP_SINK',
      capturedId: envelope?.id || null,
    };
  },
});

function timingSafeTokenEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Start a fail-closed Unix-socket reference monitor (ssssd).
 *
 * @param {object} options
 * @param {string} options.socketPath
 * @param {string} options.authToken - required capability bearer token
 * @param {Set<string> | string[]} options.allowedVerbs - fixed primitive verb envelope L_0
 * @param {boolean} [options.fixtureMode=false] - routes all external egress to NOOP_SINK
 * @param {(req: object, ctx: { sink: object }) => Promise<any> | any} options.handler
 * @returns {Promise<{ socketPath: string, close: () => Promise<void>, virtualizedLog: Array<object> }>}
 */
export async function startSsssdMonitor({
  socketPath,
  authToken,
  allowedVerbs,
  fixtureMode = false,
  handler,
}) {
  if (typeof socketPath !== 'string' || !socketPath.trim()) {
    throw new TypeError('socketPath must be a non-empty string');
  }
  if (typeof authToken !== 'string' || authToken.length < 16) {
    throw new TypeError('authToken must be a string of at least 16 characters');
  }
  if (typeof handler !== 'function') {
    throw new TypeError('handler must be a function');
  }

  const verbSet = allowedVerbs instanceof Set ? allowedVerbs : new Set(allowedVerbs || []);
  const dir = path.dirname(socketPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  if (fs.existsSync(socketPath)) {
    fs.unlinkSync(socketPath);
  }

  const virtualizedLog = [];
  const sink = fixtureMode
    ? {
        name: NOOP_SINK.name,
        virtualized: true,
        deliver(envelope) {
          const record = NOOP_SINK.deliver(envelope);
          virtualizedLog.push({ envelope, record });
          return record;
        },
      }
    : null;

  const server = net.createServer((socket) => {
    let buffer = '';
    socket.setEncoding('utf8');

    socket.on('data', async (chunk) => {
      buffer += chunk;
      let nlIndex;
      while ((nlIndex = buffer.indexOf('\n')) !== -1) {
        const rawLine = buffer.slice(0, nlIndex).trim();
        buffer = buffer.slice(nlIndex + 1);
        if (!rawLine) continue;

        let req;
        try {
          req = JSON.parse(rawLine);
        } catch {
          socket.write(`${JSON.stringify({ ok: false, code: 'MALFORMED_FRAME' })}\n`);
          continue;
        }

        // Fail-closed authorization check
        if (!req || typeof req !== 'object' || !timingSafeTokenEqual(req.token, authToken)) {
          socket.write(`${JSON.stringify({ ok: false, code: 'UNAUTHORIZED' })}\n`);
          continue;
        }

        if (typeof req.verb !== 'string' || !verbSet.has(req.verb)) {
          socket.write(`${JSON.stringify({ ok: false, code: 'VERB_OUTSIDE_ENVELOPE', verb: req.verb })}\n`);
          continue;
        }

        try {
          const data = await handler(req, { sink, fixtureMode });
          socket.write(`${JSON.stringify({ ok: true, code: 'OK', fixtureMode, data })}\n`);
        } catch (err) {
          socket.write(`${JSON.stringify({ ok: false, code: 'HANDLER_ERROR', message: err.message })}\n`);
        }
      }
    });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => {
      fs.chmodSync(socketPath, 0o600);
      resolve();
    });
  });

  return {
    socketPath,
    virtualizedLog,
    async close() {
      await new Promise((resolve) => server.close(resolve));
      if (fs.existsSync(socketPath)) {
        fs.unlinkSync(socketPath);
      }
    },
  };
}

/**
 * Send a single NDJSON-framed request to an ssssd Unix-socket monitor.
 */
export function sendSsssdRequest(socketPath, payload) {
  return new Promise((resolve, reject) => {
    const client = net.createConnection(socketPath);
    let buffer = '';
    client.setEncoding('utf8');

    client.on('connect', () => {
      client.write(`${JSON.stringify(payload)}\n`);
    });

    client.on('data', (chunk) => {
      buffer += chunk;
      const nl = buffer.indexOf('\n');
      if (nl !== -1) {
        const line = buffer.slice(0, nl);
        client.end();
        try {
          resolve(JSON.parse(line));
        } catch (err) {
          reject(err);
        }
      }
    });

    client.on('error', reject);
  });
}
