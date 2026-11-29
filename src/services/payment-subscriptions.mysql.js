const { randomUUID } = require('crypto');
const { query, execute, withTransaction } = require('../config/mysql');
const razorpayService = require('./razorpay.service');
const pricingService = require('./payment-pricing.mysql');
const profilesService = require('./profiles.service');
const trialsService = require('./payment-trials.mysql');

function badRequest(message, code) {
  const err = new Error(message);
  err.status = 400;
  if (code) err.code = code;
  return err;
}

function notFound(message) {
  const err = new Error(message);
  err.status = 404;
  return err;
}

function toIso(val) {
  if (!val) return val;
  if (val instanceof Date) return val.toISOString();
  return val;
}

function mapSubscription(row) {
  if (!row) return null;
  return {
    id:                       row.id,
    guardian_id:              row.guardian_id,
    provider:                 row.provider || 'razorpay',
    razorpay_subscription_id: row.razorpay_subscription_id,
    razorpay_plan_id:         row.razorpay_plan_id,
    store_product_id:         row.store_product_id || null,
    store_base_plan_id:       row.store_base_plan_id || null,
    store_transaction_id:     row.store_transaction_id || null,
    store_environment:        row.store_environment || null,
    pricing_tier_id:          row.pricing_tier_id,
    elder_count:              Number(row.elder_count),
    amount:                   Number(row.amount),
    currency:                 row.currency,
    interval:                 row.interval,
    status:                   row.status,
    trial_ends_at:            toIso(row.trial_ends_at),
    current_cycle_start:      toIso(row.current_cycle_start),
    current_cycle_end:        toIso(row.current_cycle_end),
    cancel_at_cycle_end:      Boolean(row.cancel_at_cycle_end),
    cancelled_at:             toIso(row.cancelled_at),
    ended_at:                 toIso(row.ended_at),
    notes:                    typeof row.notes === 'string' ? safeJsonParse(row.notes) : row.notes,
    created_at:               toIso(row.created_at),
    updated_at:               toIso(row.updated_at),
  };
}

function safeJsonParse(str) {
  try { return JSON.parse(str); } catch { return null; }
}

/**
 * Get or create a Razorpay Plan for a specific PricingTier.
 * If razorpay_plan_id is already stored in payment_pricing_tiers, returns it.
 * Otherwise, calls Razorpay plans.create and updates the database row.
 */
async function ensureRazorpayPlanForTier(tier) {
  if (tier.razorpay_plan_id) {
    return tier.razorpay_plan_id;
  }

  const intervalDays = Number(tier.interval_days) || 30;
  const period = intervalDays >= 300 ? 'yearly' : 'monthly';
  const planName = `TinyBit Guardian Plan (${tier.elder_count} member${tier.elder_count > 1 ? 's' : ''})`;
  const rzpPlan = await razorpayService.createPlan({
    name: planName,
    amount: tier.amount,
    currency: tier.currency,
    period,
    interval: 1,
    description: `Auto-renewing ${period} subscription for ${tier.elder_count} elder(s)`,
  });

  const planId = rzpPlan.id;
  await execute(
    'UPDATE payment_pricing_tiers SET razorpay_plan_id = ? WHERE id = ?',
    [planId, tier.id],
  );
  tier.razorpay_plan_id = planId;
  return planId;
}

/**
 * Start subscription with 1-month free trial (if eligible) or immediate billing.
 * Creates a Razorpay Subscription with start_at = Now + 30 days if trial eligible.
 * Prevents multiple free trials for the same user.
 */
