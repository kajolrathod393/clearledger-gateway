import { Request, Response, NextFunction } from 'express';
import { PaymentService } from './payment.service';
import { CreatePaymentDto } from './payment.types';
import { logger } from '../../utils/logger';

export class PaymentController {
  constructor(private readonly svc: PaymentService) {}

  create = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const idempotencyKey = req.headers['idempotency-key'] as string | undefined;
      if (!idempotencyKey) {
        res.status(400).json({ error: 'Missing Idempotency-Key header' });
        return;
      }

      const body = req.body as CreatePaymentDto & { amount?: unknown };

      // parseInt handles both number 4999 and string "4999"
      const amount = parseInt(String(body.amount), 10);
      if (!amount || isNaN(amount) || amount <= 0) {
        res.status(400).json({ error: 'amount must be a positive integer (minor units, e.g. 4999 = ₹49.99)' });
        return;
      }

      const forceFail = req.headers['x-mock-outcome'] === 'FAILED';

      const payment = await this.svc.createPayment(
        req.merchantId!,
        idempotencyKey,
        { amount, currency: body.currency ?? 'INR', metadata: body.metadata },
        forceFail,
      );

      res.status(201).json({ payment });
    } catch (err) {
      logger.error('payments', 'controller.create_error', err as Error);
      next(err);
    }
  };

  getById = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const [payment, attempts] = await Promise.all([
        this.svc.getById(req.params.id),
        this.svc.getAttempts(req.params.id),
      ]);
      res.json({ payment, attempts });
    } catch (err) {
      const status = (err as { status?: number }).status ?? 500;
      res.status(status).json({ error: (err as Error).message });
      if (status === 500) next(err);
    }
  };

  list = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const limit  = Math.min(Number(req.query.limit)  || 20, 100);
      const offset = Number(req.query.offset) || 0;
      const payments = await this.svc.list(req.merchantId!, limit, offset);
      res.json({ payments, limit, offset });
    } catch (err) {
      next(err);
    }
  };
}