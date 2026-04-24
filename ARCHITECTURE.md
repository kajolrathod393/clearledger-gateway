# Architecture — clearledger-gateway

## Module boundaries

```
src/modules/
 ├── payments/    ← owns PayIn lifecycle orchestration
 │   ├── payment.types.ts      status enum + state machine + DTOs
 │   ├── payment.repository.ts all DB access (payment_orders, payment_attempts)
 │   ├── payment.service.ts    business logic + idempotency + lock acquire
 │   ├── payment.controller.ts thin HTTP layer — validates input, calls service
 │   └── payment.routes.ts     route registration
 │
 ├── partner/     ← adapter contract + mock implementation
 │   ├── adapter.interface.ts  IPartnerAdapter — the only type the rest of app sees
 │   ├── mock.adapter.ts       HTTP client pointing at mock-partner/server.js
 │   ├── partner.controller.ts callback handler — ACK immediately, process async
 │   └── partner.routes.ts     POST /v1/partner/callback
 │
 ├── ledger/      ← immutable double-entry posting
 │   ├── ledger.service.ts     posting rules + account helpers
 │   └── ledger.repository.ts  read-only queries (balances, summaries)
 │
 └── webhooks/    ← DEFERRED (junior track — see index.ts for plan)
```

Modules share DTOs only. No module imports another module's repository directly.
`PaymentService` receives `LedgerService` and `PartnerAdapter` via constructor injection.

---

## Cash-in lifecycle

```
POST /v1/payments  {amount, currency}  + Idempotency-Key header
        │
        ▼
  [Idempotency check: (merchant_id, idempotency_key) unique in DB]
        │ existing? → return existing payment (no-op)
        │ new?
        ▼
  BEGIN TXN
    INSERT payment_orders   (status=CREATED)
    INSERT payment_attempts (status=INITIATED)
  COMMIT
        │
        ▼  (fire-and-forget goroutine)
  BEGIN TXN
    SELECT … FOR UPDATE         ← row lock — prevents concurrent double-advance
    assertTransition(CREATED→PROCESSING)
    UPDATE payment_orders       status=PROCESSING
    INSERT ledger_entries       DR PLATFORM_CLEARING / CR MERCHANT_PAYABLE
  COMMIT
        │
        ▼
  POST /partner/payments        ← HTTP call (timeout 10s, 2 retries)
    idempotencyKey = paymentId  ← partner deduplicates on this key
  UPDATE payment_orders.partner_reference
  UPDATE payment_attempts.status=SUBMITTED
        │
        ▼  (2 s later — async from mock partner)
  POST /v1/partner/callback  {partnerReference, status, eventId}
        │
        ├─ unknown reference        → warn log, 202, stop
        ├─ duplicate eventId        → info log, 202, stop
        ├─ already terminal status  → info log, 202, stop
        │
        ▼  valid callback
  BEGIN TXN
    SELECT … FOR UPDATE             ← row lock again
    assertTransition(PROCESSING→SUCCESS)
    UPDATE payment_orders           status=SUCCESS
    INSERT ledger_entries           DR MERCHANT_PAYABLE / CR COMMISSION_INCOME
  COMMIT
        │
        ▼
  Payment settled — ledger balanced
```

---

## Ledger posting rules

Balances are **never stored** — always derived:

```sql
SELECT SUM(CASE WHEN direction='debit' THEN amount ELSE -amount END) AS balance
FROM ledger_entries WHERE account_id = $1;
```

Every posting shares one `entry_set_id`. Net across the set = 0 (debits = credits).
Corrections use **compensating entries** with a new `entry_set_id` — never UPDATE/DELETE.

| Event | DR | CR | Note |
|-------|----|----|------|
| PayIn CREATED→PROCESSING | PLATFORM_CLEARING | MERCHANT_PAYABLE | full amount |
| PayIn PROCESSING→SUCCESS | MERCHANT_PAYABLE | COMMISSION_INCOME | fee = 1.5% |
| PayIn PROCESSING→FAILED | MERCHANT_PAYABLE | PLATFORM_CLEARING | full reversal |

Commission rate: `COMMISSION_RATE` env var (default 0.015 = 1.5%).

---

## Idempotency — three layers

| Layer | Mechanism |
|-------|-----------|
| API request | `UNIQUE(merchant_id, idempotency_key)` on `payment_orders` |
| Partner submission | `paymentId` sent as `idempotencyKey` to partner; mock deduplicates |
| Callback | `callback_event_id` column + terminal-state check + `FOR UPDATE` row lock |

---

## Swapping the partner adapter

