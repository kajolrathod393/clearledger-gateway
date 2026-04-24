'use strict';
/**
 * Mock B2B Partner Server
 * ─────────────────────────────────────────────────────────────────────
 * Runs as a SEPARATE process on port 4000.
 * Start with:  node mock-partner/server.js
 *
 * POST /partner/payments   → accepts, returns PROCESSING, fires callback after 2 s
 * GET  /partner/payments/:ref → polling (optional, for debugging)
 * GET  /health
 *
 * ── Deterministic outcome rules ─────────────────────────────────────
 *   forceFail: true in body                          → FAILED
 *   amount ending in 00  (e.g. 500, 1000, 5000)     → FAILED
 *   everything else                                  → COMPLETED after 2 s
 */

const http = require('http');

/** In-memory store — fine for a mock */
const store = new Map(); // idempotencyKey → record

function json(res, statusCode, body) {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, { 'Content-Type': 'application/json' });
  res.end(payload);
}

function log(event, data) {
  process.stdout.write(JSON.stringify({ ts: new Date().toISOString(), event, ...data }) + '\n');
}

async function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      try { resolve(JSON.parse(raw || '{}')); }
      catch { resolve({}); }
    });
    req.on('error', reject);
  });
}

async function postCallback(url, body) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const parsed  = new URL(url);
    const options = {
      hostname: parsed.hostname,
      port:     parsed.port || 80,
      path:     parsed.pathname + parsed.search,
      method:   'POST',
      headers:  { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
    };
    const req = http.request(options, (res) => {
      res.resume();
      res.on('end', resolve);
    });
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

const server = http.createServer(async (req, res) => {
  const url = req.url ?? '/';

  // ── Health ──────────────────────────────────────────────────────────
  if (req.method === 'GET' && url === '/health') {
    return json(res, 200, { status: 'ok' });
  }

  // ── POST /partner/payments ──────────────────────────────────────────
  if (req.method === 'POST' && url === '/partner/payments') {
    const body = await readBody(req);
    const { idempotencyKey, amount, currency, callbackUrl, forceFail } = body;

    if (!idempotencyKey || !amount || !currency) {
      return json(res, 400, { error: 'idempotencyKey, amount, currency are required' });
    }

    // Idempotency — same key returns same reference
    if (store.has(idempotencyKey)) {
      const existing = store.get(idempotencyKey);
      log('payment.idempotent_hit', { idempotencyKey, reference: existing.reference });
      return json(res, 200, { reference: existing.reference, status: existing.status, idempotent: true });
    }

    // Outcome determination
    const shouldFail = forceFail === true || Number(amount) % 100 === 0;
    const reference  = `ptnr_${idempotencyKey.replace(/-/g, '').slice(-12)}`;

    store.set(idempotencyKey, { reference, status: 'PROCESSING', callbackUrl });
    log('payment.accepted', { idempotencyKey, reference, amount, currency, shouldFail });

    // Ack immediately
    json(res, 202, { reference, status: 'PROCESSING' });

    // Fire async callback after 2 s
    setTimeout(async () => {
      const finalStatus = shouldFail ? 'FAILED' : 'COMPLETED';
      store.get(idempotencyKey).status = finalStatus;

      if (!callbackUrl) return;

      const eventId  = `evt_${Date.now()}`;
      const cbPayload = {
        partnerReference: reference,
        status:           finalStatus,
        eventId,
        settledAt:        new Date().toISOString(),
        ...(shouldFail ? { failureReason: 'Simulated failure' } : {}),
      };

      try {
        await postCallback(callbackUrl, cbPayload);
        log('callback.sent', { reference, finalStatus, eventId });
      } catch (err) {
        log('callback.error', { reference, error: err.message });
      }
    }, 2000);

    return; // already sent response
  }

  // ── GET /partner/payments/:ref (polling) ────────────────────────────
  if (req.method === 'GET' && url.startsWith('/partner/payments/')) {
    const ref    = url.split('/').pop();
    const record = [...store.values()].find((r) => r.reference === ref);
    if (!record) return json(res, 404, { error: 'Not found' });
    return json(res, 200, record);
  }

  json(res, 404, { error: 'Not found' });
});

const PORT = Number(process.env.PARTNER_PORT ?? 4000);
server.listen(PORT, () => {
  process.stdout.write(JSON.stringify({
    ts: new Date().toISOString(),
    event: 'server.started',
    port: PORT,
    note: 'Amounts ending in 00 (e.g. 1000, 5000) → FAILED; all others → COMPLETED after 2s',
  }) + '\n');
});
