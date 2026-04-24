import { Knex } from 'knex';

/**
 * TABLE RATIONALE
 * ───────────────────────────────────────────────────────────────────
 * merchants          — tenant identity + static API key (demo auth)
 * payment_orders     — canonical payment entity; idempotency enforced here
 * payment_attempts   — audit trail of every submission to the partner
 * ledger_accounts    — chart of accounts (PLATFORM_CLEARING, MERCHANT_PAYABLE …)
 * ledger_entries     — immutable double-entry rows; balances derived, never stored
 *
 * INDEX RATIONALE
 * ───────────────────────────────────────────────────────────────────
 * payment_orders.idempotency_key UNIQUE   — prevents duplicate creates
 * payment_orders.partner_reference UNIQUE — ties callbacks to exactly one order
 * payment_orders.merchant_id + status     — merchant dashboard listing queries
 * ledger_entries.payment_order_id         — fetch all entries for one payment fast
 * ledger_entries.entry_set_id             — verify a single posting is balanced
 * payment_attempts.payment_order_id       — audit trail lookup
 */
export async function up(knex: Knex): Promise<void> {
  // ── merchants ─────────────────────────────────────────────────────
  await knex.schema.createTable('merchants', (t) => {
    t.string('id').primary();                         // e.g. "merchant_001"
    t.string('name').notNullable();
    t.string('email').notNullable().unique();
    t.string('api_key').notNullable().unique();       // hashed in prod; plain in demo
    t.string('status').notNullable().defaultTo('ACTIVE');
    t.timestamps(true, true);
  });

  // ── payment_orders ────────────────────────────────────────────────
  await knex.schema.createTable('payment_orders', (t) => {
    t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
    t.string('merchant_id').notNullable().references('id').inTable('merchants');
    t.string('idempotency_key').notNullable();
    t.bigInteger('amount').notNullable();             // minor units (paise / cents)
    t.string('currency', 3).notNullable().defaultTo('INR');
    t.string('status').notNullable().defaultTo('CREATED');
    t.string('partner_reference').nullable();         // set after partner ACKs
    t.string('partner_status').nullable();
    t.string('callback_event_id').nullable();         // last processed callback id
    t.text('failure_reason').nullable();
    t.jsonb('metadata').nullable();
    t.timestamps(true, true);

    t.unique(['merchant_id', 'idempotency_key']);     // idempotency constraint
    t.index(['status']);
    t.index(['merchant_id', 'status']);
    t.index(['partner_reference']);                   // callback lookup
  });

  // ── payment_attempts ──────────────────────────────────────────────
  await knex.schema.createTable('payment_attempts', (t) => {
    t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
    t.uuid('payment_order_id').notNullable()
      .references('id').inTable('payment_orders').onDelete('CASCADE');
    t.integer('attempt_number').notNullable().defaultTo(1);
    t.string('idempotency_key').notNullable();        // key sent to partner
    t.string('partner_reference').nullable();
    t.string('status').notNullable();                 // INITIATED | SUBMITTED | SETTLED | FAILED
    t.jsonb('request_payload').nullable();
    t.jsonb('response_payload').nullable();
    t.text('error_message').nullable();
    t.integer('http_status').nullable();
    t.integer('duration_ms').nullable();
    t.timestamps(true, true);

    t.index(['payment_order_id']);
    t.index(['partner_reference']);
    t.index(['idempotency_key']);
    t.unique(['payment_order_id', 'attempt_number']);
  });

  // ── ledger_accounts ───────────────────────────────────────────────
  await knex.schema.createTable('ledger_accounts', (t) => {
    t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
    t.string('name').notNullable();                  // e.g. PLATFORM_CLEARING
    t.string('type').notNullable();                  // ASSET | LIABILITY | INCOME | EXPENSE
    t.string('currency', 3).notNullable();
    t.string('external_id').nullable();              // merchant_id for merchant accounts
    t.timestamp('created_at').notNullable().defaultTo(knex.fn.now());

    t.unique(['name', 'currency']);
    t.index(['external_id']);
  });

  // ── ledger_entries ────────────────────────────────────────────────
  // Immutable — NO UPDATE or DELETE ever issued on this table.
  // Corrections are compensating entries with a new entry_set_id.
  await knex.schema.createTable('ledger_entries', (t) => {
    t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
    t.uuid('entry_set_id').notNullable();             // groups a balanced posting
    t.uuid('account_id').notNullable()
      .references('id').inTable('ledger_accounts');
    t.uuid('payment_order_id').notNullable()
      .references('id').inTable('payment_orders');
    t.string('direction').notNullable();              // 'debit' | 'credit'
    t.bigInteger('amount').notNullable();             // always positive
    t.string('currency', 3).notNullable();
    t.text('description').nullable();
    t.timestamp('created_at').notNullable().defaultTo(knex.fn.now());
    // No updated_at — immutable

    t.index(['entry_set_id']);
    t.index(['account_id']);
    t.index(['payment_order_id']);                    // fast ledger lookup per payment
    t.index(['created_at']);
  });

  // ── Seed: demo merchant ───────────────────────────────────────────
  await knex('merchants').insert({
    id: 'merchant_001',
    name: 'Demo Merchant',
    email: 'demo@clearledger.dev',
    api_key: 'demo_merchant_key',
    status: 'ACTIVE',
    created_at: new Date(),
    updated_at: new Date(),
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.dropTableIfExists('ledger_entries');
  await knex.schema.dropTableIfExists('ledger_accounts');
  await knex.schema.dropTableIfExists('payment_attempts');
  await knex.schema.dropTableIfExists('payment_orders');
  await knex.schema.dropTableIfExists('merchants');
}