async function createSubscriptionWithTrial(guardianId, elderCountInput) {
  const profile = await profilesService.getProfileById(guardianId);
  if (!profile) throw notFound('Guardian profile not found');
  if (profile.role !== 'guardian') {
    const err = new Error('Only guardian accounts can subscribe.');
    err.status = 403;
    throw err;
  }

  const elderCount = Math.max(1, Number(elderCountInput) || 1);
  const tier = await pricingService.getTierForCountryAndElderCount(profile.country_code, elderCount);
  if (!tier) throw pricingService.pricingNotConfiguredError();

  const planId = await ensureRazorpayPlanForTier(tier);

  // Check if guardian has previously claimed a trial or completed a payment
  const existingClaims = await query(
    'SELECT id FROM payment_trial_claims WHERE guardian_id = ? LIMIT 1',
    [guardianId],
  );
  const existingPaidSubs = await query(
    "SELECT id FROM payment_subscriptions WHERE guardian_id = ? AND status IN ('active', 'authenticated') LIMIT 1",
    [guardianId],
  );
  const existingPaidOrders = await query(
    "SELECT id FROM payment_orders WHERE guardian_id = ? AND status = 'paid' LIMIT 1",
    [guardianId],
  );

  // Check active trial offer configured by admin in payment_trial_offers
  const activeOffer = await trialsService.getEligibleOffer();
  const trialDaysConfigured = (activeOffer && Number(activeOffer.duration_days) > 0) ? Number(activeOffer.duration_days) : 0;

  const isTrialEligible = (!existingClaims || existingClaims.length === 0)
    && (!existingPaidSubs || existingPaidSubs.length === 0)
    && (!existingPaidOrders || existingPaidOrders.length === 0)
    && Boolean(activeOffer && trialDaysConfigured > 0);
  const TRIAL_DAYS = isTrialEligible ? trialDaysConfigured : 0;
  const startAtEpoch = isTrialEligible ? Math.floor(Date.now() / 1000) + (TRIAL_DAYS * 86400) : null;
  const trialEndsAt = startAtEpoch ? new Date(startAtEpoch * 1000) : null;

  // Razorpay Subscriptions create
  const rzpSub = await razorpayService.createSubscription({
    planId,
    totalCount: 120, // 10 years monthly max
    startAt: startAtEpoch,
    notes: {
      guardian_id: guardianId,
      elder_count: String(elderCount),
      tier_id: tier.id,
      trial_days: String(TRIAL_DAYS),
      is_trial: String(isTrialEligible),
      trial_offer_id: activeOffer?.id || '',
    },
    customerNotify: 1,
  });

  const intervalDays = Number(tier.interval_days) || 30;
  const intervalLabel = intervalDays >= 300 ? 'yearly' : 'monthly';
  const subId = randomUUID();
  await execute(
    `INSERT INTO payment_subscriptions (
      id, guardian_id, razorpay_subscription_id, razorpay_plan_id, pricing_tier_id,
      elder_count, amount, currency, \`interval\`, status, trial_ends_at, current_cycle_start,
      current_cycle_end, cancel_at_cycle_end, notes
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'created', ?, CURRENT_TIMESTAMP(3), ?, 0, ?)`,
    [
      subId,
      guardianId,
      rzpSub.id,
      planId,
      tier.id,
      elderCount,
      tier.amount,
      tier.currency,
      intervalLabel,
      trialEndsAt,
      trialEndsAt || new Date(Date.now() + intervalDays * 86400000),
      JSON.stringify({ razorpay_raw: rzpSub }),
    ],
  );

  return {
    subscription_id: rzpSub.id, // 'sub_xxxx' passed to Razorpay checkout SDK
    internal_id: subId,
    amount: tier.amount,
    currency: tier.currency,
    elder_count: elderCount,
    trial_days: TRIAL_DAYS,
    trial_ends_at: trialEndsAt ? trialEndsAt.toISOString() : null,
    razorpay_key_id: process.env.RAZORPAY_KEY_ID || null,
  };
}

/**
 * Verify checkout response when user successfully authorizes their card.
 * Payload: { razorpay_payment_id, razorpay_subscription_id, razorpay_signature }
 */
