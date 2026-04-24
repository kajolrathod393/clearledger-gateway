/**
 * Tests — ledger correctness + state machine + callback idempotency
 *
 * Run:  npm test
 *
 * Requires a running PostgreSQL instance.
 * Set TEST_DB_NAME (default: payments_test) or point DATABASE_URL at a test DB.
 */
import knex, { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import * as dotenv from 'dotenv';
dotenv.config();

// ── State machine (pure — no DB needed) ──────────────────────────────
import { PaymentStatus, assertTransition, isTerminal } from '../src/modules/payments/payment.types';

describe('PaymentStatus state machine', () => {
  it('allows CREATED → PROCESSING', () => {
    expect(() => assertTransition(PaymentStatus.CREATED, PaymentStatus.PROCESSING)).not.toThrow();
  });
  it('allows CREATED → FAILED', () => {
    expect(() => assertTransition(PaymentStatus.CREATED, PaymentStatus.FAILED)).not.toThrow();
  });
  it('allows PROCESSING → SUCCESS', () => {
    expect(() => assertTransition(PaymentStatus.PROCESSING, PaymentStatus.SUCCESS)).not.toThrow();
  });
  it('allows SUCCESS → SETTLED', () => {
    expect(() => assertTransition(PaymentStatus.SUCCESS, PaymentStatus.SETTLED)).not.toThrow();
  });
  it('blocks CREATED → SUCCESS (skips PROCESSING)', () => {
    expect(() => assertTransition(PaymentStatus.CREATED, PaymentStatus.SUCCESS)).toThrow();
  });
  it('blocks CREATED → SETTLED', () => {
    expect(() => assertTransition(PaymentStatus.CREATED, PaymentStatus.SETTLED)).toThrow();
  });
  it('blocks FAILED → anything', () => {
    expect(() => assertTransition(PaymentStatus.FAILED, PaymentStatus.PROCESSING)).toThrow();
  });
  it('blocks SETTLED → anything', () => {
    expect(() => assertTransition(PaymentStatus.SETTLED, PaymentStatus.FAILED)).toThrow();
  });
  it('marks FAILED and SETTLED as terminal', () => {
    expect(isTerminal(PaymentStatus.FAILED)).toBe(true);
    expect(isTerminal(PaymentStatus.SETTLED)).toBe(true);
    expect(isTerminal(PaymentStatus.PROCESSING)).toBe(false);
  });
});

// ── DB-backed tests ───────────────────────────────────────────────────
let db: Knex;

beforeAll(async () => {
  db = knex({
    client: 'pg',
    connection: process.env.DATABASE_URL ?? {
      host:     process.env.DB_HOST     ?? 'localhost',
      port:     Number(process.env.DB_PORT ?? 5432),
      user:     process.env.DB_USER     ?? 'postgres',
      password: process.env.DB_PASSWORD ?? 'postgres',
      database: (process.env.DB_NAME    ?? 'payments') + '_test',
    },
    migrations: { directory: './migrations', extension: 'ts', tableName: 'knex_migrations' },
  });
  await db.migrate.latest();
});

afterAll(async () => {
  await db.migrate.rollback();
  await db.destroy();
});

// ── Helpers ───────────────────────────────────────────────────────────
async function seedPaymentOrder(db: Knex, overrides: Partial<Record<string, unknown>> = {}) {
  const id = uuidv4();
  await db('payment_orders').insert({
    id,
    merchant_id:      'merchant_001',
    idempotency_key:  `key-${id}`,
    amount:           5000,
    currency:         'INR',
    status:           'CREATED',
    created_at:       new Date(),
    updated_at:       new Date(),
    ...overrides,
  });
  return id;
}

async function getNet(db: Knex, paymentOrderId: string): Promise<number> {
  const row = await db('ledger_entries')
    .where({ payment_order_id: paymentOrderId })
    .first(
      db.raw("SUM(CASE WHEN direction='debit' THEN amount ELSE -amount END) AS net") as unknown as string,
    );
  return Number((row as Record<string, string>)?.net ?? 0);
}

// ── Ledger tests ──────────────────────────────────────────────────────
describe('LedgerService — double-entry integrity', () => {
  const { LedgerService } = require('../src/modules/ledger/ledger.service');

  it('postPayInInitiated: net = 0 (debit = credit)', async () => {
    const id = await seedPaymentOrder(db);
    await db.transaction(async (trx) => {
      const svc = new LedgerService();
      await svc.postPayInInitiated(trx, { paymentOrderId: id, merchantId: 'merchant_001', amount: 5000, currency: 'INR' });
    });
    expect(await getNet(db, id)).toBe(0);
  });

  it('postPayInInitiated + postPayInSuccess: net = 0', async () => {
    const id = await seedPaymentOrder(db);
    await db.transaction(async (trx) => {
      const svc = new LedgerService();
      await svc.postPayInInitiated(trx, { paymentOrderId: id, merchantId: 'merchant_001', amount: 5000, currency: 'INR' });
      await svc.postPayInSuccess(trx,   { paymentOrderId: id, merchantId: 'merchant_001', amount: 5000, currency: 'INR' });
    });
    expect(await getNet(db, id)).toBe(0);
  });

  it('postPayInInitiated + postPayInFailed (reversal): net = 0', async () => {
    const id = await seedPaymentOrder(db);
    await db.transaction(async (trx) => {
      const svc = new LedgerService();
      await svc.postPayInInitiated(trx, { paymentOrderId: id, merchantId: 'merchant_001', amount: 5000, currency: 'INR' });
      await svc.postPayInFailed(trx,    { paymentOrderId: id, merchantId: 'merchant_001', amount: 5000, currency: 'INR' });
    });
    expect(await getNet(db, id)).toBe(0);
  });

  it('commission amount rounds correctly for 5000 INR at 1.5%', () => {
    const amount = 5000;
    const fee    = Math.round(amount * 0.015);
    expect(fee).toBe(75);
    expect(amount - fee).toBe(4925);
  });
});

// ── Callback idempotency test ─────────────────────────────────────────
describe('Callback idempotency — no duplicate ledger entries', () => {
  it('second COMPLETED callback for the same payment creates no new ledger rows', async () => {
    const id  = await seedPaymentOrder(db, { status: 'PROCESSING', partner_reference: `ptnr_idem_${uuidv4().slice(0,8)}` });
    const row = await db('payment_orders').where({ id }).first();
    const ref = row.partner_reference as string;

    const { PaymentService }    = require('../src/modules/payments/payment.service');
    const { PaymentRepository } = require('../src/modules/payments/payment.repository');
    const { LedgerService }     = require('../src/modules/ledger/ledger.service');

    // Stub partner — we don't want HTTP calls in tests
    const partnerStub = { sendPayment: async () => ({ reference: ref, status: 'PROCESSING' }) };
    const svc = new PaymentService(new PaymentRepository(), new LedgerService(), partnerStub);

    // First callback → settles
    await svc.handleCallback({ partnerReference: ref, status: 'COMPLETED', eventId: 'evt_001', rawBody: {} });
    const countAfterFirst = await db('ledger_entries').where({ payment_order_id: id }).count('id as n').first();

    // Second callback (duplicate eventId) → must be no-op
    await svc.handleCallback({ partnerReference: ref, status: 'COMPLETED', eventId: 'evt_001', rawBody: {} });
    const countAfterSecond = await db('ledger_entries').where({ payment_order_id: id }).count('id as n').first();

    expect(Number(countAfterSecond?.n)).toBe(Number(countAfterFirst?.n));
  });

  it('callback on already-terminal payment (FAILED) is silently ignored', async () => {
    const id  = await seedPaymentOrder(db, { status: 'FAILED', partner_reference: `ptnr_term_${uuidv4().slice(0,8)}` });
    const ref = (await db('payment_orders').where({ id }).first()).partner_reference as string;

    const { PaymentService }    = require('../src/modules/payments/payment.service');
    const { PaymentRepository } = require('../src/modules/payments/payment.repository');
    const { LedgerService }     = require('../src/modules/ledger/ledger.service');
    const stub = { sendPayment: async () => ({ reference: ref, status: 'PROCESSING' }) };
    const svc  = new PaymentService(new PaymentRepository(), new LedgerService(), stub);

    // Should not throw and should not change status
    await svc.handleCallback({ partnerReference: ref, status: 'COMPLETED', rawBody: {} });
    const updated = await db('payment_orders').where({ id }).first();
    expect(updated.status).toBe('FAILED'); // unchanged
  });
});

