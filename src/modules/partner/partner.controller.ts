import { Request, Response, NextFunction } from 'express';
import { PaymentService } from '../payments/payment.service';
import { logger } from '../../utils/logger';

export class PartnerController {
  constructor(private readonly paymentSvc: PaymentService) {}

  /**
   * POST /v1/partner/callback
   * ─────────────────────────────────────────────────────────────────
   * Called by the mock (or real) partner when a payment resolves.
   *
   * Security note: production must validate a partner HMAC/signature
   * header before processing. In this demo we trust any caller on the
   * internal network.
   *
   * We respond 202 immediately, then process asynchronously so the
   * partner doesn't time out waiting for ledger writes.
   */
  handleCallback = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const { partnerReference, status, eventId } = req.body as {
        partnerReference: string;
        status: string;
        eventId?: string;
      };

      if (!partnerReference || !status) {
        res.status(400).json({ error: 'partnerReference and status are required' });
        return;
      }

      logger.info('partner', 'callback.received', { partnerReference, status, eventId });

      // ACK immediately — partner doesn't wait for ledger writes
      res.status(202).json({ received: true });

      // Process after ACK (intentional fire-and-forget, errors caught below)
      await this.paymentSvc.handleCallback({
        partnerReference,
        status,
        eventId,
        rawBody: req.body as Record<string, unknown>,
      });
    } catch (err) {
      logger.error('partner', 'callback.error', err as Error);
      next(err);
    }
  };
}
