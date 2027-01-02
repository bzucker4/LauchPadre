import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { CustomerAuth } from '../src/customerAuth.ts';
import { CustomerBilling } from '../src/customerBilling.ts';

test('signed test events grant and revoke only the paying customer plan', async () => {
  Object.assign(process.env, {
    STRIPE_SECRET_KEY: 'sk_test_fixture', STRIPE_WEBHOOK_SECRET: 'whsec_fixture',
    STRIPE_RETURN_ORIGIN: 'http://127.0.0.1:3000', STRIPE_PRICE_INDIE: 'price_indie',
  });
  const db = new DatabaseSync(':memory:');
  try {
    const auth = new CustomerAuth(db);
    const a = auth.register('a@example.com', 'example-password');
    const b = auth.register('b@example.com', 'example-password');
    let subscriptions: unknown[] = [];
    let amount = 500;
    let sessions = 0;
    const request: typeof fetch = async (input, options) => {
      const url = new URL(String(input));
      if (url.pathname === '/v1/prices/price_indie') return Response.json({
        active: true, livemode: false, currency: 'usd', unit_amount: amount, billing_scheme: 'per_unit',
        recurring: { interval: 'month', interval_count: 1, usage_type: 'licensed' },
      });
      if (url.pathname === '/v1/customers') return Response.json({ id: 'cus_a' });
      if (url.pathname === '/v1/subscriptions') {
        assert.equal(url.searchParams.get('customer'), 'cus_a');
        return Response.json({ data: subscriptions, has_more: false });
      }
      assert.equal(url.pathname, '/v1/checkout/sessions');
      const body = options!.body as URLSearchParams;
      assert.equal(body.get('customer'), 'cus_a');
      assert.equal(body.get('client_reference_id'), a.id);
      assert.equal(body.get('line_items[0][price]'), 'price_indie');
      sessions++;
      return Response.json({ url: 'https://checkout.stripe.com/test' });
    };
    const billing = new CustomerBilling(db, request);
    amount = 999;
    await assert.rejects(billing.checkout(a, 'indie_solo', 'month'), /price mismatch/);
    assert.equal(sessions, 0);
    amount = 500;
    await billing.checkout(a, 'indie_solo', 'month');
    const event = (type: string) => {
      const raw = Buffer.from(JSON.stringify({ type, livemode: false, data: { object: { customer: 'cus_a' } } }));
      const t = Math.floor(Date.now() / 1000);
      const sig = createHmac('sha256', 'whsec_fixture').update(t + '.').update(raw).digest('hex');
      return { raw, signature: 't=' + t + ',v1=' + sig };
    };
    const completed = event('checkout.session.completed');
    subscriptions = [{ livemode: false, customer: 'cus_a', status: 'active', items: { data: [{ price: { id: 'price_indie' } }] } }];
    assert.equal(await billing.webhook(completed.raw, 'invalid'), 400);
    const plan = (id: string) => db.prepare('SELECT plan FROM customer_accounts WHERE id=?').get(id)?.plan;
    assert.equal(plan(a.id), 'free');
    assert.equal(await billing.webhook(completed.raw, completed.signature), 200);
    assert.equal(plan(a.id), 'indie_solo');
    assert.equal(plan(b.id), 'free');
    await assert.rejects(billing.checkout(a, 'indie_solo', 'month'), /existing subscription/);
    subscriptions = [];
    const deleted = event('customer.subscription.deleted');
    assert.equal(await billing.webhook(deleted.raw, deleted.signature), 200);
    assert.equal(await billing.webhook(completed.raw, completed.signature), 200);
    assert.equal(plan(a.id), 'free');
    assert.equal(plan(b.id), 'free');
  } finally { db.close(); }
});

