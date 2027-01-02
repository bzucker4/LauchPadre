# Launch Operations Runbook

## Health checks and pre-flight doctor

- `GET /healthz`: Process liveness and SQLite connectivity check.
- `GET /readyz`: Readiness check confirming SQLite access and (in production) that the built client `dist/index.html` is present. Configure uptime monitoring against `/readyz`.
- `SIGTERM` / `SIGINT`: Drains open HTTP requests and closes the SQLite connection cleanly.

Run configuration-only pre-flight checks before starting production:

```bash
npm run doctor              # local configuration
npm run doctor -- --public  # full public launch configuration
```

`doctor` reports presence and format only. It never prints secrets and does not verify live email delivery, Stripe webhooks, Zenodo API tokens, DNS, or legal text.

## Stripe Billing Operations

Configure `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `STRIPE_RETURN_ORIGIN`, and the applicable `STRIPE_PRICE_*` IDs (see [`.env.example`](../.env.example)).

- **Mode isolation**: Test keys (`sk_test_`/`rk_test_`) and live keys (`sk_live_`/`rk_live_`) strictly enforce matching `livemode` across prices, checkout sessions, portal sessions, subscriptions, and webhooks. Live mode requires an `https://` return origin.
- **API version pinning (optional)**: Set `STRIPE_API_VERSION` to match your Stripe webhook destination version.
- **Customer Portal**: Enable Stripe Customer Portal in your Stripe Dashboard. Optionally set `STRIPE_PORTAL_CONFIGURATION` to a specific portal configuration ID.
- **Durable checkout attempts**: Concurrent checkout requests reuse the same attempt and Stripe idempotency key (`stripe_checkout_attempts`). Customers can cancel an open checkout session from the workspace before switching plans. Unresolved attempts older than 23 hours require operator inspection against Stripe request logs before manual cleanup.
- **Webhook events**: Subscribe your endpoint (`POST /api/v1/billing/webhooks/stripe`) to:
  - `checkout.session.completed`
  - `checkout.session.async_payment_succeeded`
  - `checkout.session.async_payment_failed`
  - `customer.subscription.created`
  - `customer.subscription.updated`
  - `customer.subscription.deleted`
  - `customer.subscription.paused`
  - `customer.subscription.resumed`
  - `invoice.paid`
  - `invoice.payment_failed`
  - `charge.refunded`
  - `charge.dispute.created`
  - `radar.early_fraud_warning.created`
- **Reconciliation ordering**: `stripe_reconciliation_versions` increments a per-account generation counter so a slower, earlier webhook can never overwrite a newer plan reconciliation.
- **Operator billing reviews**: Refund, dispute, and Radar early fraud warning events insert durable rows into `stripe_billing_reviews` (they never issue automatic refunds or cancel subscriptions). The customer workspace displays a review notice while any row has `resolved_at IS NULL`. After resolving the event in Stripe, set `resolved_at` to an ISO timestamp in SQLite:
  ```sql
  UPDATE stripe_billing_reviews SET resolved_at = datetime('now') WHERE event_id = 'evt_...';
  ```

## Backup and Restore

Pause external edits to provisioned Git repositories during a backup. The backup command holds a SQLite `BEGIN IMMEDIATE` write lock while copying both SQLite and the customer Git root, preserving working files, tags, recovery refs, and symlinks without following targets.

```bash
npm run backup -- /absolute/path/workspace.db /absolute/path/new-backup --git-root /absolute/path/customer-git
npm run restore -- /absolute/path/new-backup /absolute/path/new-restore
```

- Backups must target a **new directory outside the customer Git root**.
- Each backup includes `manifest.json` with SHA-256 checksums for every file and symlink target. An `.incomplete` marker remains if backup fails.
- Restore verifies the manifest, all SHA-256 checksums, and SQLite `PRAGMA quick_check` before copying. It **refuses to overwrite** an existing directory.
- Keep backups private and encrypted off-host (they contain password hashes, sessions, and customer repositories).

To verify a restored backup before cutting over, boot a separate process pointing at the restored directory:

```bash
LAUNCHPADRE_WORKSPACE_DB=/absolute/path/new-restore/workspace.db \
LAUNCHPADRE_CUSTOMER_GIT_ROOT=/absolute/path/new-restore/customer-git \
npm start
```

## Pre-Launch External Verification Checklist

1. Have a lawyer review `docs/legal/terms-of-service.md` and `docs/legal/privacy-policy.md`, and populate all `LEGAL_*` variables.
2. Verify your sending domain in Resend, set `PUBLIC_ORIGIN`, `RESEND_API_KEY`, and `MAIL_FROM`, and test real verification + password-reset emails.
3. Run `docker build` and verify persistent volume mounts for `LAUNCHPADRE_WORKSPACE_DB` and `LAUNCHPADRE_CUSTOMER_GIT_ROOT`.
4. Verify Stripe test checkout → webhook reconciliation → Customer Portal → account deletion cancellation, then switch to live keys/prices/webhooks and run one small smoke test.
5. Verify Zenodo draft creation and publishing on `sandbox.zenodo.org` before switching to `https://zenodo.org`.
6. Set up scheduled off-host backups and uptime monitoring on `/readyz`.
