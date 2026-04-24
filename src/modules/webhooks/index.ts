/**
 * Webhooks module — DEFERRED (junior track)
 * ─────────────────────────────────────────
 * Merchant-facing signed webhooks notify the merchant when their
 * payment reaches a terminal state (SUCCESS or FAILED).
 *
 * Deferred because:
 *   • Not required for the happy-path end-to-end demo.
 *   • Would add a signed HTTP dispatch queue and retry mechanism that
 *     is out of scope for this timebox.
 *
 * When implemented:
 *   1. PaymentService emits an event (or calls WebhookService directly)
 *      on terminal state transitions.
 *   2. WebhookService signs the payload with HMAC-SHA256 using a
 *      per-merchant secret and POSTs to the merchant's registered URL.
 *   3. Retries with exponential backoff (3 attempts) via a job table
 *      or BullMQ queue.
 *   4. Merchant verifies: X-Webhook-Signature = HMAC(secret, body).
 *
 * A mock receiver endpoint (GET /webhook-receiver) is sufficient
 * for the demo — log the payload and return 200.
 */

export {};
