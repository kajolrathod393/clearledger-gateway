import axios, { AxiosError } from 'axios';
import { PartnerAdapter, SendPaymentRequest, SendPaymentResponse } from './adapter.interface';
import { logger } from '../../utils/logger';

const BASE_URL    = process.env.PARTNER_BASE_URL    ?? 'http://localhost:4000';
const TIMEOUT_MS  = Number(process.env.PARTNER_TIMEOUT_MS ?? 10_000);
const MAX_RETRIES = 2;

const client = axios.create({
  baseURL: BASE_URL,
  timeout: TIMEOUT_MS,
  headers: { 'Content-Type': 'application/json' },
});

async function postWithRetry(
  path: string,
  body: unknown,
  retries: number,
): Promise<SendPaymentResponse> {
  for (let attempt = 1; attempt <= retries + 1; attempt++) {
    try {
      const { data } = await client.post<{ reference: string; status: SendPaymentResponse['status'] }>(
        path,
        body,
      );
      return data;
    } catch (err) {
      const isLast = attempt === retries + 1;
      const msg    = err instanceof AxiosError ? err.message : String(err);
      logger.warn('partner', 'adapter.fetch_retry', { attempt, max: retries + 1, error: msg, willRetry: !isLast });
      if (isLast) throw new Error(`Partner unreachable after ${attempt} attempt(s): ${msg}`);
      await new Promise((r) => setTimeout(r, 300 * Math.pow(2, attempt - 1)));
    }
  }
  throw new Error('Unreachable');
}

/**
 * MockPartnerAdapter
 * ─────────────────────────────────────────────────────────────────────
 * Calls the local mock-partner/server.js over HTTP.
 *
 * Outcome rules (deterministic for demos):
 *   forceFail = true  OR  X-Mock-Outcome: FAILED header  → partner fails
 *   Otherwise                                            → partner succeeds after 2 s
 */
export class MockPartnerAdapter implements PartnerAdapter {
  async sendPayment(req: SendPaymentRequest): Promise<SendPaymentResponse> {
    logger.info('partner', 'adapter.send', {
      idempotencyKey: req.idempotencyKey,
      amount: req.amount,
      currency: req.currency,
    });

    const result = await postWithRetry('/partner/payments', {
      idempotencyKey: req.idempotencyKey,
      amount:         req.amount,
      currency:       req.currency,
      callbackUrl:    req.callbackUrl,
      forceFail:      req.forceFail ?? false,
    }, MAX_RETRIES);

    logger.info('partner', 'adapter.sent', {
      idempotencyKey:  req.idempotencyKey,
      partnerRef:      result.reference,
      partnerStatus:   result.status,
    });

    return result;
  }
}
