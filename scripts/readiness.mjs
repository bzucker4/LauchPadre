import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';

const publicLaunch = process.argv.includes('--public');
const nodeMajor = Number(process.versions.node.split('.')[0]);
const nodeMinor = Number(process.versions.node.split('.')[1]);
const gitRoot = (process.env.LAUNCHPADRE_CUSTOMER_GIT_ROOT || '').trim();
const stripeKey = (process.env.STRIPE_SECRET_KEY || '').trim();
const stripeWebhook = (process.env.STRIPE_WEBHOOK_SECRET || '').trim();
const stripeOrigin = (process.env.STRIPE_RETURN_ORIGIN || '').trim();
const zenodoBase = (process.env.ZENODO_BASE_URL || 'https://sandbox.zenodo.org').trim().replace(/\/+$/, '');
const zenodoToken = (process.env.ZENODO_ACCESS_TOKEN || '').trim();

let publicOrigin;
try {
  publicOrigin = new URL((process.env.PUBLIC_ORIGIN || '').trim());
} catch {}

const validExactHttpsOrigin = (url) =>
  Boolean(url && url.protocol === 'https:' && url.pathname === '/' && !url.search && !url.hash && !url.username && !url.password);

const isEmail = (value) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test((value || '').trim());

const anyPriceConfigured = [
  process.env.STRIPE_PRICE_INDIE,
  process.env.STRIPE_PRICE_INDIE_ANNUAL,
  process.env.STRIPE_PRICE_ACADEMIC,
  process.env.STRIPE_PRICE_ACADEMIC_ANNUAL,
].some((value) => (value || '').startsWith('price_'));

const legalVars = [
  'LEGAL_COMPANY',
  'LEGAL_ADDRESS',
  'LEGAL_CONTACT_EMAIL',
  'LEGAL_GOVERNING_LAW',
  'LEGAL_EFFECTIVE_DATE',
  'LEGAL_HOSTING_PROVIDER',
  'LEGAL_LOG_RETENTION',
  'LEGAL_BACKUP_RETENTION',
];

const checks = {
  node_22_14_or_newer: nodeMajor > 22 || (nodeMajor === 22 && nodeMinor >= 14),
  built_client: fs.existsSync(new URL('../dist/index.html', import.meta.url)),
  administrator_token: (process.env.LAUNCHPADRE_ACCESS_TOKEN || '').length >= 32,
  webhook_secret: (process.env.WEBHOOK_SECRET || '').length >= 32,
  customer_git_directory_valid_if_set:
    !gitRoot || (path.isAbsolute(gitRoot) && fs.existsSync(gitRoot) && fs.statSync(gitRoot).isDirectory()),
  zenodo_base_url_allowed: ['https://sandbox.zenodo.org', 'https://zenodo.org'].includes(zenodoBase),
};

if (publicLaunch) {
  Object.assign(checks, {
    public_https_origin: validExactHttpsOrigin(publicOrigin),
    resend_api_key_configured: Boolean((process.env.RESEND_API_KEY || '').trim()),
    mail_from_configured: Boolean((process.env.MAIL_FROM || '').trim()),
    legal_fields_configured: legalVars.every((key) => Boolean((process.env[key] || '').trim())),
    legal_contact_email_valid: isEmail(process.env.LEGAL_CONTACT_EMAIL || ''),
    live_stripe_key: /^(rk|sk)_live_/.test(stripeKey),
    stripe_webhook_configured: stripeWebhook.startsWith('whsec_'),
    stripe_price_configured: anyPriceConfigured,
    stripe_return_matches_public_origin: Boolean(publicOrigin && stripeOrigin === publicOrigin.origin),
  });
  if (zenodoToken) {
    checks.zenodo_production_url_for_live = zenodoBase === 'https://zenodo.org';
  }
}

console.log(
  JSON.stringify(
    {
      configuration_only: true,
      profile: publicLaunch ? 'public' : 'local',
      checks,
      note: 'Presence and format checks only. Does not test live Stripe, Resend, Zenodo, DNS, or legal text.',
    },
    null,
    2
  )
);
process.exitCode = Object.values(checks).every(Boolean) ? 0 : 1;