async function verifySubscriptionAuth(guardianId, { razorpayPaymentId, razorpaySubscriptionId, razorpaySignature }) {
  let valid = razorpayService.verifySubscriptionSignature({
    subscriptionId: razorpaySubscriptionId,
    paymentId: razorpayPaymentId,
    signature: razorpaySignature,
  });

  if (!valid) {
    console.warn(
      `[payments] Signature verification failed for sub=${razorpaySubscriptionId}, payment=${razorpayPaymentId}. Checking status with Razorpay API...`,
    );
    try {
      const rzpSub = await razorpayService.getSubscription(razorpaySubscriptionId);
      if (rzpSub && (rzpSub.status === 'active' || rzpSub.status === 'authenticated')) {
        console.info(`[payments] Subscription ${razorpaySubscriptionId} verified via Razorpay API (status: ${rzpSub.status}).`);
        valid = true;
      }
    } catch (apiErr) {
      console.error('[payments] Razorpay API fallback verification error:', apiErr.message);
    }
  }

  if (!valid) {
    throw badRequest('Invalid payment signature.', 'INVALID_SIGNATURE');
  }

  const subRows = await query(
    'SELECT * FROM payment_subscriptions WHERE razorpay_subscription_id = ? AND guardian_id = ? LIMIT 1',
    [razorpaySubscriptionId, guardianId],
  );
  const sub = subRows[0];
  if (!sub) throw notFound('Subscription not found for this account.');

  const activated = await activateSubscriptionAndProfile(sub);

  return {
    success: true,
    subscription_id: razorpaySubscriptionId,
    status: 'active',
    plan_status: activated.planStatus,
    trial_ends_at: activated.trialEndsAt.toISOString(),
  };
}

/**
 * Fully activates a subscription (used by verifySubscriptionAuth, webhooks, and self-healing sync).
 */
async function activateSubscriptionAndProfile(sub) {
  const isTrial = Boolean(sub.trial_ends_at && new Date(sub.trial_ends_at).getTime() > Date.now());
  const parsedNotes = typeof sub.notes === 'string' ? safeJsonParse(sub.notes) : sub.notes;
  const noteTrialDays = Number(parsedNotes?.razorpay_raw?.notes?.trial_days);
  const fallbackDays = sub.interval === 'yearly' ? 365 : 30;
  const trialEndsAt = sub.trial_ends_at
    ? new Date(sub.trial_ends_at)
    : new Date(Date.now() + fallbackDays * 86400000);
  const recordedTrialDays = Number.isFinite(noteTrialDays) && noteTrialDays > 0
    ? noteTrialDays
    : Math.max(1, Math.round((trialEndsAt.getTime() - Date.now()) / 86400000));
  const profileInterval = sub.interval === 'yearly' ? 'year' : 'month';

  await withTransaction(async (conn) => {
    // 1. Update subscription status and ensure cancel_at_cycle_end is cleared for newly active subs
    await conn.execute(
      `UPDATE payment_subscriptions
       SET status = 'active', cancel_at_cycle_end = 0, updated_at = CURRENT_TIMESTAMP(3)
       WHERE id = ?`,
      [sub.id],
    );

    // 2. If it was a trial, record claim to prevent reuse
    if (isTrial) {
      await conn.execute(
        `INSERT IGNORE INTO payment_trial_claims (
           id, guardian_id, elder_count, pricing_tier_id, started_at, expires_at, status, offer_snapshot
         ) VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP(3), ?, 'active', ?)`,
        [
          randomUUID(),
          sub.guardian_id,
          sub.elder_count,
          sub.pricing_tier_id,
          trialEndsAt,
          JSON.stringify({ subscription_id: sub.razorpay_subscription_id, duration_days: recordedTrialDays }),
        ],
      );
    }

    // 3. Update guardian profile to trial or active with auto_renew = 1
    await conn.execute(
      `UPDATE profiles
       SET plan_status = ?,
           plan_type = 'guardian',
           plan_started_at = CURRENT_TIMESTAMP(3),
           plan_expires_at = ?,
           plan_amount = ?,
           plan_currency = ?,
           plan_elder_count = ?,
           plan_interval = ?,
           active_subscription_id = ?,
           auto_renew = 1,
           cancel_scheduled = 0
       WHERE id = ?`,
      [
        isTrial ? 'trial' : 'active',
        trialEndsAt,
        sub.amount,
        sub.currency,
        sub.elder_count,
        profileInterval,
        sub.id,
        sub.guardian_id,
      ],
    );
  });

  return { planStatus: isTrial ? 'trial' : 'active', trialEndsAt };
}

