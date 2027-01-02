import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { PLANS } from './plans.ts';

type CheckoutAttempt = {
  account_id: string;
  attempt_id: string;
  price_id: string;
  session_id: string | null;
  created_at: number;
};

export type BillingReview = {
  event_id: string;
  event_type: string;
  object_id: string;
  created_at: string;
  resolved_at: string | null;
};

const LIFECYCLE_EVENTS = [
  'checkout.session.completed',
  'checkout.session.async_payment_succeeded',
  'checkout.session.async_payment_failed',
  'customer.subscription.created',
  'customer.subscription.updated',
  'customer.subscription.deleted',
  'customer.subscription.paused',
  'customer.subscription.resumed',
  'invoice.paid',
  'invoice.payment_failed',
] as const;

const RISK_EVENTS = [
  'charge.refunded',
  'charge.dispute.created',
  'radar.early_fraud_warning.created',
] as const;

export class CustomerBilling {
  private key = process.env.STRIPE_SECRET_KEY || '';
  private secret = process.env.STRIPE_WEBHOOK_SECRET || '';
  private origin = process.env.STRIPE_RETURN_ORIGIN || '';
  private apiVersion = (process.env.STRIPE_API_VERSION || '').trim();
  private portalConfig = (process.env.STRIPE_PORTAL_CONFIGURATION || '').trim();
  private prices = [
    { plan: 'indie_solo', interval: 'month', id: process.env.STRIPE_PRICE_INDIE },
    { plan: 'indie_solo', interval: 'year', id: process.env.STRIPE_PRICE_INDIE_ANNUAL },
    { plan: 'academic_tier', interval: 'month', id: process.env.STRIPE_PRICE_ACADEMIC },
    { plan: 'academic_tier', interval: 'year', id: process.env.STRIPE_PRICE_ACADEMIC_ANNUAL },
  ] as const;

  constructor(private db: DatabaseSync, private request = fetch) {
    db.exec(`CREATE TABLE IF NOT EXISTS stripe_customer_accounts (
      account_id TEXT PRIMARY KEY REFERENCES customer_accounts(id) ON DELETE CASCADE,
      stripe_customer_id TEXT NOT NULL UNIQUE
    );
    CREATE TABLE IF NOT EXISTS stripe_checkout_attempts (
      account_id TEXT PRIMARY KEY REFERENCES customer_accounts(id) ON DELETE CASCADE,
      attempt_id TEXT NOT NULL UNIQUE,
      price_id TEXT NOT NULL,
      session_id TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS stripe_reconciliation_versions (
      account_id TEXT PRIMARY KEY REFERENCES customer_accounts(id) ON DELETE CASCADE,
      generation INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS stripe_billing_reviews (
      event_id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL REFERENCES customer_accounts(id) ON DELETE CASCADE,
      event_type TEXT NOT NULL,
      object_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      resolved_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_stripe_reviews_account ON stripe_billing_reviews(account_id, resolved_at);`);
  }

  mode(): 'live' | 'test' | null {
    if (!this.secret.startsWith('whsec_')) return null;
    if (/^(sk|rk)_live_/.test(this.key)) return 'live';
    if (/^(sk|rk)_test_/.test(this.key)) return 'test';
    return null;
  }

  private get livemode(): boolean {
    return this.mode() === 'live';
  }

  private configured() {
    return this.mode() !== null;
  }

  private validOrigin(): URL | null {
    if (!this.origin) return null;
    try {
      const origin = new URL(this.origin);
      if (origin.origin !== this.origin) return null;
      if (origin.protocol === 'https:') return origin;
      if (!this.livemode && origin.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(origin.hostname)) {
        return origin;
      }
      return null;
    } catch {
      return null;
    }
  }

  private getAttempt(accountId: string): CheckoutAttempt | undefined {
    return this.db
      .prepare('SELECT account_id, attempt_id, price_id, session_id, created_at FROM stripe_checkout_attempts WHERE account_id=?')
      .get(accountId) as CheckoutAttempt | undefined;
  }

  offers() {
    return this.configured() && this.validOrigin()
      ? this.prices
          .filter(p => p.id?.startsWith('price_'))
          .map(p => ({
            plan: p.plan,
            interval: p.interval,
            name: PLANS[p.plan].name,
            cents: p.interval === 'month' ? PLANS[p.plan].monthly : PLANS[p.plan].annual,
          }))
      : [];
  }

