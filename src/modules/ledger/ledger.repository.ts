import db from '../../config/database';

/**
 * LedgerRepository — pure read queries.
 * All writes go through LedgerService inside transactions.
 */
export class LedgerRepository {
  /** Derived balance for a single account (never a stored column). */
  async getBalance(accountId: string): Promise<number> {
    const row = await db('ledger_entries')
      .where({ account_id: accountId })
      .first(
        db.raw(
          "COALESCE(SUM(CASE WHEN direction='debit' THEN amount ELSE -amount END), 0) AS balance",
        ) as unknown as string,
      );
    return Number((row as Record<string, string>)?.balance ?? 0);
  }

  /** Paginated ledger history for a merchant across all their payments. */
  async getMerchantLedger(merchantId: string, limit = 50, offset = 0) {
    return db('ledger_entries as le')
      .join('ledger_accounts as la', 'le.account_id', 'la.id')
      .join('payment_orders as po', 'le.payment_order_id', 'po.id')
      .where('po.merchant_id', merchantId)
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
        'po.idempotency_key as payment_reference',
        'po.status as payment_status',
      )
      .orderBy('le.created_at', 'desc')
      .limit(limit)
      .offset(offset);
  }

  /** All entry_set_ids for a payment — used to verify each posting is balanced. */
  async getEntrySetIds(paymentOrderId: string): Promise<string[]> {
    const rows = await db('ledger_entries')
      .where({ payment_order_id: paymentOrderId })
      .distinct('entry_set_id')
      .select('entry_set_id');
    return rows.map((r: Record<string, string>) => r.entry_set_id);
  }

  /** Net of a single entry_set — must be 0. */
  async getEntrySetNet(entrySetId: string): Promise<number> {
    const row = await db('ledger_entries')
      .where({ entry_set_id: entrySetId })
      .first(
        db.raw(
          "SUM(CASE WHEN direction='debit' THEN amount ELSE -amount END) AS net",
        ) as unknown as string,
      );
    return Number((row as Record<string, string>)?.net ?? 0);
  }
}