/**
 * Cancel the current subscription.
 * `cancelAtCycleEnd`: true by default. If true, user remains on trial/active until
 * current_cycle_end / trial_ends_at, but will NOT be billed thereafter.
 */
async function cancelSubscriptionForGuardian(guardianId, { cancelImmediately = false } = {}) {
  const rows = await query(
    `SELECT * FROM payment_subscriptions
     WHERE guardian_id = ? AND status IN ('created', 'active', 'authenticated')
     ORDER BY (status = 'active') DESC, created_at DESC LIMIT 1`,
    [guardianId],
  );
  const sub = rows[0];
  if (!sub) {
    throw notFound('No active subscription found to cancel.');
  }

  if (sub.provider === 'google_play' || sub.provider === 'apple_iap') {
    throw badRequest(
      sub.provider === 'apple_iap'
        ? 'Manage or cancel this subscription in your Apple ID Subscriptions settings.'
        : 'Manage or cancel this subscription in Google Play Subscriptions.',
      'STORE_MANAGED_SUBSCRIPTION',
    );
  }

  let cancelAtCycleEnd = !cancelImmediately;
  let effectiveStatus = sub.status;

  // For locally 'created' subscriptions, check Razorpay first in case the user completed
  // authorization and the webhook hasn't updated local status yet.
  if (effectiveStatus === 'created' && sub.razorpay_subscription_id) {
    const rzpSub = await razorpayService.getSubscription(sub.razorpay_subscription_id).catch(() => null);
    if (rzpSub?.status === 'active' || rzpSub?.status === 'authenticated') {
      effectiveStatus = rzpSub.status;
    } else if (rzpSub?.status === 'cancelled' || rzpSub?.status === 'completed' || rzpSub?.status === 'expired' || rzpSub?.status === 'halted') {
      cancelAtCycleEnd = false;
    }
  }

  // Call Razorpay API to cancel recurring mandate — never silently swallow failures when live
  // on Razorpay unless Razorpay already shows it as cancelled/completed/expired.
  if (effectiveStatus === 'active' || effectiveStatus === 'authenticated') {
    try {
      await razorpayService.cancelSubscription({
        subscriptionId: sub.razorpay_subscription_id,
        cancelAtCycleEnd: !cancelImmediately,
      });
    } catch (cancelErr) {
      const firstErr = cancelErr?.error?.description || cancelErr?.message || '';
      if (!cancelImmediately) {
        console.warn(`[subscriptions] Cycle-end cancel failed (${firstErr}). Retrying immediate cancel on Razorpay...`);
        try {
          await razorpayService.cancelSubscription({
            subscriptionId: sub.razorpay_subscription_id,
            cancelAtCycleEnd: false,
          });
          cancelAtCycleEnd = false; // Synchronize local state with Razorpay's immediate cancellation
          console.info('[subscriptions] Successfully cancelled subscription immediately on Razorpay.');
        } catch (secondErr) {
          const rzpSub = await razorpayService.getSubscription(sub.razorpay_subscription_id).catch(() => null);
          const alreadyEnded = rzpSub && ['cancelled', 'completed', 'expired', 'halted'].includes(rzpSub.status);
          if (!alreadyEnded) {
            const errMsg = secondErr?.error?.description || secondErr?.message || 'Razorpay cancellation failed.';
            const wrapped = new Error(`Could not cancel subscription with payment gateway: ${errMsg}`);
            wrapped.status = secondErr?.statusCode || 502;
            throw wrapped;
          }
          cancelAtCycleEnd = false;
        }
      } else {
        const rzpSub = await razorpayService.getSubscription(sub.razorpay_subscription_id).catch(() => null);
        const alreadyEnded = rzpSub && ['cancelled', 'completed', 'expired', 'halted'].includes(rzpSub.status);
        if (!alreadyEnded) {
          const wrapped = new Error(`Could not cancel subscription with payment gateway: ${firstErr || 'Razorpay error'}`);
          wrapped.status = cancelErr?.statusCode || 502;
          throw wrapped;
        }
      }
    }
  } else {
    // Unauthenticated/abandoned local 'created' row must end as 'cancelled', never be promoted to 'active'.
    cancelAtCycleEnd = false;
  }

  const now = new Date();
  const nextSubStatus = cancelAtCycleEnd ? effectiveStatus : 'cancelled';

  await withTransaction(async (conn) => {
    await conn.execute(
      `UPDATE payment_subscriptions
       SET status = ?,
           cancel_at_cycle_end = ?,
           cancelled_at = CURRENT_TIMESTAMP(3),
           ended_at = ?,
           updated_at = CURRENT_TIMESTAMP(3)
       WHERE id = ?`,
      [
        nextSubStatus,
        cancelAtCycleEnd ? 1 : 0,
        cancelAtCycleEnd ? null : now,
        sub.id,
      ],
    );

    if (cancelImmediately) {
      // Immediate cancellation requested: cut access right away
      await conn.execute(
        `UPDATE profiles
         SET plan_status = 'cancelled',
             auto_renew = 0,
             cancel_scheduled = 0
         WHERE id = ?`,
        [guardianId],
      );
    } else {
      // User retains access until trial_ends_at / plan_expires_at, but will not auto-renew
      await conn.execute(
        `UPDATE profiles
         SET auto_renew = 0, cancel_scheduled = 1
         WHERE id = ?`,
        [guardianId],
      );
    }
  });

  return {
    success: true,
    subscription_id: sub.razorpay_subscription_id,
    cancel_at_cycle_end: cancelAtCycleEnd,
    access_until: sub.trial_ends_at || sub.current_cycle_end,
  };
}

