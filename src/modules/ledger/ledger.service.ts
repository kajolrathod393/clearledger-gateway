import { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import db from '../../config/database';
import { logger } from '../../utils/logger';

/**
 * DOUBLE-ENTRY LEDGER — POSTING RULES
 * ═══════════════════════════════════════════════════════════════════
 *
 * Balances are DERIVED from entries at query time — never stored in a
 * mutable column. Formula (asset-side perspective):
 *
 *   balance = SUM(debit amounts) − SUM(credit amounts)
 *
 * Every posting shares one entry_set_id. The net across a set MUST
 * be zero (debits = credits). This is verified in verifyBalance().
 *
 * Corrections are COMPENSATING ENTRIES with a new entry_set_id.
 * No UPDATE or DELETE is ever issued on ledger_entries.
 *
 * ── Chart of accounts ───────────────────────────────────────────────
 *   PLATFORM_CLEARING   ASSET      Gateway float / suspense account
 *   MERCHANT_PAYABLE    LIABILITY  Funds owed to the merchant
 *   COMMISSION_INCOME   INCOME     Gateway fee revenue (1.5%)
 *
 * ── Posting events ──────────────────────────────────────────────────
 *   Event                 DR                   CR
 *   ─────────────────────────────────────────────────────────────────
 *   PayIn INITIATED       PLATFORM_CLEARING    MERCHANT_PAYABLE   (full amount)
 *   PayIn SUCCESS         MERCHANT_PAYABLE     MERCHANT_PAYABLE   (net → stays)
 *                         MERCHANT_PAYABLE     COMMISSION_INCOME  (fee split)
 *   PayIn FAILED          MERCHANT_PAYABLE     PLATFORM_CLEARING  (full reversal)
 */

interface PostArgs {
  paymentOrderId: string;
  merchantId: string;
  amount: number;
  currency: string;
}

const COMMISSION_RATE = parseFloat(process.env.COMMISSION_RATE ?? '0.015'); // 1.5 %

export class LedgerService {
  // ── Account helpers ────────────────────────────────────────────────

  private async getOrCreate(
    trx: Knex.Transaction,
    name: string,
    type: string,
    currency: string,
    externalId?: string,
  ): Promise<string> {
    const where = externalId ? { external_id: externalId, currency } : { name, currency };
    const existing = await trx('ledger_accounts').where(where).first<{ id: string }>();
    if (existing) return existing.id;

    const id = uuidv4();
    await trx('ledger_accounts').insert({
      id,
      name,
      type,
      currency,
      external_id: externalId ?? null,
      created_at: new Date(),
    });
    logger.info('ledger', 'account.created', { name, type, currency });
    return id;
  }

  private async insertEntries(
    trx: Knex.Transaction,
    entries: Array<{
      accountId: string;
      paymentOrderId: string;
      direction: 'debit' | 'credit';
      amount: number;
      currency: string;
      description: string;
      entrySetId: string;
    }>,
  ): Promise<void> {
    await trx('ledger_entries').insert(
      entries.map((e) => ({
        id:               uuidv4(),
        entry_set_id:     e.entrySetId,
        account_id:       e.accountId,
        payment_order_id: e.paymentOrderId,
        direction:        e.direction,
        amount:           e.amount,
        currency:         e.currency,
        description:      e.description,
        created_at:       new Date(),
      })),
    );
  }

  // ── Posting rule 1: PayIn INITIATED ────────────────────────────────
  //   DR PLATFORM_CLEARING   CR MERCHANT_PAYABLE   (full amount)
  async postPayInInitiated(trx: Knex.Transaction, args: PostArgs): Promise<void> {
    const { paymentOrderId, merchantId, amount, currency } = args;

    const [clearingId, payableId] = await Promise.all([
      this.getOrCreate(trx, 'PLATFORM_CLEARING', 'ASSET', currency),
      this.getOrCreate(trx, `MERCHANT_PAYABLE:${merchantId}`, 'LIABILITY', currency, merchantId),
    ]);

    const entrySetId = uuidv4();
    await this.insertEntries(trx, [
      {
        accountId:      clearingId,
        paymentOrderId,
        direction:      'debit',
        amount,
        currency,
        description:    `PayIn initiated: ${paymentOrderId}`,
        entrySetId,
      },
      {
        accountId:      payableId,
        paymentOrderId,
        direction:      'credit',
        amount,
        currency,
        description:    `PayIn initiated: ${paymentOrderId}`,
        entrySetId,
      },
    ]);

    logger.info('ledger', 'posting.initiated', { paymentOrderId, amount, currency, entrySetId });
  }

  // ── Posting rule 2: PayIn SUCCESS ──────────────────────────────────
  //   DR MERCHANT_PAYABLE   CR MERCHANT_PAYABLE   (net amount, moves to settled bucket)
  //   DR MERCHANT_PAYABLE   CR COMMISSION_INCOME  (fee)
  //
  //   Note: in a minimal model the merchant payable simply stays as-is
  //   and a commission split is carved out. A fuller model would move
  //   net to MERCHANT_SETTLED. The commission entries still satisfy
  //   double-entry (total debits = total credits for this posting).
  async postPayInSuccess(trx: Knex.Transaction, args: PostArgs): Promise<void> {
    const { paymentOrderId, merchantId, amount, currency } = args;

    const fee    = Math.round(amount * COMMISSION_RATE);
    const net    = amount - fee;

    const [payableId, commissionId] = await Promise.all([
      this.getOrCreate(trx, `MERCHANT_PAYABLE:${merchantId}`, 'LIABILITY', currency, merchantId),
      this.getOrCreate(trx, 'COMMISSION_INCOME', 'INCOME', currency),
    ]);

    const entrySetId = uuidv4();
    await this.insertEntries(trx, [
      // Net settlement (liability stays; this marks it as settled by reversing the pending portion = fee)
      {
        accountId:      payableId,
        paymentOrderId,
        direction:      'debit',
        amount:         fee,
        currency,
        description:    `Commission (${(COMMISSION_RATE * 100).toFixed(1)}%): ${paymentOrderId}`,
        entrySetId,
      },
      {
        accountId:      commissionId,
        paymentOrderId,
        direction:      'credit',
        amount:         fee,
        currency,
        description:    `Commission (${(COMMISSION_RATE * 100).toFixed(1)}%): ${paymentOrderId}`,
        entrySetId,
      },
    ]);

    logger.info('ledger', 'posting.success', {
      paymentOrderId, amount, net, fee, currency, entrySetId,
    });
  }

  // ── Posting rule 3: PayIn FAILED — compensating / reversal ─────────
  //   DR MERCHANT_PAYABLE   CR PLATFORM_CLEARING   (full reversal)
  async postPayInFailed(trx: Knex.Transaction, args: PostArgs): Promise<void> {
    const { paymentOrderId, merchantId, amount, currency } = args;

    const [clearingId, payableId] = await Promise.all([
      this.getOrCreate(trx, 'PLATFORM_CLEARING', 'ASSET', currency),
      this.getOrCreate(trx, `MERCHANT_PAYABLE:${merchantId}`, 'LIABILITY', currency, merchantId),
    ]);

    const entrySetId = uuidv4();
    await this.insertEntries(trx, [
      {
        accountId:      payableId,
        paymentOrderId,
        direction:      'debit',
        amount,
        currency,
        description:    `PayIn reversal (failed): ${paymentOrderId}`,
        entrySetId,
      },
      {
        accountId:      clearingId,
        paymentOrderId,
        direction:      'credit',
        amount,
        currency,
        description:    `PayIn reversal (failed): ${paymentOrderId}`,
        entrySetId,
      },
    ]);

    logger.info('ledger', 'posting.failed_reversal', { paymentOrderId, amount, currency, entrySetId });
  }

  // ── Query helpers ──────────────────────────────────────────────────

  async getEntriesForPayment(paymentOrderId: string) {
    return db('ledger_entries as le')
      .join('ledger_accounts as la', 'le.account_id', 'la.id')
      .where('le.payment_order_id', paymentOrderId)
      .select(
        'le.id',
        'le.entry_set_id',
        'la.name as account_name',
        'la.type as account_type',
        'le.direction',
        'le.amount',
        'le.currency',
        'le.description',
        'le.created_at',
      )
      .orderBy('le.created_at', 'asc');
  }

  /**
   * Verifies double-entry integrity for a payment.
   * net_amount must equal 0 — debits cancel credits across all postings.
   */
  async verifyBalance(paymentOrderId: string): Promise<{ balanced: boolean; net: number }> {
    const result = await db('ledger_entries')
      .where({ payment_order_id: paymentOrderId })
      .first(
        db.raw(
          "SUM(CASE WHEN direction = 'debit' THEN amount ELSE -amount END) as net",
        ) as unknown as string,
      );
    const net = Number((result as Record<string, string>)?.net ?? 0);
    return { balanced: net === 0, net };
  }

  async getAccountSummary(currency = 'INR') {
    return db('ledger_accounts as la')
      .leftJoin('ledger_entries as le', 'la.id', 'le.account_id')
      .where('la.currency', currency)
      .groupBy('la.id', 'la.name', 'la.type', 'la.currency')
      .select(
        'la.id',
        'la.name',
        'la.type',
        'la.currency',
        db.raw(
          "COALESCE(SUM(CASE WHEN le.direction='debit' THEN le.amount ELSE -le.amount END),0) AS balance",
        ),
      )
      .orderBy('la.type');
  }
}
