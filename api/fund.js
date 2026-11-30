// Live total for the "raised so far" tracker on the home page.
//
//   GET /api/fund  ->  200 { raised, goal, asOfDate }   (whole dollars; asOfDate is YYYY-MM-DD, Eastern)
//                  ->  503 { error: 'unavailable' }      (the page keeps its built-in figure)
//
// raised = FUND_BASELINE_CENTS (money in the fund before online giving began)
//        + the net of every counted Stripe balance transaction since ONLINE_SINCE:
//          gifts after Stripe's processing fees, minus refunds, disputes and
//          other Stripe fees. Bank (ACH) gifts count only once the bank confirms
//          them. Payouts to the bank are ignored, since moving money doesn't
//          change what was raised.
//
// The restricted key needs Balance: Read and Balance transaction sources: Read.
// Without them Stripe refuses the call, this returns 503, and the page shows
// the figure built into index.html.
//
// Stripe usage: each warm instance asks Stripe at most once per MEMO_MS, all
// requests on the instance share that one call, and Vercel's edge caches the
// answer for CACHE_OK. Stripe limits read requests on low-volume accounts, and
// donations share the account's rate limit, so keep these generous. Nothing
// here identifies a donor; the total is rounded to whole dollars.
import Stripe from 'stripe';

// To add money raised outside Stripe (for example a check), raise
// FUND_BASELINE_CENTS here and FUND_RAISED in index.html in the same deploy.
const FUND_BASELINE_CENTS = 250000; // $2,500 raised before online giving (Josh, 2026-11-30)
const ONLINE_SINCE = Date.UTC(2026, 10, 30, 5, 0, 0) / 1000; // 2026-11-30 00:00 Eastern
const FUND_GOAL_DOLLARS = 50000;

// Balance transaction types that change the money raised. Everything else
// (payouts, transfers, top-ups, reserves, unreconciled bank transfers) is ignored.
const COUNTED_TYPES = new Set([
  'charge',                 // card, Apple Pay, Google Pay and Link card gifts (net of the fee)
  'payment',                // bank (ACH) and Link bank gifts, recorded when they start (see pendingBankTxnIds)
  'refund',
  'refund_failure',         // a card refund that failed; Stripe put the money back
  'payment_refund',
  'payment_failure_refund', // a pending bank payment that failed
  'payment_reversal',
  'adjustment',             // disputes, dispute fees and their reversals
  'stripe_fee',             // Stripe fees billed separately (Billing, Invoicing)
  'stripe_fx_fee',
  'tax_fee',
  'contribution',           // Stripe Climate, if ever turned on
  'climate_order_purchase',
  'climate_order_refund',
]);
const MAX_TRANSACTIONS = 20000; // a safety stop; far above any realistic year
const BANK_WINDOW_S = 14 * 86400; // bank payments settle within 4 business days; 14 days is a wide margin

const MEMO_MS = 5 * 60 * 1000;   // a warm instance asks Stripe at most once per 5 minutes
const ERROR_MEMO_MS = 60 * 1000; // after a failure, wait a minute before asking again
const CACHE_OK = 'public, max-age=0, s-maxage=300, stale-while-revalidate=600, stale-if-error=86400';
const CACHE_STALE = 'public, max-age=0, s-maxage=60';

function json(status, body, cacheControl) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': cacheControl },
  });
}

function log(level, event, fields) {
  console[level](JSON.stringify({ event, ...fields }));
}

// Same rule as api/donate.js: a live key only in production, a test key everywhere else.
function stripeKey() {
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key) return null;
  const production = process.env.VERCEL_ENV === 'production';
  const ok = production ? /^(sk|rk)_live_/.test(key) : /^(sk|rk)_test_/.test(key);
  if (!ok) {
    log('error', 'stripe_key_mode_mismatch', { vercelEnv: process.env.VERCEL_ENV || null });
    return null;
  }
  return key;
}

function easternDate(date) {
  // en-CA formats as YYYY-MM-DD.
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}

// A bank (ACH) gift gets a `payment` balance transaction when it starts, up to
// 4 business days before the bank confirms it. Returns the ids of those whose
// payment is still pending, so they aren't counted yet. If one later fails,
// its payment is no longer pending and its `payment_failure_refund` cancels it.
export async function pendingBankTxnIds(stripe, since = ONLINE_SINCE, nowS = Math.floor(Date.now() / 1000)) {
  const ids = new Set();
  const from = Math.max(since, nowS - BANK_WINDOW_S);
  for await (const txn of stripe.balanceTransactions.list({
    type: 'payment',
    created: { gte: from },
    limit: 100,
    expand: ['data.source'],
  })) {
    const source = txn.source;
    if (source && typeof source === 'object' && source.status === 'pending') ids.add(txn.id);
  }
  return ids;
}

// Sum the net of the counted balance transactions since `since` (Unix seconds), in cents.
export async function onlineNetCents(stripe, since = ONLINE_SINCE) {
  const pending = await pendingBankTxnIds(stripe, since);
  let net = 0;
  let seen = 0;
  for await (const txn of stripe.balanceTransactions.list({ created: { gte: since }, limit: 100 })) {
    seen += 1;
    if (seen > MAX_TRANSACTIONS) throw new Error('too_many_transactions');
    if (txn.currency !== 'usd' || !COUNTED_TYPES.has(txn.type) || pending.has(txn.id)) continue;
    if (txn.balance_type === 'fee_credits') continue; // paid from Stripe fee credits, not from the fund
    net += txn.net;
  }
  return net;
}

async function computeTotal() {
  const key = stripeKey();
  if (!key) return { ok: false };
  const stripe = new Stripe(key, { timeout: 8000, maxNetworkRetries: 1 });
  try {
    const raisedCents = Math.max(0, FUND_BASELINE_CENTS + (await onlineNetCents(stripe)));
    return {
      ok: true,
      // Whole dollars: the page shows dollars, and cents could reveal a single gift.
      body: { raised: Math.round(raisedCents / 100), goal: FUND_GOAL_DOLLARS, asOfDate: easternDate(new Date()) },
    };
  } catch (err) {
    log('error', 'fund_total_failed', {
      type: err && err.type,
      code: err && err.code,
      message: err && err.message,
      requestId: err && err.requestId,
    });
    return { ok: false };
  }
}

let memo = null;     // { at, ok, body }: the last answer on this instance
let lastGood = null; // the last successful body, served if Stripe fails later
let inflight = null; // the one Stripe pass running on this instance

function reply(result) {
  if (result.ok) return json(200, result.body, CACHE_OK);
  if (lastGood) return json(200, lastGood, CACHE_STALE);
  return json(503, { error: 'unavailable' }, 'no-store');
}

export async function GET() {
  if (memo && Date.now() - memo.at < (memo.ok ? MEMO_MS : ERROR_MEMO_MS)) return reply(memo);
  if (!inflight) {
    inflight = computeTotal()
      .then((result) => {
        memo = { at: Date.now(), ...result };
        if (result.ok) lastGood = result.body;
        return result;
      })
      .finally(() => {
        inflight = null;
      });
  }
  return reply(await inflight);
}
