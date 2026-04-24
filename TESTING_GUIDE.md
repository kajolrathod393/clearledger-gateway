# clearledger-gateway — Complete Testing Guide

## ⚡ Before You Test — Checklist

Make sure both servers are running:

**Terminal 1 — Gateway:**
```bash
npm run dev
```
Expected output:
```
clearledger-gateway running
Gateway   →  http://localhost:3000
Dashboard →  http://localhost:3000/index.html
```

**Terminal 2 — Mock Partner:**
```bash
npm run partner
```
Expected output:
```json
{"event":"server.started","port":4000}
```

Open dashboard → http://localhost:3000/index.html
- Bottom-left should show: 🟢 **Online**

---

## 📖 Understanding Payment Statuses

| Status | Meaning |
|--------|---------|
| `CREATED` | Payment just created, processing starting |
| `PROCESSING` | Sent to partner, waiting for callback |
| `SUCCESS` | Partner confirmed → ledger posted |
| `FAILED` | Partner rejected → reversal posted |
| `SETTLED` | Final settlement (reserved for future) |

> **Normal flow:** CREATED → PROCESSING → SUCCESS (takes ~2 seconds)
> You will see `CREATED` first, then it updates automatically to `SUCCESS`

---

## 🧪 Test Case 1 — Happy Path (SUCCESS)

**What it tests:** Complete PayIn flow end-to-end

**Steps:**
1. Open dashboard → click **Create Payment**
2. Amount: `4999`, Currency: `INR`
3. Click **Create Payment** button

**Expected result:**
```
1 second  → Status: CREATED   (payment inserted, processing started)
2 seconds → Status: PROCESSING (sent to mock partner)
4 seconds → Status: SUCCESS   (partner called back with COMPLETED)
```

**Verify in pgAdmin:**
```sql
-- Check payment reached SUCCESS
SELECT id, status, amount, partner_reference
FROM payment_orders ORDER BY created_at DESC LIMIT 1;

-- Check ledger entries (should return 4 rows)
SELECT le.direction, le.amount, la.name AS account
FROM ledger_entries le
JOIN ledger_accounts la ON la.id = le.account_id
WHERE le.payment_order_id = '<your-id>'
ORDER BY le.created_at;
```

**Expected ledger rows:**
| direction | amount | account |
|-----------|--------|---------|
| debit | 4999 | PLATFORM_CLEARING |
| credit | 4999 | MERCHANT_PAYABLE:merchant_001 |
| debit | 75 | MERCHANT_PAYABLE:merchant_001 |
| credit | 75 | COMMISSION_INCOME |

```sql
-- Balance check — MUST return 0
SELECT SUM(CASE WHEN direction='debit' THEN amount ELSE -amount END) AS net
FROM ledger_entries WHERE payment_order_id = '<your-id>';
-- Result: 0 ✅ (double-entry is balanced)
```

**Also verify via API:**
```powershell
Invoke-RestMethod -Uri "http://localhost:3000/v1/payments/<id>/ledger" `
  -Headers @{"X-API-Key"="demo_merchant_key"}
# balance.balanced should be: true ✅
```

---

## 🧪 Test Case 2 — Amount Fail (Partner Rejects)

**What it tests:** Deterministic partner failure + compensating ledger entries

**Rule:** Any amount ending in `00` (1000, 2000, 5000) → partner returns FAILED

**Steps:**
1. Amount: `1000`, Currency: `INR`
2. Click **Create Payment**

**Expected result:**
```
Status: CREATED → PROCESSING → FAILED
```

**Verify ledger (reversal entries):**
```sql
SELECT le.direction, le.amount, la.name AS account
FROM ledger_entries le
JOIN ledger_accounts la ON la.id = le.account_id
WHERE le.payment_order_id = '<your-id>'
ORDER BY le.created_at;
```

| direction | amount | account | note |
|-----------|--------|---------|------|
| debit | 1000 | PLATFORM_CLEARING | initial |
| credit | 1000 | MERCHANT_PAYABLE | initial |
| debit | 1000 | MERCHANT_PAYABLE | **reversal** |
| credit | 1000 | PLATFORM_CLEARING | **reversal** |

Net = 0 ✅ — compensating entries cancel out

---

## 🧪 Test Case 3 — Forced Fail (X-Mock-Outcome Header)

**What it tests:** Gateway-level override for demos

**Steps:**
1. Amount: `750`, Currency: `INR`
2. Force Fail: **Yes — force FAILED**
3. Click **Create Payment**

**Expected result:** Status goes to `FAILED`

**Via PowerShell:**
```powershell
Invoke-RestMethod -Uri "http://localhost:3000/v1/payments" -Method POST `
  -Headers @{
    "Content-Type"="application/json"
    "X-API-Key"="demo_merchant_key"
    "Idempotency-Key"="test-fail-header-001"
    "X-Mock-Outcome"="FAILED"
  } `
  -Body '{"amount": 750, "currency": "INR"}'
