import { Knex } from 'knex';
import db from '../../config/database';
import { PaymentOrder, PaymentStatus } from './payment.types';

function mapRow(row: Record<string, unknown>): PaymentOrder {
  return {
    id:               row.id as string,
    merchantId:       row.merchant_id as string,
    idempotencyKey:   row.idempotency_key as string,
    amount:           Number(row.amount),
    currency:         row.currency as string,
    status:           row.status as PaymentStatus,
    partnerReference: row.partner_reference as string | undefined,
    partnerStatus:    row.partner_status as string | undefined,
    callbackEventId:  row.callback_event_id as string | undefined,
    failureReason:    row.failure_reason as string | undefined,
    metadata:         row.metadata ? JSON.parse(row.metadata as string) : undefined,
    createdAt:        new Date(row.created_at as string),
    updatedAt:        new Date(row.updated_at as string),
  };
}

export class PaymentRepository {
  async findByIdempotencyKey(merchantId: string, key: string): Promise<PaymentOrder | null> {
    const row = await db('payment_orders')
      .where({ merchant_id: merchantId, idempotency_key: key })
      .first();
    return row ? mapRow(row) : null;
  }

  async findById(id: string): Promise<PaymentOrder | null> {
    const row = await db('payment_orders').where({ id }).first();
    return row ? mapRow(row) : null;
  }

  async findByPartnerReference(ref: string): Promise<PaymentOrder | null> {
    const row = await db('payment_orders').where({ partner_reference: ref }).first();
    return row ? mapRow(row) : null;
  }

  async insert(trx: Knex.Transaction, data: Omit<PaymentOrder, 'createdAt' | 'updatedAt'>): Promise<void> {
    await trx('payment_orders').insert({
      id:               data.id,
      merchant_id:      data.merchantId,
      idempotency_key:  data.idempotencyKey,
      amount:           data.amount,
      currency:         data.currency,
      status:           data.status,
      metadata:         data.metadata ? JSON.stringify(data.metadata) : null,
      created_at:       new Date(),
      updated_at:       new Date(),
    });
  }

  async updateStatus(
    trx: Knex.Transaction,
    id: string,
    status: PaymentStatus,
    extra?: Record<string, unknown>,
  ): Promise<void> {
    await trx('payment_orders').where({ id }).update({
      status,
      ...extra,
      updated_at: new Date(),
    });
  }

  /** Acquires a row-level lock for safe concurrent callback processing. */
  async lockForUpdate(trx: Knex.Transaction, id: string): Promise<PaymentOrder | null> {
    const row = await trx('payment_orders').where({ id }).forUpdate().first();
    return row ? mapRow(row) : null;
  }

  async list(merchantId: string, limit = 20, offset = 0): Promise<PaymentOrder[]> {
    const rows = await db('payment_orders')
      .where({ merchant_id: merchantId })
      .orderBy('created_at', 'desc')
      .limit(limit)
      .offset(offset);
    return rows.map(mapRow);
  }

  async insertAttempt(
    trx: Knex.Transaction,
    data: {
      id: string;
      paymentOrderId: string;
      attemptNumber: number;
      idempotencyKey: string;
      status: string;
      requestPayload?: Record<string, unknown>;
    },
  ): Promise<void> {
    await trx('payment_attempts').insert({
      id:                data.id,
      payment_order_id:  data.paymentOrderId,
      attempt_number:    data.attemptNumber,
      idempotency_key:   data.idempotencyKey,
      status:            data.status,
      request_payload:   data.requestPayload ? JSON.stringify(data.requestPayload) : null,
      created_at:        new Date(),
      updated_at:        new Date(),
    });
  }

  async updateAttempt(
    trx: Knex.Transaction,
    id: string,
    data: {
      status: string;
      partnerReference?: string;
      responsePayload?: Record<string, unknown>;
      errorMessage?: string;
      httpStatus?: number;
      durationMs?: number;
    },
  ): Promise<void> {
    await trx('payment_attempts').where({ id }).update({
      status:             data.status,
      partner_reference:  data.partnerReference ?? null,
      response_payload:   data.responsePayload ? JSON.stringify(data.responsePayload) : null,
      error_message:      data.errorMessage ?? null,
      http_status:        data.httpStatus ?? null,
      duration_ms:        data.durationMs ?? null,
      updated_at:         new Date(),
    });
  }

  async getAttempts(paymentOrderId: string) {
    return db('payment_attempts')
      .where({ payment_order_id: paymentOrderId })
      .orderBy('attempt_number', 'asc');
  }
}