The gateway calls only `PartnerAdapter.sendPayment()`:

```typescript
interface PartnerAdapter {
  sendPayment(req: SendPaymentRequest): Promise<SendPaymentResponse>;
}
```

To plug in a real B2B rail:
1. Create `real.adapter.ts` implementing `PartnerAdapter`.
2. In `src/app.ts` replace `new MockPartnerAdapter()` with `new RealPartnerAdapter()`.
3. Map the real partner's status codes to `'PROCESSING' | 'COMPLETED' | 'FAILED'` inside the adapter.
4. Add callback signature validation middleware in `partner.routes.ts`.

No controller, service, or migration changes needed.

---

## Concurrency & duplicate callbacks

`SELECT … FOR UPDATE` serialises concurrent writers on the same row.

Scenario — two processes receive the same COMPLETED callback simultaneously:
- Process A acquires lock → `assertTransition(PROCESSING→SUCCESS)` passes → writes.
- Process B acquires lock → payment is now `SUCCESS` → `isTerminal()` true → returns early.

Result: exactly one ledger posting, even with concurrent callbacks.

---

## Error handling

| Failure | Behaviour |
|---------|-----------|
| Partner unreachable | Retry ×2 with exponential backoff → `failPayment()` → reversal entries |
| Partner 4xx | Immediate `failPayment()` |
| Callback before PROCESSING | `assertTransition` throws → caught, logged — payment not mutated |
| DB transaction failure | Knex rolls back; payment stays in previous state; error logged |
| Duplicate callback (same eventId) | Detected via `callback_event_id` column — silently ignored |

---

## Sequence diagram — complete PayIn flow

```mermaid
sequenceDiagram
    participant M as Merchant
    participant G as Gateway API
    participant DB as PostgreSQL
    participant L as Ledger Service
    participant P as Mock Partner
    
    M->>G: POST /v1/payments<br/>{amount, currency}<br/>Idempotency-Key: payin-001
    G->>DB: SELECT payment_orders<br/>WHERE idempotency_key='payin-001'
    
    alt Payment already exists (idempotent)
        DB-->>G: Existing payment found
        G-->>M: 201 {payment: existing}
    else New payment
        G->>DB: BEGIN TRANSACTION
        DB->>DB: INSERT payment_orders<br/>status=CREATED
        DB->>DB: INSERT payment_attempts<br/>status=INITIATED
        DB-->>G: COMMIT
        
        G-->>M: 201 {payment: {id, status:CREATED}}
        
        Note over G: Async processing starts
        
        G->>DB: BEGIN TRANSACTION<br/>SELECT FOR UPDATE<br/>(row lock acquired)
        G->>DB: UPDATE status=PROCESSING
        G->>L: postPayInInitiated()
        L->>DB: INSERT ledger_entries<br/>DR PLATFORM_CLEARING<br/>CR MERCHANT_PAYABLE
        DB-->>G: COMMIT
        
        G->>P: POST /partner/payments<br/>{idempotencyKey, amount, callbackUrl}
        P-->>G: 202 {reference: ptnr_xyz, status: PROCESSING}
        
        G->>DB: UPDATE partner_reference='ptnr_xyz'
        
        Note over P: 2 seconds delay
        
        P->>G: POST /v1/partner/callback<br/>{partnerReference, status:COMPLETED, eventId}
        
        G->>DB: SELECT payment_orders<br/>WHERE partner_reference='ptnr_xyz'
        
        alt Already terminal (idempotent guard)
            Note over G: status=SUCCESS already
            G-->>P: 202 Acknowledged (no-op)
        else Valid callback
            G->>DB: BEGIN TRANSACTION<br/>SELECT FOR UPDATE
            G->>DB: UPDATE status=SUCCESS
            G->>L: postPayInSuccess()
            L->>DB: INSERT ledger_entries<br/>DR MERCHANT_PAYABLE (fee)<br/>CR COMMISSION_INCOME (fee)
            DB-->>G: COMMIT
            G-->>P: 202 Processed
        end
    end
    
    Note over DB: Final state: payment=SUCCESS<br/>Ledger balanced (debits=credits)
```

---

## Tech stack decisions

**Knex (not Sequelize/TypeORM)**: Queries look like SQL, migrations are near-DDL,
no hidden N+1 or entity-tracking magic. Swapping to raw `pg` is trivial since we own every query.

**No Redis / queue (junior track)**: The mock partner's 2 s callback fits in-process.
Production should route callbacks through BullMQ + Redis for durability across restarts.

**Manual DI**: Three services, three adapters — a DI container adds complexity without benefit at this scale.