  hasBillingAccount(accountId: string): boolean {
    if (!this.configured() || !this.validOrigin()) return false;
    return Boolean(
      this.db.prepare('SELECT 1 FROM stripe_customer_accounts WHERE account_id=?').get(accountId)
    );
  }

  hasOpenCheckout(accountId: string): boolean {
    return Boolean(this.getAttempt(accountId)?.session_id);
  }

  hasPendingReview(accountId: string): boolean {
    return Boolean(
      this.db
        .prepare('SELECT 1 FROM stripe_billing_reviews WHERE account_id=? AND resolved_at IS NULL LIMIT 1')
        .get(accountId)
    );
  }

  billingReviews(accountId: string): BillingReview[] {
    return this.db
      .prepare(
        'SELECT event_id, event_type, object_id, created_at, resolved_at FROM stripe_billing_reviews WHERE account_id=? ORDER BY created_at DESC, event_id'
      )
      .all(accountId) as BillingReview[];
  }

  /**
   * Deletes the account's Stripe customer, which cancels its subscriptions immediately.
   * No-op when the account never started checkout. Throws if billing cannot be reached so the
   * caller can stop before anything irreversible happens.
   */
  async deleteStripeCustomer(accountId: string): Promise<void> {
    const mapping = this.db
      .prepare('SELECT stripe_customer_id FROM stripe_customer_accounts WHERE account_id=?')
      .get(accountId) as { stripe_customer_id: string } | undefined;
    if (!mapping) return;
    if (!this.configured()) throw new Error('Billing is not configured, so the subscription cannot be cancelled');
    try {
      await this.stripe('customers/' + encodeURIComponent(mapping.stripe_customer_id), undefined, undefined, 'DELETE');
    } catch (error) {
      if ((error as { status?: number }).status === 404) return; // already gone
      throw error;
    }
  }

