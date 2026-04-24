import { Router } from 'express';
import { PartnerController } from './partner.controller';

export function partnerRoutes(ctrl: PartnerController): Router {
  const r = Router();
  /**
   * POST /v1/partner/callback
   * Internal endpoint — receives async status updates from the partner.
   * Production: add signature validation middleware before this handler.
   */
  r.post('/callback', ctrl.handleCallback);
  return r;
}
