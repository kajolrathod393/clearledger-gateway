/**
 * Canonical payment status.
 * Transitions enforced in payment.service.ts — never mutate status directly.
 *
 *   CREATED ──► PROCESSING ──► SUCCESS ──► SETTLED
 *      │                │
 *      └──► FAILED ◄────┘
 */
export enum PaymentStatus {
  CREATED    = 'CREATED',
  PROCESSING = 'PROCESSING',
  SUCCESS    = 'SUCCESS',
  FAILED     = 'FAILED',
  SETTLED    = 'SETTLED',
}

const ALLOWED_TRANSITIONS: Record<PaymentStatus, PaymentStatus[]> = {
  [PaymentStatus.CREATED]:    [PaymentStatus.PROCESSING, PaymentStatus.FAILED],
  [PaymentStatus.PROCESSING]: [PaymentStatus.SUCCESS,    PaymentStatus.FAILED],
  [PaymentStatus.SUCCESS]:    [PaymentStatus.SETTLED],
  [PaymentStatus.FAILED]:     [],
  [PaymentStatus.SETTLED]:    [],
};

export function assertTransition(from: PaymentStatus, to: PaymentStatus): void {
  const allowed = ALLOWED_TRANSITIONS[from] ?? [];
  if (!allowed.includes(to)) {
    throw new Error(`Invalid transition: ${from} → ${to}. Allowed: [${allowed.join(', ')}]`);
  }
}

export function isTerminal(status: PaymentStatus): boolean {
  return status === PaymentStatus.FAILED || status === PaymentStatus.SETTLED;
}

// ── Request / Response DTOs ──────────────────────────────────────────

export interface CreatePaymentDto {
  amount: number;           // minor units
  currency?: string;
  metadata?: Record<string, unknown>;
}

export interface PaymentOrder {
  id: string;
  merchantId: string;
  idempotencyKey: string;
  amount: number;
  currency: string;
  status: PaymentStatus;
  partnerReference?: string;
  partnerStatus?: string;
  callbackEventId?: string;
  failureReason?: string;
  metadata?: Record<string, unknown>;
  createdAt: Date;
  updatedAt: Date;
}
