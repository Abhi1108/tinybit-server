const { randomUUID } = require('crypto');
const { query, execute, withTransaction } = require('../config/mysql');
const razorpayService = require('./razorpay.service');
const pricingService = require('./payment-pricing.mysql');
const profilesService = require('./profiles.service');
const iapStoresService = require('./iap-stores.service');

function badRequest(message, code) {
  const err = new Error(message);
  err.status = 400;
  if (code) err.code = code;
  return err;
}

async function resolveTierForStoreProduct(guardianId, { platform, productId, basePlanId = null, elderCount = null }) {
  const profile = await profilesService.getProfileById(guardianId);
  if (!profile) {
    const err = new Error('Guardian profile not found.');
    err.status = 404;
    throw err;
  }
  if (profile.role !== 'guardian') {
    throw badRequest('Only guardian accounts can subscribe to a care plan.', 'GUARDIAN_ROLE_REQUIRED');
  }

  const col = platform === 'ios' ? 'apple_product_id' : 'google_product_id';
  const countryCode = pricingService.normalizeCountryCode(profile.country_code);
  const rows = await query(
    `SELECT * FROM payment_pricing_tiers
     WHERE ${col} = ? AND is_active = 1
     ORDER BY (country_code = ?) DESC, (country_code = '*') DESC, (google_base_plan_id = ?) DESC
     LIMIT 1`,
    [productId, countryCode, basePlanId || ''],
  );

  if (rows[0]) {
    const row = rows[0];
    console.info(
      `[iap] resolved tier guardian=${guardianId} platform=${platform} product=${productId} tierId=${row.id} country=${row.country_code} elders=${row.elder_count}`,
    );
    return {
      profile,
      tier: {
        ...row,
        amount: Number(row.amount),
        elder_count: Number(row.elder_count),
        interval_days: Number(row.interval_days),
      },
    };
  }

  if (elderCount && Number(elderCount) >= 1) {
    console.warn(
      `[iap] store sku not matched in payment_pricing_tiers (platform=${platform} product=${productId} basePlan=${basePlanId || '-'}), falling back to country=${countryCode} elderCount=${elderCount}`,
    );
    const fallbackTier = await pricingService.getTierForCountryAndElderCount(countryCode, Number(elderCount));
    return { profile, tier: fallbackTier };
  }

  console.warn(`[iap] unknown store product guardian=${guardianId} platform=${platform} product=${productId}`);
  throw badRequest(`Unrecognized store subscription product: ${productId}`, 'UNKNOWN_STORE_PRODUCT');
}