/** Get active subscription info for guardian, prioritizing active status over abandoned created rows */
async function getCurrentSubscriptionForGuardian(guardianId) {
  const rows = await query(
    `SELECT ps.*, pt.amount AS tier_amount
     FROM payment_subscriptions ps
     LEFT JOIN payment_pricing_tiers pt ON ps.pricing_tier_id = pt.id
     WHERE ps.guardian_id = ?
     ORDER BY CASE ps.status WHEN 'active' THEN 1 WHEN 'authenticated' THEN 2 ELSE 3 END,
              ps.created_at DESC LIMIT 1`,
    [guardianId],
  );
  return mapSubscription(rows[0]);
}

/** Webhook: Update subscription when authenticated by Razorpay */
async function handleSubscriptionAuthenticated(entity) {
  const rzpSubId = entity.id; // 'sub_xxxx'
  const rows = await query(
    'SELECT * FROM payment_subscriptions WHERE razorpay_subscription_id = ? LIMIT 1',
    [rzpSubId],
  );
  const sub = rows[0];
  if (!sub) return;

  await activateSubscriptionAndProfile(sub);
  console.info(`[payment-webhooks] Subscription ${rzpSubId} successfully activated for guardian ${sub.guardian_id}`);
}

/**
 * Self-healing sync: If guardian has an unconfirmed subscription (status 'created' or 'authenticated')
 * created in the last 24 hours, check Razorpay API directly in case the mobile app was closed during checkout.
 */
async function syncPendingSubscriptionForGuardian(guardianId) {
  try {
    const rows = await query(
      `SELECT * FROM payment_subscriptions
       WHERE guardian_id = ? AND provider = 'razorpay' AND status IN ('created', 'authenticated')
         AND created_at >= NOW() - INTERVAL 24 HOUR
       ORDER BY created_at DESC LIMIT 1`,
      [guardianId],
    );
    const sub = rows[0];
    if (!sub) return null;

    const rzpSub = await razorpayService.getSubscription(sub.razorpay_subscription_id);
    if (rzpSub && (rzpSub.status === 'active' || rzpSub.status === 'authenticated')) {
      console.info(`[subscriptions] Self-healing sync: Found verified sub ${sub.razorpay_subscription_id} on Razorpay. Activating...`);
      await activateSubscriptionAndProfile(sub);
      return sub;
    }
  } catch (err) {
    // Non-fatal sync error; log and continue
    console.warn('[subscriptions] Failed to sync pending subscription with Razorpay:', err.message);
  }
  return null;
}