```

---

## 🧪 Test Case 4 — Idempotency (Same Key = Same Payment)

**What it tests:** Duplicate payment prevention

**Steps:**
1. Create a payment with Idempotency Key: `idem-test-fixed-001`
2. Create ANOTHER payment with the EXACT SAME key
3. Note the payment IDs

**Expected result:** Both return the **same payment ID** — no duplicate created

**Via PowerShell (run twice):**
```powershell
Invoke-RestMethod -Uri "http://localhost:3000/v1/payments" -Method POST `
  -Headers @{
    "Content-Type"="application/json"
    "X-API-Key"="demo_merchant_key"
    "Idempotency-Key"="idem-test-fixed-001"
  } `
  -Body '{"amount": 2500, "currency": "INR"}'
```
Run this command twice — you get the same `id` both times ✅

**Verify in DB:**
```sql
SELECT COUNT(*) FROM payment_orders WHERE idempotency_key = 'idem-test-fixed-001';
-- Result: 1 (not 2) ✅
```

---

## 🧪 Test Case 5 — Duplicate Callback (Idempotent Processing)

**What it tests:** Gateway handles repeated partner callbacks without duplicate ledger entries

**Steps:**
1. Create a successful payment (4999 INR), wait for SUCCESS
2. Note the `partnerReference` from the response
3. Manually send the COMPLETED callback twice

**Via PowerShell:**
```powershell
# First callback (normal)
Invoke-RestMethod -Uri "http://localhost:3000/v1/partner/callback" -Method POST `
  -Headers @{"Content-Type"="application/json"} `
  -Body '{"partnerReference":"<your-partner-ref>","status":"COMPLETED","eventId":"evt_dup_001"}'

# Second callback (duplicate — same eventId)
Invoke-RestMethod -Uri "http://localhost:3000/v1/partner/callback" -Method POST `
  -Headers @{"Content-Type"="application/json"} `
  -Body '{"partnerReference":"<your-partner-ref>","status":"COMPLETED","eventId":"evt_dup_001"}'
```

**Expected result:** Both return HTTP 202. No new ledger entries added.

**Verify:**
```sql
SELECT COUNT(*) FROM ledger_entries WHERE payment_order_id = '<your-id>';
-- Still 4 rows (not 8) ✅ — idempotent!
```

---

## 🧪 Test Case 6 — Unknown Partner Reference

**What it tests:** Gateway safely ignores callbacks for unknown payments

**Via PowerShell:**
```powershell
Invoke-RestMethod -Uri "http://localhost:3000/v1/partner/callback" -Method POST `
  -Headers @{"Content-Type"="application/json"} `
  -Body '{"partnerReference":"ptnr_fake_reference_xyz","status":"COMPLETED"}'
```

**Expected result:** HTTP 202 (silently ignored, no error, no crash) ✅

---

## 📊 Understanding Null Fields

When you first create a payment, these fields are `null`:

```json
{
  "partnerReference": null,   ← Set after partner accepts (within 1 sec)
  "partnerStatus": null,      ← Set to PROCESSING, then COMPLETED
  "callbackEventId": null,    ← Set when partner calls back
  "failureReason": null       ← Only set if payment FAILED
}
```

After ~2 seconds (mock partner callback), the same payment looks like:
```json
{
  "partnerReference": "ptnr_abc123",   ← Partner's transaction ID
  "partnerStatus": "COMPLETED",         ← Partner's final status
  "callbackEventId": "evt_xyz",         ← Used to prevent duplicate processing
  "failureReason": null                 ← null = payment succeeded
}
```

---

## 🔍 Verify Full Flow in pgAdmin

Run this after a successful payment to see the complete picture:

```sql
-- 1. Payment status
SELECT id, status, amount, currency, partner_reference, created_at, updated_at
FROM payment_orders
ORDER BY created_at DESC LIMIT 5;