async function upsertStoreSubscriptionAndProfile({ guardianId, tier, verification }) {
  const intervalDays = Number(tier.interval_days) || 30;
  const intervalLabel = intervalDays >= 300 ? 'yearly' : 'monthly';
  const profileInterval = intervalDays >= 300 ? 'year' : 'month';
  const expiresAt = verification.expiresAt || new Date(Date.now() + intervalDays * 86400000);
  const startsAt = verification.startsAt || new Date();
  const planStatus = !verification.entitled
    ? (expiresAt.getTime() <= Date.now() ? 'expired' : 'cancelled')
    : (verification.isTrial ? 'trial' : 'active');
  const subStatus = verification.entitled ? 'active' : 'expired';

  // If upgrading from a prior active Razorpay recurring subscription, cancel Razorpay so no double-billing happens.
  const openRzpSubs = await query(
    `SELECT id, razorpay_subscription_id FROM payment_subscriptions
     WHERE guardian_id = ? AND provider = 'razorpay' AND status IN ('created', 'authenticated', 'active')
       AND razorpay_subscription_id IS NOT NULL`,
    [guardianId],
  );
  for (const oldRzp of openRzpSubs) {
    try {
      await razorpayService.cancelSubscription({
        subscriptionId: oldRzp.razorpay_subscription_id,
        cancelAtCycleEnd: false,
      });
    } catch (cancelErr) {
      console.warn(`[iap] Failed cancelling prior Razorpay sub ${oldRzp.razorpay_subscription_id}:`, cancelErr.message);
    }
  }

  let savedSubId = null;

  await withTransaction(async (conn) => {
    for (const oldRzp of openRzpSubs) {
      await conn.execute(
        `UPDATE payment_subscriptions
         SET status = 'cancelled', cancel_at_cycle_end = 0, cancelled_at = CURRENT_TIMESTAMP(3), ended_at = CURRENT_TIMESTAMP(3)
         WHERE id = ?`,
        [oldRzp.id],
      );
    }

    const [existingRows] = await conn.execute(
      `SELECT id FROM payment_subscriptions
       WHERE provider = ?
         AND ((store_purchase_token IS NOT NULL AND store_purchase_token = ?)
              OR (store_transaction_id IS NOT NULL AND store_transaction_id = ?))
       LIMIT 1`,
      [verification.provider, verification.purchaseToken || '', verification.transactionId || ''],
    );

    if (existingRows[0]?.id) {
      savedSubId = existingRows[0].id;
      await conn.execute(
        `UPDATE payment_subscriptions
         SET guardian_id = ?,
             pricing_tier_id = ?,
             store_product_id = ?,
             store_base_plan_id = ?,
             store_transaction_id = ?,
             store_purchase_token = ?,
             store_environment = ?,
             elder_count = ?,
             amount = ?,
             currency = ?,
             \`interval\` = ?,
             status = ?,
             trial_ends_at = ?,
             current_cycle_start = ?,
             current_cycle_end = ?,
             cancel_at_cycle_end = ?,
             cancelled_at = CASE WHEN ? = 1 AND cancelled_at IS NULL THEN CURRENT_TIMESTAMP(3) ELSE cancelled_at END,
             ended_at = ?,
             notes = ?,
             updated_at = CURRENT_TIMESTAMP(3)
         WHERE id = ?`,
        [
          guardianId,
          tier.id,
          verification.productId,
          verification.basePlanId,
          verification.transactionId,
          verification.purchaseToken,
          verification.environment,
          tier.elder_count,
          tier.amount,
          tier.currency,
          intervalLabel,
          subStatus,
          verification.isTrial ? expiresAt : null,
          startsAt,
          expiresAt,
          verification.cancelScheduled ? 1 : 0,
          verification.cancelScheduled ? 1 : 0,
          verification.entitled ? null : expiresAt,
          JSON.stringify({ store_state: verification.subscriptionState, offer_id: verification.offerId }),
          savedSubId,
        ],
      );
    } else {
      savedSubId = randomUUID();
      await conn.execute(
        `INSERT INTO payment_subscriptions (
           id, guardian_id, provider, store_product_id, store_base_plan_id,
           store_transaction_id, store_purchase_token, store_environment, pricing_tier_id,
           elder_count, amount, currency, \`interval\`, status, trial_ends_at,
           current_cycle_start, current_cycle_end, cancel_at_cycle_end, notes
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          savedSubId,
          guardianId,
          verification.provider,
          verification.productId,
          verification.basePlanId,
          verification.transactionId,
          verification.purchaseToken,
          verification.environment,
          tier.id,
          tier.elder_count,
          tier.amount,
          tier.currency,
          intervalLabel,
          subStatus,
          verification.isTrial ? expiresAt : null,
          startsAt,
          expiresAt,
          verification.cancelScheduled ? 1 : 0,
          JSON.stringify({ store_state: verification.subscriptionState, offer_id: verification.offerId }),
        ],
      );
    }

    if (verification.isTrial && verification.entitled) {
      await conn.execute(
        `INSERT IGNORE INTO payment_trial_claims (
           id, guardian_id, elder_count, pricing_tier_id, started_at, expires_at, status, offer_snapshot
         ) VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP(3), ?, 'active', ?)`,
        [
          randomUUID(),
          guardianId,
          tier.elder_count,
          tier.id,
          expiresAt,
          JSON.stringify({ provider: verification.provider, product_id: verification.productId }),
        ],
      );
    }

    await conn.execute(
      `UPDATE profiles
       SET plan_status = ?,
           plan_type = 'guardian',
           plan_started_at = ?,
           plan_expires_at = ?,
           plan_amount = ?,
           plan_currency = ?,
           plan_elder_count = ?,
           plan_interval = ?,
           active_subscription_id = ?,
           auto_renew = ?,
           cancel_scheduled = ?
       WHERE id = ?`,
      [
        planStatus,
        startsAt,
        expiresAt,
        tier.amount,
        tier.currency,
        tier.elder_count,
        profileInterval,
        savedSubId,
        verification.autoRenew ? 1 : 0,
        verification.cancelScheduled ? 1 : 0,
        guardianId,
      ],
    );
  });

  console.info(
    `[iap] persisted subscription sub=${savedSubId} guardian=${guardianId} provider=${verification.provider} status=${planStatus} elders=${tier.elder_count} autoRenew=${verification.autoRenew} cancelScheduled=${verification.cancelScheduled} expires=${expiresAt.toISOString()}`,
  );

  return {
    subscription_id: savedSubId,
    provider: verification.provider,
    plan_status: planStatus,
    plan_expires_at: expiresAt.toISOString(),
    elder_count: tier.elder_count,
    auto_renew: verification.autoRenew,
    cancel_scheduled: verification.cancelScheduled,
  };
}

/** POST /api/payments/iap/verify */
async function verifyAndApplyIapPurchase(guardianId, { platform, productId, transactionId, purchaseToken, elderCount }) {
  const normPlatform = String(platform || '').toLowerCase();
  if (normPlatform !== 'android' && normPlatform !== 'ios') {
    throw badRequest('platform must be "android" or "ios".');
  }
  if (!productId) {
    throw badRequest('product_id is required.');
  }

  const verification = normPlatform === 'android'
    ? await iapStoresService.verifyGoogleSubscription({ purchaseToken, expectedProductId: productId })
    : await iapStoresService.verifyAppleSubscription({ transactionId, expectedProductId: productId });

  if (!verification.entitled) {
    throw badRequest('Store subscription is not active or has already expired.', 'SUBSCRIPTION_NOT_ACTIVE');
  }

  const { tier } = await resolveTierForStoreProduct(guardianId, {
    platform: normPlatform,
    productId: verification.productId || productId,
    basePlanId: verification.basePlanId,
    elderCount,
  });

  return upsertStoreSubscriptionAndProfile({ guardianId, tier, verification });
}

/** POST /api/payments/iap/restore */
async function restoreIapPurchases(guardianId, purchases) {
  if (!Array.isArray(purchases) || purchases.length === 0) {
    return { restored: false, message: 'No store purchases found to restore.' };
  }

  let best = null;
  for (const item of purchases.slice(0, 10)) {
    try {
      const result = await verifyAndApplyIapPurchase(guardianId, {
        platform: item.platform,
        productId: item.product_id || item.productId,
        transactionId: item.transaction_id || item.transactionId,
        purchaseToken: item.purchase_token || item.purchaseToken,
        elderCount: item.elder_count || item.elderCount,
      });
      if (!best || result.elder_count > best.elder_count) {
        best = result;
      }
    } catch (err) {
      console.warn(
        `[iap] restore skipped item guardian=${guardianId} platform=${item.platform} product=${item.product_id || item.productId}: ${err.message}`,
      );
    }
  }

  if (!best) {
    return { restored: false, message: 'No active store subscription found for this account.' };
  }

  return { restored: true, ...best };
}

/** Pub/Sub push webhook from Google Play RTDN */
async function handleGoogleRtdnWebhook(body) {
  const encoded = body?.message?.data;
  if (!encoded) return { ignored: true, reason: 'missing_message_data' };

  const decoded = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
  const subNotif = decoded?.subscriptionNotification;
  if (!subNotif?.purchaseToken) {
    console.info('[iap-google-webhook] ignored non-subscription RTDN event:', JSON.stringify(Object.keys(decoded || {})));
    return { ignored: true, reason: 'not_subscription_event' };
  }

  console.info(
    `[iap-google-webhook] received type=${subNotif.notificationType} product=${subNotif.subscriptionId || '-'} token=...${String(subNotif.purchaseToken).slice(-6)}`,
  );

  const rows = await query(
    `SELECT ps.*, pt.country_code
     FROM payment_subscriptions ps
     LEFT JOIN payment_pricing_tiers pt ON ps.pricing_tier_id = pt.id
     WHERE ps.provider = 'google_play' AND ps.store_purchase_token = ?
     ORDER BY ps.created_at DESC LIMIT 1`,
    [subNotif.purchaseToken],
  );
  const sub = rows[0];
  if (!sub?.guardian_id) {
    console.warn(
      `[iap-google-webhook] ignored unknown purchase token product=${subNotif.subscriptionId || '-'} token=...${String(subNotif.purchaseToken).slice(-6)}`,
    );
    return { ignored: true, reason: 'unknown_purchase_token' };
  }

  const verification = await iapStoresService.verifyGoogleSubscription({
    purchaseToken: subNotif.purchaseToken,
    expectedProductId: subNotif.subscriptionId || sub.store_product_id,
  });

  const tier = sub.pricing_tier_id
    ? await pricingService.getPricingTierById(sub.pricing_tier_id)
    : await pricingService.getTierForCountryAndElderCount(sub.country_code || '*', sub.elder_count || 1);

  await upsertStoreSubscriptionAndProfile({
    guardianId: sub.guardian_id,
    tier: tier || { id: sub.pricing_tier_id, elder_count: sub.elder_count, amount: sub.amount, currency: sub.currency, interval_days: 365 },
    verification,
  });

  return { processed: true, notificationType: subNotif.notificationType, guardianId: sub.guardian_id };
}

/** App Store Server Notifications V2 webhook */
async function handleAppleNotificationWebhook(body) {
  const signedPayload = body?.signedPayload;
  if (!signedPayload) throw badRequest('signedPayload is required');

  const { notification, tx, renewal, environment } = await iapStoresService.decodeAppleNotification(signedPayload);
  const originalTxId = tx?.originalTransactionId ? String(tx.originalTransactionId) : null;
  if (!originalTxId) {
    console.info(`[iap-apple-webhook] ignored type=${notification?.notificationType || '-'} missing originalTransactionId`);
    return { ignored: true, reason: 'missing_original_transaction_id' };
  }

  console.info(
    `[iap-apple-webhook] received type=${notification.notificationType} subtype=${notification.subtype || '-'} env=${environment} originalTx=${originalTxId} product=${tx?.productId || '-'}`,
  );

  const rows = await query(
    `SELECT ps.*, pt.country_code
     FROM payment_subscriptions ps
     LEFT JOIN payment_pricing_tiers pt ON ps.pricing_tier_id = pt.id
     WHERE ps.provider = 'apple_iap' AND ps.store_transaction_id = ?
     ORDER BY ps.created_at DESC LIMIT 1`,
    [originalTxId],
  );
  const sub = rows[0];
  if (!sub?.guardian_id) {
    console.warn(`[iap-apple-webhook] ignored unknown originalTx=${originalTxId}`);
    return { ignored: true, reason: 'unknown_original_transaction' };
  }

  const type = String(notification.notificationType || '');
  const expiresMs = tx?.expiresDate ? Number(tx.expiresDate) : null;
  const startsMs = tx?.purchaseDate ? Number(tx.purchaseDate) : Date.now();
  const isRevokedOrExpired = type === 'EXPIRED' || type === 'REVOKE' || type === 'REFUND' || type === 'GRACE_PERIOD_EXPIRED';
  const entitled = !isRevokedOrExpired && Boolean(expiresMs && expiresMs > Date.now());
  const autoRenew = Number(renewal?.autoRenewStatus) === 1;

  const verification = {
    provider: 'apple_iap',
    entitled,
    subscriptionState: type,
    productId: tx?.productId || sub.store_product_id,
    basePlanId: null,
    offerId: tx?.offerIdentifier || null,
    transactionId: originalTxId,
    purchaseToken: null,
    autoRenew: entitled && autoRenew,
    cancelScheduled: entitled && !autoRenew,
    isTrial: Number(tx?.offerType) === 1,
    startsAt: new Date(startsMs),
    expiresAt: expiresMs ? new Date(expiresMs) : new Date(),
    environment,
  };

  const tier = sub.pricing_tier_id
    ? await pricingService.getPricingTierById(sub.pricing_tier_id)
    : await pricingService.getTierForCountryAndElderCount(sub.country_code || '*', sub.elder_count || 1);

  await upsertStoreSubscriptionAndProfile({
    guardianId: sub.guardian_id,
    tier: tier || { id: sub.pricing_tier_id, elder_count: sub.elder_count, amount: sub.amount, currency: sub.currency, interval_days: 365 },
    verification,
  });

  return { processed: true, notificationType: type, guardianId: sub.guardian_id };
}

module.exports = {
  verifyAndApplyIapPurchase,
  restoreIapPurchases,
  handleGoogleRtdnWebhook,
  handleAppleNotificationWebhook,
};
