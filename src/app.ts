import express from 'express';
import path from 'path';
import { logger } from './utils/logger';

// ── Modules ──────────────────────────────────────────────────────────
import { MockPartnerAdapter }  from './modules/partner/mock.adapter';
import { LedgerService }       from './modules/ledger/ledger.service';
import { PaymentRepository }   from './modules/payments/payment.repository';
import { PaymentService }      from './modules/payments/payment.service';
import { PaymentController }   from './modules/payments/payment.controller';
import { PartnerController }   from './modules/partner/partner.controller';
import { paymentRoutes }       from './modules/payments/payment.routes';
import { partnerRoutes }       from './modules/partner/partner.routes';

// ── Middleware ───────────────────────────────────────────────────────
import { apiKeyAuth }          from './middleware/auth';
import { errorHandler, notFound } from './middleware/errorHandler';

// ── Dependency injection (manual — no DI container needed at this scale)
const partnerAdapter   = new MockPartnerAdapter();
const ledgerService    = new LedgerService();
const paymentRepo      = new PaymentRepository();
const paymentService   = new PaymentService(paymentRepo, ledgerService, partnerAdapter);
const paymentCtrl      = new PaymentController(paymentService);
const partnerCtrl      = new PartnerController(paymentService);

export function createApp(): express.Application {
  const app = express();

  // ── Parsers ─────────────────────────────────────────────────────────
  app.use(express.json({ limit: '1mb' }));
  app.use(express.urlencoded({ extended: false }));

  // ── CORS (open for demo; lock to merchant origins in production) ────
  app.use((_req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-API-Key, Idempotency-Key, X-Mock-Outcome');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    if (_req.method === 'OPTIONS') { res.sendStatus(204); return; }
    next();
  });

  // ── Request logging ──────────────────────────────────────────────────
  app.use((req, _res, next) => {
    logger.info('http', 'request', { method: req.method, path: req.path });
    next();
  });

  // ── Static dashboard ─────────────────────────────────────────────────
  app.use(express.static(path.join(__dirname, 'public')));

  // ── Health ────────────────────────────────────────────────────────────
  app.get('/health', (_req, res) =>
    res.json({ status: 'ok', ts: new Date().toISOString() }),
  );

  // ── API routes ────────────────────────────────────────────────────────
  app.use('/v1/payments', apiKeyAuth, paymentRoutes(paymentCtrl));
  app.use('/v1/partner',             partnerRoutes(partnerCtrl));   // no merchant auth — internal

  // ── Ledger endpoint (bonus — GET /v1/payments/:id/ledger) ────────────
  app.get('/v1/payments/:id/ledger', apiKeyAuth, async (req, res, next) => {
    try {
      const [entries, balance] = await Promise.all([
        ledgerService.getEntriesForPayment(req.params.id),
        ledgerService.verifyBalance(req.params.id),
      ]);
      res.json({ entries, balance });
    } catch (err) { next(err); }
  });

  // ── 404 + global error ────────────────────────────────────────────────
  app.use(notFound);
  app.use(errorHandler);

  return app;
}