test('live Stripe mode enforces https origin, live events/prices, and opens billing portal', async () => {
  const prev = {
    STRIPE_SECRET_KEY: process.env.STRIPE_SECRET_KEY,
    STRIPE_WEBHOOK_SECRET: process.env.STRIPE_WEBHOOK_SECRET,
    STRIPE_RETURN_ORIGIN: process.env.STRIPE_RETURN_ORIGIN,
    STRIPE_PRICE_INDIE: process.env.STRIPE_PRICE_INDIE,
    STRIPE_PRICE_ACADEMIC_ANNUAL: process.env.STRIPE_PRICE_ACADEMIC_ANNUAL,
  };
  const db = new DatabaseSync(':memory:');
  try {
    const auth = new CustomerAuth(db);
    const user = auth.register('live@example.com', 'example-password');

    // Live key with http://localhost origin must disable offers
    Object.assign(process.env, {
      STRIPE_SECRET_KEY: 'sk_live_fixture',
      STRIPE_WEBHOOK_SECRET: 'whsec_live_fixture',
      STRIPE_RETURN_ORIGIN: 'http://localhost:3000',
      STRIPE_PRICE_INDIE: 'price_live_indie',
      STRIPE_PRICE_ACADEMIC_ANNUAL: 'price_live_acad_yr',
    });
    const badOriginBilling = new CustomerBilling(db);
    assert.equal(badOriginBilling.mode(), 'live');
    assert.deepEqual(badOriginBilling.offers(), []);

    // Live key with https origin enables offers and enforces livemode=true
    process.env.STRIPE_RETURN_ORIGIN = 'https://app.launchpadre.dev';
    let priceLivemode = false;
    const request: typeof fetch = async (input, options) => {
      const url = new URL(String(input));
      if (url.pathname === '/v1/prices/price_live_acad_yr') {
        return Response.json({
          active: true,
          livemode: priceLivemode,
          currency: 'usd',
          unit_amount: 6900,
          billing_scheme: 'per_unit',
          recurring: { interval: 'year', interval_count: 1, usage_type: 'licensed' },
        });
      }
      if (url.pathname === '/v1/customers') return Response.json({ id: 'cus_live_1' });
      if (url.pathname === '/v1/subscriptions') {
        return Response.json({
          data: [
            {
              livemode: true,
              customer: 'cus_live_1',
              status: 'active',
              items: { data: [{ price: { id: 'price_live_acad_yr' } }] },
            },
          ],
          has_more: false,
        });
      }
      if (url.pathname === '/v1/billing_portal/sessions') {
        const body = options!.body as URLSearchParams;
        assert.equal(body.get('customer'), 'cus_live_1');
        assert.equal(body.get('return_url'), 'https://app.launchpadre.dev/');
        return Response.json({ url: 'https://billing.stripe.com/p/session/test_portal' });
      }
      if (url.pathname === '/v1/checkout/sessions') {
        return Response.json({ url: 'https://checkout.stripe.com/c/pay/cs_live_1' });
      }
      throw new Error(`Unexpected Stripe route: ${url.pathname}`);
    };

    const billing = new CustomerBilling(db, request);
    assert.equal(billing.offers().some(o => o.plan === 'academic_tier' && o.interval === 'year'), true);

    // Test-mode price must be rejected in live mode
    await assert.rejects(billing.checkout(user, 'academic_tier', 'year'), /price mismatch/);

    // Map customer and verify test-mode webhook is rejected while live-mode upgrades to academic_tier
    db.prepare('INSERT INTO stripe_customer_accounts (account_id, stripe_customer_id) VALUES (?,?)').run(
      user.id,
      'cus_live_1'
    );
    const sign = (livemode: boolean) => {
      const raw = Buffer.from(
        JSON.stringify({ type: 'checkout.session.completed', livemode, data: { object: { customer: 'cus_live_1' } } })
      );
      const t = Math.floor(Date.now() / 1000);
      const sig = createHmac('sha256', 'whsec_live_fixture').update(t + '.').update(raw).digest('hex');
      return { raw, sig: `t=${t},v1=${sig}` };
    };
    const testEvt = sign(false);
    assert.equal(await billing.webhook(testEvt.raw, testEvt.sig), 400);
    const liveEvt = sign(true);
    assert.equal(await billing.webhook(liveEvt.raw, liveEvt.sig), 200);
    assert.equal(db.prepare('SELECT plan FROM customer_accounts WHERE id=?').get(user.id)?.plan, 'academic_tier');

    // Billing portal works for mapped customer
    assert.equal(billing.hasBillingAccount(user.id), true);
    const portal = await billing.portal(user);
    assert.equal(portal.url, 'https://billing.stripe.com/p/session/test_portal');
  } finally {
    db.close();
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test('durable checkout attempts, cancellation, risk reviews, and out-of-order webhook protection', async () => {
  const prev = {
    STRIPE_SECRET_KEY: process.env.STRIPE_SECRET_KEY,
    STRIPE_WEBHOOK_SECRET: process.env.STRIPE_WEBHOOK_SECRET,
    STRIPE_RETURN_ORIGIN: process.env.STRIPE_RETURN_ORIGIN,
    STRIPE_PRICE_INDIE: process.env.STRIPE_PRICE_INDIE,
    STRIPE_PRICE_ACADEMIC: process.env.STRIPE_PRICE_ACADEMIC,
    STRIPE_API_VERSION: process.env.STRIPE_API_VERSION,
    STRIPE_PORTAL_CONFIGURATION: process.env.STRIPE_PORTAL_CONFIGURATION,
  };
  Object.assign(process.env, {
    STRIPE_SECRET_KEY: 'sk_test_hardening',
    STRIPE_WEBHOOK_SECRET: 'whsec_hardening',
    STRIPE_RETURN_ORIGIN: 'http://127.0.0.1:3000',
    STRIPE_PRICE_INDIE: 'price_indie_m',
    STRIPE_PRICE_ACADEMIC: 'price_acad_m',
    STRIPE_API_VERSION: '2026-01-01.test',
    STRIPE_PORTAL_CONFIGURATION: 'bpc_test_1',
  });
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('PRAGMA foreign_keys = ON;');
    const auth = new CustomerAuth(db);
    const user = auth.register('hardened@example.com', 'example-password');
    let createdSessions = 0;
    let expiredCalls = 0;
    const idempotencyKeys: string[] = [];
    let sessionStatus = 'open';
    let blockNextSub = false;
    let releaseFirstSub!: () => void;
    let firstSubStarted!: () => void;
    const firstSubBlocked = new Promise<void>(resolve => {
      releaseFirstSub = resolve;
    });
    const slowSubHit = new Promise<void>(resolve => {
      firstSubStarted = resolve;
    });

    const request: typeof fetch = async (input, options) => {
      const url = new URL(String(input));
      const headers = (options?.headers || {}) as Record<string, string>;
      assert.equal(headers['Stripe-Version'], '2026-01-01.test');

      if (url.pathname === '/v1/prices/price_indie_m') {
        return Response.json({
          active: true, livemode: false, currency: 'usd', unit_amount: 500, billing_scheme: 'per_unit',
          recurring: { interval: 'month', interval_count: 1, usage_type: 'licensed' },
        });
      }
      if (url.pathname === '/v1/prices/price_acad_m') {
        return Response.json({
          active: true, livemode: false, currency: 'usd', unit_amount: 900, billing_scheme: 'per_unit',
          recurring: { interval: 'month', interval_count: 1, usage_type: 'licensed' },
        });
      }
      if (url.pathname === '/v1/customers') return Response.json({ id: 'cus_hardened' });
      if (url.pathname === '/v1/checkout/sessions' && options?.body) {
        createdSessions++;
        idempotencyKeys.push(headers['Idempotency-Key']);
        return Response.json({
          id: 'cs_open_1', livemode: false, customer: 'cus_hardened', status: 'open',
          url: 'https://checkout.stripe.com/c/pay/cs_open_1',
        });
      }
      if (url.pathname === '/v1/checkout/sessions/cs_open_1') {
        return Response.json({
          id: 'cs_open_1', livemode: false, customer: 'cus_hardened', status: sessionStatus,
          url: 'https://checkout.stripe.com/c/pay/cs_open_1',
        });
      }
      if (url.pathname === '/v1/checkout/sessions/cs_open_1/expire') {
        expiredCalls++;
        sessionStatus = 'expired';
        return Response.json({ id: 'cs_open_1', status: 'expired' });
      }
      if (url.pathname === '/v1/charges/ch_dispute_1') {
        return Response.json({ id: 'ch_dispute_1', customer: 'cus_hardened' });
      }
      if (url.pathname === '/v1/billing_portal/sessions') {
        const body = options!.body as URLSearchParams;
        assert.equal(body.get('configuration'), 'bpc_test_1');
        return Response.json({ livemode: false, url: 'https://billing.stripe.com/p/session/hardened' });
      }
      if (url.pathname === '/v1/subscriptions') {
        if (blockNextSub) {
          blockNextSub = false;
          firstSubStarted();
          // Slow first webhook returns active indie_solo AFTER newer webhook already downgraded to free
          await firstSubBlocked;
          return Response.json({
            data: [{ livemode: false, customer: 'cus_hardened', status: 'active', items: { data: [{ price: { id: 'price_indie_m' } }] } }],
            has_more: false,
          });
        }
        return Response.json({ data: [], has_more: false });
      }
      throw new Error(`Unexpected Stripe route: ${url.pathname}`);
    };

    const billing = new CustomerBilling(db, request);
    // Start checkout: creates durable attempt and stores cs_open_1
    const first = await billing.checkout(user, 'indie_solo', 'month');
    assert.equal(first.url, 'https://checkout.stripe.com/c/pay/cs_open_1');
    assert.equal(billing.hasOpenCheckout(user.id), true);

    // Repeating same plan reuses open session without creating a new Stripe session
    const second = await billing.checkout(user, 'indie_solo', 'month');
    assert.equal(second.url, first.url);
    assert.equal(createdSessions, 1);

    // Switching to another plan while open checkout exists is rejected
    await assert.rejects(billing.checkout(user, 'academic_tier', 'month'), /Cancel your open checkout/);

    // Cancel open checkout expires it and clears attempt
    await billing.cancelCheckout(user);
    assert.equal(expiredCalls, 1);
    assert.equal(billing.hasOpenCheckout(user.id), false);

    // Stale >23h interrupted attempt without session_id blocks automatic retry
    db.prepare('INSERT INTO stripe_checkout_attempts VALUES (?,?,?,?,?)').run(
      user.id, 'stale-attempt', 'price_indie_m', null, Date.now() - 24 * 60 * 60_000
    );
    await assert.rejects(billing.checkout(user, 'indie_solo', 'month'), /operator reconciliation/);
    db.prepare('DELETE FROM stripe_checkout_attempts WHERE account_id=?').run(user.id);

    // Portal passes configured STRIPE_PORTAL_CONFIGURATION
    const portal = await billing.portal(user);
    assert.equal(portal.url, 'https://billing.stripe.com/p/session/hardened');

    const signEvent = (payload: Record<string, unknown>) => {
      const raw = Buffer.from(JSON.stringify({ livemode: false, ...payload }));
      const t = Math.floor(Date.now() / 1000);
      const sig = createHmac('sha256', 'whsec_hardening').update(t + '.').update(raw).digest('hex');
      return { raw, sig: `t=${t},v1=${sig}` };
    };

    // Out-of-order reconciliation: slow first webhook (indie_solo) must NOT overwrite newer webhook (free)
    const slowEvt = signEvent({ id: 'evt_slow', type: 'invoice.paid', data: { object: { customer: 'cus_hardened' } } });
    const fastEvt = signEvent({ id: 'evt_fast', type: 'customer.subscription.paused', data: { object: { customer: 'cus_hardened' } } });
    blockNextSub = true;
    const slowPromise = billing.webhook(slowEvt.raw, slowEvt.sig);
    await slowSubHit;
    assert.equal(await billing.webhook(fastEvt.raw, fastEvt.sig), 200);
    releaseFirstSub();
    assert.equal(await slowPromise, 200);
    assert.equal(db.prepare('SELECT plan FROM customer_accounts WHERE id=?').get(user.id)?.plan, 'free');

    // Risk event resolves customer via charge lookup and records durable billing review
    const disputeEvt = signEvent({
      id: 'evt_dispute_1',
      type: 'charge.dispute.created',
      data: { object: { id: 'dp_1', charge: 'ch_dispute_1' } },
    });
    assert.equal(await billing.webhook(disputeEvt.raw, disputeEvt.sig), 200);
    assert.equal(billing.hasPendingReview(user.id), true);
    const reviews = billing.billingReviews(user.id);
    assert.equal(reviews.length, 1);
    assert.equal(reviews[0].event_id, 'evt_dispute_1');
    assert.equal(reviews[0].event_type, 'charge.dispute.created');
    assert.equal(reviews[0].resolved_at, null);

    // Resolving review clears pending flag
    db.prepare('UPDATE stripe_billing_reviews SET resolved_at=? WHERE event_id=?').run(
      new Date().toISOString(),
      'evt_dispute_1'
    );
    assert.equal(billing.hasPendingReview(user.id), false);
  } finally {
    db.close();
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});
