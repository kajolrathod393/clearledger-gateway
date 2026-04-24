import { Router } from 'express';
import { PaymentController } from './payment.controller';

export function paymentRoutes(ctrl: PaymentController): Router {
  const r = Router();
  r.post('/',     ctrl.create);
  r.get('/',      ctrl.list);
  r.get('/:id',   ctrl.getById);
  return r;
}
