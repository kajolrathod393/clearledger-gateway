import { v4 as uuidv4 } from 'uuid';
import db from '../../config/database';
import { logger } from '../../utils/logger';
import {
  CreatePaymentDto,
  PaymentOrder,
  PaymentStatus,
  assertTransition,
  isTerminal,
} from './payment.types';
import { PaymentRepository } from './payment.repository';
import { LedgerService } from '../ledger/ledger.service';
import { PartnerAdapter } from '../partner/adapter.interface';

export class PaymentService {
  constructor(
    private readonly repo: PaymentRepository,
    private readonly ledger: LedgerService,
    private readonly partner: PartnerAdapter,
  ) {}

  // ─────────────────────────────────────────────────────────────────
  // CREATE
  // Idempotent: same (merchantId + Idempotency-Key) → same response.
  // ─────────────────────────────────────────────────────────────────
  async createPayment(
    merchantId: string,
    idempotencyKey: string,
    dto: CreatePaymentDto,
    forceFail = false,
  ): Promise<PaymentOrder> {
    // Fast-path: already exists
    const existing = await this.repo.findByIdempotencyKey(merchantId, idempotencyKey);
    if (existing) {
      logger.info('payments', 'payment.idempotent_hit', { id: existing.id, idempotencyKey });
      return existing;
    }

    const id = uuidv4();
    const attemptId = uuidv4();

    // Insert payment + first attempt in a single transaction
    await db.transaction(async (trx) => {
      await this.repo.insert(trx, {
        id,
        merchantId,
        idempotencyKey,
        amount:   dto.amount,
        currency: dto.currency ?? 'INR',
        status:   PaymentStatus.CREATED,
        metadata: dto.metadata,
      });

      await this.repo.insertAttempt(trx, {
        id:             attemptId,
        paymentOrderId: id,
        attemptNumber:  1,
        idempotencyKey,
        status:         'INITIATED',
        requestPayload: { amount: dto.amount, currency: dto.currency ?? 'INR' },
      });
    });

    logger.info('payments', 'payment.created', { id, merchantId, amount: dto.amount });

    // Kick off processing (fire-and-forget; errors logged, do not crash the request)
    this.processPayment(id, attemptId, forceFail).catch((err: Error) =>
      logger.error('payments', 'payment.process_unhandled', err, { id }),
    );

    return (await this.repo.findById(id))!;
  }

  // ─────────────────────────────────────────────────────────────────
  // PROCESS — CREATED → PROCESSING → submit to partner
  // ─────────────────────────────────────────────────────────────────
  private async processPayment(paymentId: string, attemptId: string, forceFail: boolean): Promise<void> {
    const start = Date.now();

    await db.transaction(async (trx) => {
      const locked = await this.repo.lockForUpdate(trx, paymentId);
      if (!locked) throw new Error(`Payment ${paymentId} not found during processing`);

      assertTransition(locked.status, PaymentStatus.PROCESSING);

      await this.repo.updateStatus(trx, paymentId, PaymentStatus.PROCESSING);

      // Post preliminary ledger entries (PLATFORM_CLEARING ↔ MERCHANT_PAYABLE)
      await this.ledger.postPayInInitiated(trx, {
        paymentOrderId: paymentId,
        merchantId:     locked.merchantId,
        amount:         locked.amount,
        currency:       locked.currency,
      });
    });

    logger.info('payments', 'payment.status_changed', {
      id: paymentId, from: PaymentStatus.CREATED, to: PaymentStatus.PROCESSING,
    });

    // ── Submit to partner (outside DB transaction) ─────────────────
    const callbackUrl = `${process.env.GATEWAY_BASE_URL ?? 'http://localhost:3000'}/v1/partner/callback`;
    let partnerRef: string;
    let httpStatus: number | undefined;

    try {
      const result = await this.partner.sendPayment({
        idempotencyKey: paymentId,
        amount:         (await this.repo.findById(paymentId))!.amount,
        currency:       (await this.repo.findById(paymentId))!.currency,
        callbackUrl,
        forceFail,
      });
      partnerRef = result.reference;
      httpStatus = 202;

      await db('payment_orders').where({ id: paymentId }).update({
        partner_reference: partnerRef,
        partner_status:    result.status,
        updated_at:        new Date(),
      });

      await db('payment_attempts').where({ id: attemptId }).update({
        status:            'SUBMITTED',
        partner_reference: partnerRef,
        response_payload:  JSON.stringify(result),
        http_status:       httpStatus,
        duration_ms:       Date.now() - start,
        updated_at:        new Date(),
      });

      logger.info('payments', 'payment.submitted', { id: paymentId, partnerRef });
    } catch (err) {
      await db('payment_attempts').where({ id: attemptId }).update({
        status:        'FAILED',
        error_message: (err as Error).message,
        duration_ms:   Date.now() - start,
        updated_at:    new Date(),
      });
      await this.failPayment(paymentId, (err as Error).message);
    }
  }