  private async stripe(route: string, body?: URLSearchParams, idempotencyKey?: string, method?: 'DELETE') {
    const headers: Record<string, string> = {
      Authorization: 'Bearer ' + this.key,
    };
    if (this.apiVersion) headers['Stripe-Version'] = this.apiVersion;
    if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
    const response = await this.request('https://api.stripe.com/v1/' + route, {
      method: method ?? (body ? 'POST' : 'GET'),
      body,
      redirect: 'error',
      headers,
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw Object.assign(new Error('Stripe request failed'), { status: response.status });
    return response.json();
  }

  private checkoutUrl(session: { url?: unknown }) {
    if (typeof session.url !== 'string' || new URL(session.url).origin !== 'https://checkout.stripe.com') {
      throw new Error('Invalid checkout URL');
    }
    return { url: session.url };
  }

  async checkout(account: { id: string; email: string }, plan: string, interval: string) {
    const offer = this.offers().find(p => p.plan === plan && p.interval === interval);
    const price = this.prices.find(p => p.plan === plan && p.interval === interval)?.id;
    if (!offer || !price) throw new Error('Checkout unavailable');
    const origin = this.validOrigin();
    if (!origin) throw new Error('Invalid Stripe return origin');
    const expectedLivemode = this.livemode;
    const details = await this.stripe('prices/' + encodeURIComponent(price));
    if (
      !details.active ||
      details.livemode !== expectedLivemode ||
      details.currency !== 'usd' ||
      details.unit_amount !== offer.cents ||
      details.recurring?.interval !== interval ||
      details.recurring?.interval_count !== 1 ||
      details.recurring?.usage_type !== 'licensed' ||
      details.billing_scheme !== 'per_unit'
    ) {
      throw new Error('Stripe price mismatch');
    }
    let mapping = this.db
      .prepare('SELECT stripe_customer_id FROM stripe_customer_accounts WHERE account_id=?')
      .get(account.id);
    if (!mapping) {
      const customer = await this.stripe(
        'customers',
        new URLSearchParams({ email: account.email, 'metadata[launchpadre_account]': account.id }),
        'launchpadre-customer-' + account.id
      );
      if (typeof customer.id !== 'string' || !customer.id.startsWith('cus_')) {
        throw new Error('Invalid Stripe customer');
      }
      this.db
        .prepare('INSERT INTO stripe_customer_accounts VALUES (?,?) ON CONFLICT(account_id) DO NOTHING')
        .run(account.id, customer.id);
      mapping = this.db
        .prepare('SELECT stripe_customer_id FROM stripe_customer_accounts WHERE account_id=?')
        .get(account.id);
    }
    const customer = String(mapping!.stripe_customer_id);
    const subscriptions = await this.subscriptions(customer);
    if (subscriptions.some(s => !['canceled', 'incomplete_expired'].includes(s.status))) {
      throw new Error('Manage the existing subscription in Stripe');
    }

    let attempt = this.getAttempt(account.id);
    if (attempt?.session_id) {
      const session = await this.stripe('checkout/sessions/' + encodeURIComponent(attempt.session_id));
      if (session.customer !== customer || (session.livemode !== undefined && session.livemode !== expectedLivemode)) {
        throw new Error('Invalid checkout session');
      }
      if (session.status === 'open') {
        if (attempt.price_id !== price) {
          throw new Error('Cancel your open checkout before choosing another plan');
        }
        return this.checkoutUrl(session);
      }
      if (session.status === 'complete') {
        const sub =
          typeof session.subscription === 'string'
            ? await this.stripe('subscriptions/' + encodeURIComponent(session.subscription))
            : null;
        if (!sub || !['canceled', 'incomplete_expired'].includes(sub.status)) {
          throw new Error('Manage the existing subscription in Stripe');
        }
      } else if (session.status !== 'expired') {
        throw new Error('Checkout status is unavailable');
      }
      this.db
        .prepare('DELETE FROM stripe_checkout_attempts WHERE account_id=? AND attempt_id=?')
        .run(account.id, attempt.attempt_id);
      attempt = undefined;
    }

    if (attempt && Date.now() - attempt.created_at > 23 * 60 * 60_000) {
      throw new Error('An interrupted checkout needs operator reconciliation before retrying');
    }

    this.db
      .prepare('INSERT OR IGNORE INTO stripe_checkout_attempts (account_id, attempt_id, price_id, session_id, created_at) VALUES (?,?,?,NULL,?)')
      .run(account.id, randomUUID(), price, Date.now());
    attempt = this.getAttempt(account.id)!;
    if (attempt.price_id !== price) {
      throw new Error('Cancel your open checkout before choosing another plan');
    }

    const session = await this.stripe(
      'checkout/sessions',
      new URLSearchParams({
        mode: 'subscription',
        customer,
        client_reference_id: account.id,
        'line_items[0][price]': price,
        'line_items[0][quantity]': '1',
        success_url: origin.origin + '/?checkout=success',
        cancel_url: origin.origin + '/?checkout=canceled',
      }),
      'launchpadre-checkout-' + attempt.attempt_id
    );
    if (session.livemode !== undefined && session.livemode !== expectedLivemode) {
      throw new Error('Invalid checkout session mode');
    }
    if (typeof session.id === 'string' && session.id.startsWith('cs_')) {
      this.db
        .prepare('UPDATE stripe_checkout_attempts SET session_id=? WHERE account_id=? AND attempt_id=?')
        .run(session.id, account.id, attempt.attempt_id);
    }
    return this.checkoutUrl(session);
  }

  async cancelCheckout(account: { id: string }) {
    const attempt = this.getAttempt(account.id);
    const mapping = this.db
      .prepare('SELECT stripe_customer_id FROM stripe_customer_accounts WHERE account_id=?')
      .get(account.id) as { stripe_customer_id: string } | undefined;
    if (!this.configured() || !mapping || !attempt?.session_id) {
      throw new Error('No cancellable checkout is available');
    }
    const route = 'checkout/sessions/' + encodeURIComponent(attempt.session_id);
    const session = await this.stripe(route);
    if (
      session.customer !== mapping.stripe_customer_id ||
      (session.livemode !== undefined && session.livemode !== this.livemode)
    ) {
      throw new Error('Invalid checkout customer');
    }
    if (session.status === 'open') {
      await this.stripe(route + '/expire', new URLSearchParams(), 'launchpadre-expire-' + attempt.attempt_id);
    } else if (session.status !== 'expired') {
      throw new Error('This checkout has already completed');
    }
    this.db
      .prepare('DELETE FROM stripe_checkout_attempts WHERE account_id=? AND attempt_id=?')
      .run(account.id, attempt.attempt_id);
    return { status: 'canceled' };
  }

  async portal(account: { id: string }) {
    if (!this.configured()) throw new Error('Billing unavailable');
    const origin = this.validOrigin();
    if (!origin) throw new Error('Invalid Stripe return origin');
    const mapping = this.db
      .prepare('SELECT stripe_customer_id FROM stripe_customer_accounts WHERE account_id=?')
      .get(account.id) as { stripe_customer_id: string } | undefined;
    if (!mapping) throw new Error('No Stripe billing profile exists for this account');
    const body = new URLSearchParams({
      customer: mapping.stripe_customer_id,
      return_url: origin.origin + '/',
    });
    if (this.portalConfig) body.set('configuration', this.portalConfig);
    const session = await this.stripe('billing_portal/sessions', body);
    if (
      typeof session.url !== 'string' ||
      new URL(session.url).origin !== 'https://billing.stripe.com' ||
      (session.livemode !== undefined && session.livemode !== this.livemode)
    ) {
      throw new Error('Invalid billing portal URL');
    }
    return { url: session.url };
  }

  private async subscriptions(customer: string) {
    const items: any[] = [];
    let cursor: string | undefined;
    do {
      const query = new URLSearchParams({ customer, status: 'all', limit: '100' });
      if (cursor) query.set('starting_after', cursor);
      const page = await this.stripe('subscriptions?' + query);
      if (!Array.isArray(page.data)) throw new Error('Invalid Stripe subscription response');
      items.push(...page.data);
      cursor = page.has_more ? page.data.at(-1)?.id : undefined;
      if (page.has_more && !cursor) throw new Error('Invalid Stripe pagination');
    } while (cursor);
    return items;
  }

  async webhook(raw: Buffer, header: string): Promise<number> {
    if (!this.configured()) return 503;
    const fields = header.split(',').map(part => part.trim());
    const stamp = fields.find(part => part.startsWith('t='))?.slice(2) || '';
    if (!/^\d+$/.test(stamp) || Math.abs(Date.now() / 1000 - Number(stamp)) > 300) return 400;
    const expected = createHmac('sha256', this.secret).update(stamp + '.').update(raw).digest();
    if (
      !fields.some(
        part => /^v1=[a-f0-9]{64}$/i.test(part) && timingSafeEqual(expected, Buffer.from(part.slice(3), 'hex'))
      )
    ) {
      return 400;
    }
    let event;
    try {
      event = JSON.parse(raw.toString('utf8'));
    } catch {
      return 400;
    }
    const expectedLivemode = this.livemode;
    if (event?.livemode !== expectedLivemode) return 400;
    const isLifecycle = (LIFECYCLE_EVENTS as readonly string[]).includes(event.type);
    const isRisk = (RISK_EVENTS as readonly string[]).includes(event.type);
    if (!isLifecycle && !isRisk) return 200;

    const object = event.data?.object;
    let customer = object?.customer;
    if (isRisk && typeof customer !== 'string' && typeof object?.charge === 'string') {
      const charge = await this.stripe('charges/' + encodeURIComponent(object.charge));
      customer = charge?.customer;
    }
    if (typeof customer !== 'string') return 400;
    const owner = this.db
      .prepare('SELECT account_id FROM stripe_customer_accounts WHERE stripe_customer_id=?')
      .get(customer) as { account_id: string } | undefined;
    if (!owner) return 200;

    if (isRisk) {
      if (typeof event.id !== 'string' || typeof object?.id !== 'string') return 400;
      this.db
        .prepare(
          'INSERT OR IGNORE INTO stripe_billing_reviews (event_id, account_id, event_type, object_id, created_at) VALUES (?,?,?,?,?)'
        )
        .run(event.id, owner.account_id, event.type, object.id, new Date().toISOString());
    }

    const version = this.db
      .prepare(
        `INSERT INTO stripe_reconciliation_versions (account_id, generation) VALUES (?, 1)
         ON CONFLICT(account_id) DO UPDATE SET generation = generation + 1 RETURNING generation`
      )
      .get(owner.account_id) as { generation: number };

    const subscriptions = await this.subscriptions(customer);
    const activePrices = new Set(
      subscriptions
        .filter(
          s => s.livemode === expectedLivemode && s.customer === customer && ['active', 'trialing'].includes(s.status)
        )
        .flatMap(s => s.items?.data?.map((item: any) => item.price?.id) || [])
    );
    const matching = this.prices.filter(p => p.id && activePrices.has(p.id));
    const plan = matching.some(p => p.plan === 'academic_tier')
      ? 'academic_tier'
      : matching.length
        ? 'indie_solo'
        : 'free';

    // Only apply if no newer reconciliation started while waiting on Stripe.
    this.db
      .prepare(
        `UPDATE customer_accounts SET plan=? WHERE id=? AND EXISTS
         (SELECT 1 FROM stripe_reconciliation_versions WHERE account_id=? AND generation=?)`
      )
      .run(plan, owner.account_id, owner.account_id, version.generation);

    return 200;
  }
}
