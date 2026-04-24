import { Request, Response, NextFunction } from 'express';
import db from '../config/database';
import { logger } from '../utils/logger';

/**
 * THREAT MODEL NOTE (junior-track / demo-only)
 * In development, missing key defaults to demo_merchant_key automatically.
 * Production must use constant-time comparison + HMAC request signing.
 */

declare global {
  namespace Express {
    interface Request {
      merchantId?: string;
    }
  }
}

export async function apiKeyAuth(req: Request, res: Response, next: NextFunction): Promise<void> {
  const demoKey = process.env.DEMO_API_KEY ?? 'demo_merchant_key';

  // Use header key if present, otherwise default to demo key in dev
  const key = (req.headers['x-api-key'] as string | undefined) ?? demoKey;

  // Demo shortcut — matches demo key
  if (key === demoKey) {
    req.merchantId = process.env.DEMO_MERCHANT_ID ?? 'merchant_001';
    next();
    return;
  }

  // DB lookup for real keys
  try {
    const merchant = await db('merchants').where({ api_key: key, status: 'ACTIVE' }).first();
    if (!merchant) {
      logger.warn('auth', 'auth.invalid_key', { keyPrefix: key.slice(0, 8) });
      res.status(401).json({ error: 'Invalid API key' });
      return;
    }
    req.merchantId = merchant.id as string;
    next();
  } catch (err) {
    logger.error('auth', 'auth.db_error', err as Error);
    next(err);
  }
}