  // ─────────────────────────────────────────────────────────────────
  // CALLBACK — called by partner with COMPLETED | FAILED
  // Idempotent: duplicate event IDs and terminal states are ignored.
  // ─────────────────────────────────────────────────────────────────
  async handleCallback(payload: {
    partnerReference: string;
    status: string;
    eventId?: string;
    rawBody: Record<string, unknown>;
  }): Promise<void> {
    const order = await this.repo.findByPartnerReference(payload.partnerReference);

    if (!order) {
      logger.warn('payments', 'callback.unknown_reference', { ref: payload.partnerReference });
      return;
    }

    // Duplicate event ID guard
    if (payload.eventId && order.callbackEventId === payload.eventId) {
      logger.info('payments', 'callback.duplicate_event_id', { id: order.id, eventId: payload.eventId });
      return;
    }

    // Terminal state guard (fast-path, before acquiring row lock)
    if (isTerminal(order.status)) {
      logger.info('payments', 'callback.already_terminal', { id: order.id, status: order.status });
      return;
    }

    if (payload.status === 'COMPLETED') {
      await this.settlePayment(order.id, payload.eventId);
    } else if (payload.status === 'FAILED') {
      await this.failPayment(order.id, 'Partner reported failure');
    } else {
      // Intermediate status — just update partner_status
      await db('payment_orders').where({ id: order.id }).update({
        partner_status:    payload.status,
        callback_event_id: payload.eventId ?? null,
        updated_at:        new Date(),
      });
      logger.info('payments', 'callback.intermediate', { id: order.id, status: payload.status });
    }
  }

  // ─────────────────────────────────────────────────────────────────
  // SETTLE — PROCESSING → SUCCESS (+ ledger)
  // ─────────────────────────────────────────────────────────────────
  private async settlePayment(paymentId: string, eventId?: string): Promise<void> {
    await db.transaction(async (trx) => {
      const locked = await this.repo.lockForUpdate(trx, paymentId);
      if (!locked) return;

      // Re-check inside lock — another process may have settled already
      if (isTerminal(locked.status)) {
        logger.info('payments', 'callback.already_terminal_after_lock', { id: paymentId });
        return;
      }

      assertTransition(locked.status, PaymentStatus.SUCCESS);

      await this.repo.updateStatus(trx, paymentId, PaymentStatus.SUCCESS, {
        partner_status:    'COMPLETED',
        callback_event_id: eventId ?? null,
      });

      await this.ledger.postPayInSuccess(trx, {
        paymentOrderId: paymentId,
        merchantId:     locked.merchantId,
        amount:         locked.amount,
        currency:       locked.currency,
      });
    });

    logger.info('payments', 'payment.settled', { id: paymentId });
  }

  // ─────────────────────────────────────────────────────────────────
  // FAIL — any non-terminal → FAILED (+ reversal ledger entries)
  // ─────────────────────────────────────────────────────────────────
  async failPayment(paymentId: string, reason: string): Promise<void> {
    await db.transaction(async (trx) => {
      const locked = await this.repo.lockForUpdate(trx, paymentId);
      if (!locked || isTerminal(locked.status)) return;

      await this.repo.updateStatus(trx, paymentId, PaymentStatus.FAILED, {
        failure_reason: reason,
      });

      await this.ledger.postPayInFailed(trx, {
        paymentOrderId: paymentId,
        merchantId:     locked.merchantId,
        amount:         locked.amount,
        currency:       locked.currency,
      });
    });

    logger.info('payments', 'payment.failed', { id: paymentId, reason });
  }

  // ─────────────────────────────────────────────────────────────────
  // READ
  // ─────────────────────────────────────────────────────────────────
  async getById(id: string): Promise<PaymentOrder> {
    const order = await this.repo.findById(id);
    if (!order) throw Object.assign(new Error(`Payment ${id} not found`), { status: 404 });
    return order;
  }

  async list(merchantId: string, limit = 20, offset = 0): Promise<PaymentOrder[]> {
    return this.repo.list(merchantId, limit, offset);
  }

  async getAttempts(paymentOrderId: string) {
    return this.repo.getAttempts(paymentOrderId);
  }
}
