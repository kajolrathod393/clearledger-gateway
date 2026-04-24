# clearledger-gateway

Payment gateway — cash-in (PayIn) flow with mock B2B partner and double-entry ledger.

> Architecture decisions, ledger posting rules, and adapter design → **[ARCHITECTURE.md](./ARCHITECTURE.md)**

---

## Project name

**clearledger-gateway** — evokes clean, auditable ledger accounting inside a payment gateway.

---

## File structure

```
clearledger-gateway/
├── .env.example
├── .gitignore
├── ARCHITECTURE.md           ← design decisions, posting rules, swap guide
├── README.md                 ← this file (runbook)
├── knexfile.ts
├── package.json
├── tsconfig.json
├── migrations/
│   └── 001_init.ts           ← all tables: merchants, payment_orders,
│                                payment_attempts, ledger_accounts, ledger_entries
├── mock-partner/
│   └── server.js             ← standalone HTTP server on port 4000
├── postman/
│   └── clearledger-gateway.postman_collection.json
├── src/
│   ├── app.ts                ← Express app + DI wiring
│   ├── server.ts             ← entry point + graceful shutdown
│   ├── config/
│   │   └── database.ts       ← Knex instance + connectDB()
│   ├── middleware/
│   │   ├── auth.ts           ← X-API-Key middleware (demo + DB path)
│   │   └── errorHandler.ts   ← global error + 404
│   ├── modules/
│   │   ├── payments/
│   │   │   ├── payment.types.ts       ← status enum, state machine, DTOs
│   │   │   ├── payment.repository.ts  ← all DB access for payment_orders
│   │   │   ├── payment.service.ts     ← orchestration, idempotency, locking
│   │   │   ├── payment.controller.ts  ← thin HTTP layer
│   │   │   └── payment.routes.ts
│   │   ├── partner/
│   │   │   ├── adapter.interface.ts   ← PartnerAdapter contract
│   │   │   ├── mock.adapter.ts        ← HTTP client → mock-partner/server.js
│   │   │   ├── partner.controller.ts  ← callback handler
│   │   │   └── partner.routes.ts
│   │   ├── ledger/
│   │   │   ├── ledger.service.ts      ← double-entry posting rules
│   │   │   └── ledger.repository.ts   ← read-only queries
│   │   └── webhooks/
│   │       └── index.ts               ← DEFERRED (plan documented)
│   ├── utils/
│   │   └── logger.ts                  ← structured JSON logger
│   └── public/
│       └── index.html                 ← dashboard UI
└── tests/
    └── ledger.test.ts                 ← state machine + ledger + idempotency
```

---

## Prerequisites

| Tool | Version |
|------|---------|
| Node.js | ≥ 18 |
| npm | ≥ 9 |
| PostgreSQL | ≥ 14 |

---

## 1. Setup

```bash
git clone <repo-url>
cd clearledger-gateway
npm install
cp .env.example .env
# Edit .env — set DB_PASSWORD at minimum
```

### PostgreSQL via Docker (quickest)

```bash
docker run -d \
  --name pg-gateway \
  -e POSTGRES_PASSWORD=postgres \
  -e POSTGRES_DB=payments \
  -p 5432:5432 \
  postgres:16-alpine
```

### Run migrations

```bash
npm run migrate
# Creates: merchants, payment_orders, payment_attempts,
#          ledger_accounts, ledger_entries, knex_migrations
# Seeds: demo merchant (id=merchant_001, api_key=demo_merchant_key)
```

---

## 2. Run the servers

Open **two terminals**:

**Terminal 1 — Gateway (port 3000)**
```bash
npm run dev
```

**Terminal 2 — Mock partner (port 4000)**
```bash
npm run partner
```

Dashboard → http://localhost:3000/index.html

---

## 3. Sample curl commands

### Happy path (success)
```bash
curl -X POST http://localhost:3000/v1/payments \
  -H "Content-Type: application/json" \
  -H "X-API-Key: demo_merchant_key" \
  -H "Idempotency-Key: payin-001" \
  -d '{"amount": 4999, "currency": "INR"}'
```
Partner fires callback after ~2 s → payment reaches `SUCCESS`.

### Forced fail — amount ending in 00
```bash
curl -X POST http://localhost:3000/v1/payments \
  -H "Content-Type: application/json" \
  -H "X-API-Key: demo_merchant_key" \
  -H "Idempotency-Key: payin-002" \
  -d '{"amount": 1000, "currency": "INR"}'
```

### Forced fail — header
```bash
curl -X POST http://localhost:3000/v1/payments \
  -H "Content-Type: application/json" \
  -H "X-API-Key: demo_merchant_key" \
  -H "Idempotency-Key: payin-003" \
  -H "X-Mock-Outcome: FAILED" \
  -d '{"amount": 750, "currency": "INR"}'
```

### Get payment + attempts
```bash
curl http://localhost:3000/v1/payments/<id> \
  -H "X-API-Key: demo_merchant_key"
```

### Verify ledger
```bash
curl http://localhost:3000/v1/payments/<id>/ledger \
  -H "X-API-Key: demo_merchant_key"
```
`balance.balanced` must be `true`.

### Idempotency test (run twice — same response)
```bash
curl -X POST http://localhost:3000/v1/payments \
  -H "Content-Type: application/json" \
  -H "X-API-Key: demo_merchant_key" \
  -H "Idempotency-Key: payin-idem-test" \
  -d '{"amount": 2500}'
```

---

## 4. Verify ledger correctness after a successful PayIn

```sql
-- 1. Check payment reached SUCCESS
SELECT id, status, amount, currency, partner_reference
FROM payment_orders WHERE id = '<payment_id>';

-- 2. See all ledger entries
SELECT le.direction, le.amount, la.name AS account, le.entry_set_id, le.description
FROM ledger_entries le
JOIN ledger_accounts la ON la.id = le.account_id
WHERE le.payment_order_id = '<payment_id>'
ORDER BY le.created_at;

-- 3. Balance check — must return 0
SELECT SUM(CASE WHEN direction='debit' THEN amount ELSE -amount END) AS net_amount
FROM ledger_entries
WHERE payment_order_id = '<payment_id>';
```

`net_amount` = **0** confirms double-entry integrity.

---

## 5. Run tests

```bash
# Create test DB first
createdb payments_test  # or: docker exec pg-gateway createdb -U postgres payments_test

npm run migrate:test
npm test
```

Tests cover:
- State machine: all valid and invalid transitions
- Ledger: initiated, success, failed (reversal) — each nets to 0
- Commission rounding (1.5% of 5000 INR = 75 paise)
- Callback idempotency: duplicate COMPLETED → no new ledger rows
- Terminal-state protection: callback on FAILED → status unchanged

---

## 6. Mock partner outcome rules

| Condition | Outcome |
|-----------|---------|
| `forceFail: true` in body | FAILED |
| Amount ending in `00` (e.g. 1000, 5000) | FAILED |
| `X-Mock-Outcome: FAILED` header | FAILED |
| Everything else | COMPLETED after 2 s |

---

## 7. Security note (demo-only)

Authentication is simplified per the junior-track scope:
- Static `X-API-Key: demo_merchant_key`
- No HMAC request signing, no key expiry, no nonce replay protection

Production hardening is documented in **ARCHITECTURE.md → Threat Model** and in the Settings panel of the dashboard.
