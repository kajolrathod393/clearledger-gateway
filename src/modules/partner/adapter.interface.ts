/**
 * PartnerAdapter — the only surface the rest of the app touches.
 *
 * To swap in a real B2B partner:
 *   1. Create a class that implements this interface.
 *   2. Inject it in src/app.ts instead of MockPartnerAdapter.
 *   3. Map the real partner's status codes to 'PROCESSING' | 'COMPLETED' | 'FAILED'.
 *   4. Add callback signature validation in partner.controller.ts.
 *
 * No controller, route, or service file changes are needed.
 */
export interface SendPaymentRequest {
  idempotencyKey: string;   // paymentId — deduped on partner side
  amount: number;           // minor units
  currency: string;
  callbackUrl: string;      // where partner POSTs async status updates
  forceFail?: boolean;      // demo-only: signal mock to fail
}

export interface SendPaymentResponse {
  reference: string;        // partner's transaction ID
  status: 'PROCESSING' | 'COMPLETED' | 'FAILED';
}

export interface PartnerAdapter {
  sendPayment(req: SendPaymentRequest): Promise<SendPaymentResponse>;
}