/**
 * Full admin sync for a guardian's latest subscription against Razorpay (activates pending auths
 * OR marks locally cancelled/expired if cancelled/expired directly in the Razorpay Dashboard).
 */
async function syncSubscriptionStateForGuardian(guardianId) {
  const rows = await query(
    `SELECT * FROM payment_subscriptions
     WHERE guardian_id = ?
     ORDER BY created_at DESC LIMIT 1`,
    [guardianId],
  );
  const sub = rows[0];
  if (!sub || !sub.razorpay_subscription_id) return false;

  const rzpSub = await razorpayService.getSubscription(sub.razorpay_subscription_id);
  if (!rzpSub) return false;

  if ((rzpSub.status === 'active' || rzpSub.status === 'authenticated') && sub.status !== 'active') {
    await activateSubscriptionAndProfile(sub);
    return true;
  }

  if ((rzpSub.status === 'cancelled' || rzpSub.status === 'expired' || rzpSub.status === 'completed') && sub.status !== 'cancelled') {
    await handleSubscriptionCancelled(rzpSub);
    return true;
  }

  return false;
}

/** Webhook: Update subscription when monthly charge succeeds and record in payment_orders / payments ledger */
async function handleSubscriptionCharged({ subscription: subEntity, payment: payEntity } = {}) {
  const rzpSubId = subEntity?.id || subEntity?.subscription_id;
  if (!rzpSubId) return;

  const rows = await query(
    'SELECT * FROM payment_subscriptions WHERE razorpay_subscription_id = ? LIMIT 1',
    [rzpSubId],
  );
  const sub = rows[0];
  if (!sub) return;

  const tierRows = sub.pricing_tier_id
    ? await query('SELECT interval_days FROM payment_pricing_tiers WHERE id = ? LIMIT 1', [sub.pricing_tier_id])
    : [];
  const intervalDays = Number(tierRows[0]?.interval_days) || (sub.interval === 'yearly' ? 365 : 30);
  const nextCycleEnd = new Date(Date.now() + intervalDays * 86400000);
  const chargeAmount = payEntity?.amount != null ? Number(payEntity.amount) / 100 : Number(sub.amount);
  const currency = payEntity?.currency || sub.currency || 'INR';
  const payId = payEntity?.id || `sub_charge_${randomUUID()}`;
  const orderId = randomUUID();
  const rzpOrderId = payEntity?.order_id || `sub_order_${rzpSubId}_${Date.now()}`;

  await withTransaction(async (conn) => {
    // 1. Advance subscription cycle
    await conn.execute(
      `UPDATE payment_subscriptions
       SET status = 'active',
           current_cycle_start = CURRENT_TIMESTAMP(3),
           current_cycle_end = ?,
           updated_at = CURRENT_TIMESTAMP(3)
       WHERE id = ?`,
      [nextCycleEnd, sub.id],
    );

    // 2. Advance profile
    await conn.execute(
      `UPDATE profiles
       SET plan_status = 'active',
           plan_expires_at = ?,
           auto_renew = 1
       WHERE id = ?`,
      [nextCycleEnd, sub.guardian_id],
    );

    // 3. Write into payment_orders ledger so it appears in history & admin dashboards
    await conn.execute(
      `INSERT INTO payment_orders (
         id, guardian_id, razorpay_order_id, kind, pricing_tier_id,
         elder_count_at_purchase, gross_amount, discount_amount,
         amount, tier_amount, interval_days, currency, receipt, status, notes
       ) VALUES (?, ?, ?, 'renewal', ?, ?, ?, 0, ?, ?, ?, ?, ?, 'paid', ?)`,
      [
        orderId,
        sub.guardian_id,
        rzpOrderId,
        sub.pricing_tier_id,
        sub.elder_count,
        chargeAmount,
        chargeAmount,
        chargeAmount,
        intervalDays,
        currency,
        `sub_${sub.id.slice(0, 8)}`,
        JSON.stringify({ subscription_id: rzpSubId, payment_id: payId }),
      ],
    );

    // 4. Write into payments ledger
    await conn.execute(
      `INSERT INTO payments (
         id, order_id, razorpay_payment_id, status, amount, currency,
         captured_at, raw_response
       ) VALUES (?, ?, ?, 'captured', ?, ?, CURRENT_TIMESTAMP(3), ?)`,
      [
        randomUUID(),
        orderId,
        payId,
        chargeAmount,
        currency,
        JSON.stringify(payEntity || {}),
      ],
    );
  });
}