-- 2. Attempt audit trail
SELECT attempt_number, status, http_status, duration_ms, error_message
FROM payment_attempts
WHERE payment_order_id = '<your-id>';

-- 3. Ledger entries
SELECT le.direction, le.amount, la.name, le.description, le.created_at
FROM ledger_entries le
JOIN ledger_accounts la ON la.id = le.account_id
WHERE le.payment_order_id = '<your-id>'
ORDER BY le.created_at;

-- 4. Account balances (derived — no stored balance column)
SELECT la.name, la.type,
  SUM(CASE WHEN le.direction='debit' THEN le.amount ELSE -le.amount END) AS balance
FROM ledger_accounts la
LEFT JOIN ledger_entries le ON la.id = le.account_id
GROUP BY la.id, la.name, la.type
ORDER BY la.type;

-- 5. Global balance check (all payments combined must = 0)
SELECT SUM(CASE WHEN direction='debit' THEN amount ELSE -amount END) AS global_net
FROM ledger_entries;
-- Must be 0 ✅
```

---

## 📁 Key Architecture Points to Explain

### Modular Monolith
```
payments/   → Creates, tracks, orchestrates payments
ledger/     → Immutable double-entry bookkeeping
partner/    → Swappable adapter (mock now, real bank later)
webhooks/   → Deferred (implementation plan documented)
```

### Double-Entry Ledger
- Every transaction = 2 entries (debit + credit)
- Debits always equal credits
- No stored balance column — balance derived at query time
- Entries are append-only (never updated or deleted)

### Idempotency (3 Layers)
1. **API** — UNIQUE constraint on (merchant_id + idempotency_key)
2. **Partner** — payment ID sent as partner's idempotency key
3. **Callback** — event ID column + row lock prevents duplicate processing

### Swapping the Partner
Only 1 file change needed:
```typescript
// src/app.ts — change this line:
const partnerAdapter = new MockPartnerAdapter();
// to:
const partnerAdapter = new RealBankAdapter();
```
No controller, service, or migration changes needed.

---

## ✅ Full Test Checklist

| Test | Expected | How to Verify |
|------|----------|---------------|
| Happy path (4999 INR) | CREATED→PROCESSING→SUCCESS | Dashboard + pgAdmin |
| Ledger balanced | net = 0 | SQL balance check |
| Commission (1.5%) | 75 paise deducted | ledger_entries table |
| Amount fail (1000 INR) | FAILED + reversal entries | Dashboard + SQL |
| Header fail | FAILED | Dashboard |
| Idempotency | Same payment ID returned | Run request twice |
| Dup callback | No new ledger rows | COUNT ledger_entries |
| Unknown ref | 202, silently ignored | Check gateway logs |
| API key missing | Auto-defaults in dev | Dashboard works without setting |

---

## 💻 Quick curl Reference (PowerShell)

```powershell
# Create payment
Invoke-RestMethod -Uri "http://localhost:3000/v1/payments" -Method POST `
  -Headers @{"Content-Type"="application/json";"X-API-Key"="demo_merchant_key";"Idempotency-Key"="test-$(Get-Random)"} `
  -Body '{"amount": 4999, "currency": "INR"}'

# Get payment
Invoke-RestMethod -Uri "http://localhost:3000/v1/payments/<id>" `
  -Headers @{"X-API-Key"="demo_merchant_key"}

# Get ledger entries
Invoke-RestMethod -Uri "http://localhost:3000/v1/payments/<id>/ledger" `
  -Headers @{"X-API-Key"="demo_merchant_key"}

# Health check
Invoke-RestMethod -Uri "http://localhost:3000/health"
```