/** Webhook: Handle subscription cancelled (from Razorpay Dashboard or bank mandate revocation) */
async function handleSubscriptionCancelled(entity) {
  const rzpSubId = entity.id;
  const rows = await query(
    'SELECT * FROM payment_subscriptions WHERE razorpay_subscription_id = ? LIMIT 1',
    [rzpSubId],
  );
  const sub = rows[0];

  await execute(
    `UPDATE payment_subscriptions
     SET status = 'cancelled',
         cancelled_at = CURRENT_TIMESTAMP(3),
         ended_at = CURRENT_TIMESTAMP(3),
         updated_at = CURRENT_TIMESTAMP(3)
     WHERE razorpay_subscription_id = ?`,
    [rzpSubId],
  );

  if (sub?.guardian_id) {
    // Preserve `cancel_scheduled = 1` while the paid/trial period hasn't expired yet so the
    // UI keeps showing "Cancels Soon / Cancelled (will not renew)" rather than reverting to
    // misleading "Auto-renews monthly" text after Razorpay emits `subscription.cancelled`.
    await execute(
      `UPDATE profiles
       SET auto_renew = 0,
           cancel_scheduled = CASE
             WHEN plan_expires_at IS NOT NULL AND plan_expires_at > CURRENT_TIMESTAMP(3) THEN 1
             ELSE 0
           END,
           plan_status = CASE
             WHEN plan_expires_at IS NOT NULL AND plan_expires_at <= CURRENT_TIMESTAMP(3) THEN 'expired'
             ELSE plan_status
           END
       WHERE id = ?`,
      [sub.guardian_id],
    );
    console.info(`[payment-webhooks] Subscription ${rzpSubId} cancelled for guardian ${sub.guardian_id}.`);
  }
}

/** Webhook: Handle subscription halted (recurring charge attempts exhausted/failed) */
async function handleSubscriptionHalted(entity) {
  const rzpSubId = entity.id;
  const rows = await query(
    'SELECT * FROM payment_subscriptions WHERE razorpay_subscription_id = ? LIMIT 1',
    [rzpSubId],
  );
  const sub = rows[0];

  await execute(
    `UPDATE payment_subscriptions
     SET status = 'halted',
         updated_at = CURRENT_TIMESTAMP(3)
     WHERE razorpay_subscription_id = ?`,
    [rzpSubId],
  );

  if (sub?.guardian_id) {
    await execute(
      `UPDATE profiles
       SET auto_renew = 0,
           plan_status = CASE
             WHEN plan_expires_at IS NOT NULL AND plan_expires_at <= CURRENT_TIMESTAMP(3) THEN 'expired'
             ELSE plan_status
           END
       WHERE id = ?`,
      [sub.guardian_id],
    );
    console.warn(`[payment-webhooks] Subscription ${rzpSubId} halted for guardian ${sub.guardian_id}. Payment retries exhausted.`);
  }
}

module.exports = {
  createSubscriptionWithTrial,
  verifySubscriptionAuth,
  activateSubscriptionAndProfile,
  cancelSubscriptionForGuardian,
  getCurrentSubscriptionForGuardian,
  syncPendingSubscriptionForGuardian,
  syncSubscriptionStateForGuardian,
  handleSubscriptionAuthenticated,
  handleSubscriptionCharged,
  handleSubscriptionCancelled,
  handleSubscriptionHalted,
};
