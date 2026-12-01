const paymentsService = require('../services/payments.mysql');

function handleError(res, err, fallback) {
  const status = err?.status || err?.statusCode || (err?.error?.code === 'BAD_REQUEST_ERROR' ? 400 : 500);
  let message = err?.error?.description || err?.message || fallback;
  const code = err?.error?.code || err?.code;

  if (err?.error?.description === 'Currency provided is not supported' || err?.error?.field === 'currency') {
    message = 'Currency provided is not supported by the payment gateway. If international payments (USD/multi-currency) are not enabled on your Razorpay account, use INR or enable International Payments in the Razorpay Dashboard.';
  }

  if (status >= 500) {
    console.error('[payments]', err);
  } else {
    console.warn(`[payments] ${status} ${code || 'ERROR'}: ${message}`);
  }
  return res.status(status).json({ success: false, message, code });
}

/** GET /api/payments/pricing */
async function getPricing(req, res) {
  try {
    const userId = req.auth.userId;
    const summary = await paymentsService.getPricingSummaryForGuardian(userId);
    console.info(
      `[payments] pricing summary guardian=${userId} country=${summary.country_code} status=${summary.plan_status} provider=${summary.plan_provider || 'none'} sku=${summary.current_tier?.google_product_id || summary.current_tier?.apple_product_id || 'none'}`,
    );
    return res.json({ success: true, ...summary });
  } catch (err) {
    return handleError(res, err, 'Could not load pricing.');
  }
}

/** GET /api/payments/pricing/tiers — all selectable tiers for the mobile Plan Selection screen. */
async function listPricingTiers(req, res) {
  try {
    const userId = req.auth.userId;
    const result = await paymentsService.listTiersForGuardian(userId);
    const skuSummary = (result.tiers || [])
      .map((t) => `${t.elder_count}e:gp=${t.google_product_id || '-'}|ap=${t.apple_product_id || '-'}`)
      .join(',');
    console.info(
      `[payments] pricing tiers guardian=${userId} country=${result.country_code} count=${result.tiers?.length || 0} [${skuSummary}]`,
    );
    return res.json({ success: true, ...result });
  } catch (err) {
    return handleError(res, err, 'Could not load pricing tiers.');
  }
}

/** POST /api/payments/orders — always a renewal order (first payment or post-expiry renewal). */
async function createOrder(req, res) {
  try {
    const elderCount = req.body?.elder_count ? Number(req.body.elder_count) : null;
    const order = await paymentsService.createRenewalOrder(req.auth.userId, req.body?.coupon_code, elderCount);
    return res.status(201).json({
      success: true,
      order,
      razorpay_key_id: process.env.RAZORPAY_KEY_ID || null,
    });
  } catch (err) {
    return handleError(res, err, 'Could not create order.');
  }
}

async function startTrial(req, res) {
  try {
    const trial = await paymentsService.startTrialForGuardian(req.auth.userId);
    return res.status(201).json({ success: true, trial });
  } catch (err) { return handleError(res, err, 'Could not start trial.'); }
}

async function validateCoupon(req, res) {
  try {
    const elderCount = req.body?.elder_count ? Number(req.body.elder_count) : null;
    const result = await paymentsService.previewCouponForGuardian(req.auth.userId, req.body?.coupon_code, elderCount);
    return res.json({ success: true, ...result });
  } catch (err) { return handleError(res, err, 'Could not validate coupon.'); }
}

/** POST /api/payments/orders/:id/verify — body: razorpay_payment_id, razorpay_order_id, razorpay_signature */
async function verifyOrder(req, res) {
  try {
    const { razorpay_payment_id: razorpayPaymentId, razorpay_order_id: razorpayOrderId, razorpay_signature: razorpaySignature } = req.body ?? {};
    if (!razorpayPaymentId || !razorpayOrderId || !razorpaySignature) {
      return res.status(400).json({ success: false, message: 'razorpay_payment_id, razorpay_order_id, and razorpay_signature are required.' });
    }

    const { order, alreadyApplied } = await paymentsService.verifyAndApplyOrder(
      req.params.id,
      req.auth.userId,
      { razorpayPaymentId, razorpayOrderId, razorpaySignature },
    );
    return res.json({ success: true, order, already_applied: alreadyApplied });
  } catch (err) {
    return handleError(res, err, 'Could not verify payment.');
  }
}

/**
 * Route-level gate for /dev-complete (ADR 0005) — must run BEFORE requireJwtAuth so an
 * unauthenticated caller gets the same 404 as everyone else when ALLOW_DEV_PAYMENTS isn't
 * 'true', rather than a 401 that would reveal the route exists.
 */
function requireDevPaymentsEnabled(req, res, next) {
  if (process.env.ALLOW_DEV_PAYMENTS !== 'true') {
    return res.status(404).json({ success: false, message: 'Not found' });
  }
  return next();
}

/**
 * POST /api/payments/dev-complete — DEV ONLY (ADR 0005). Gated behind ALLOW_DEV_PAYMENTS by
 * requireDevPaymentsEnabled above; simulates a successful renewal payment so the guardian
 * onboarding flow is testable before real Razorpay checkout ships on mobile.
 * Body: { elder_count }.
 */
async function devComplete(req, res) {
  try {
    const elderCount = Number(req.body?.elder_count);
    if (!Number.isInteger(elderCount) || elderCount < 1) {
      return res.status(400).json({ success: false, message: 'elder_count must be an integer >= 1' });
    }

    const { order, plan } = await paymentsService.devCompletePayment(req.auth.userId, elderCount);
    return res.json({ success: true, order, plan });
  } catch (err) {
    return handleError(res, err, 'Could not complete dev payment.');
  }
}

/** GET /api/payments/history */
async function getHistory(req, res) {
  try {
    const orders = await paymentsService.getHistoryForGuardian(req.auth.userId);
    return res.json({ success: true, orders });
  } catch (err) {
    return handleError(res, err, 'Could not load payment history.');
  }
}

const subscriptionsService = require('../services/payment-subscriptions.mysql');
const iapService = require('../services/payment-iap.mysql');

/** POST /api/payments/subscriptions/create */
async function createSubscription(req, res) {
  try {
    const elderCount = req.body?.elder_count ? Number(req.body.elder_count) : null;
    const result = await subscriptionsService.createSubscriptionWithTrial(req.auth.userId, elderCount);
    return res.status(201).json({
      success: true,
      ...result,
    });
  } catch (err) {
    return handleError(res, err, 'Could not create subscription.');
  }
}

/** POST /api/payments/subscriptions/verify */
async function verifySubscription(req, res) {
  try {
    const {
      razorpay_payment_id: razorpayPaymentId,
      razorpay_subscription_id: razorpaySubscriptionId,
      razorpay_signature: razorpaySignature,
    } = req.body ?? {};

    if (!razorpayPaymentId || !razorpaySubscriptionId || !razorpaySignature) {
      return res.status(400).json({
        success: false,
        message: 'razorpay_payment_id, razorpay_subscription_id, and razorpay_signature are required.',
      });
    }

    const result = await subscriptionsService.verifySubscriptionAuth(req.auth.userId, {
      razorpayPaymentId,
      razorpaySubscriptionId,
      razorpaySignature,
    });
    return res.json({ success: true, ...result });
  } catch (err) {
    return handleError(res, err, 'Could not verify subscription.');
  }
}

/** POST /api/payments/subscriptions/cancel */
async function cancelSubscription(req, res) {
  try {
    const cancelImmediately = Boolean(req.body?.cancel_immediately);
    const result = await subscriptionsService.cancelSubscriptionForGuardian(req.auth.userId, { cancelImmediately });
    return res.json({ success: true, ...result });
  } catch (err) {
    return handleError(res, err, 'Could not cancel subscription.');
  }
}

/** GET /api/payments/subscriptions/current */
async function getCurrentSubscription(req, res) {
  try {
    const subscription = await subscriptionsService.getCurrentSubscriptionForGuardian(req.auth.userId);
    return res.json({ success: true, subscription });
  } catch (err) {
    return handleError(res, err, 'Could not get subscription.');
  }
}

/** POST /api/payments/iap/verify — verifies Google Play / Apple App Store subscription purchase */
async function verifyIap(req, res) {
  try {
    const userId = req.auth.userId;
    const {
      platform,
      product_id: productId,
      transaction_id: transactionId,
      purchase_token: purchaseToken,
      elder_count: elderCount,
    } = req.body ?? {};
    const tokenHint = purchaseToken ? `...${String(purchaseToken).slice(-6)}` : '-';
    console.info(
      `[iap] verify start guardian=${userId} platform=${platform} product=${productId} tx=${transactionId || '-'} token=${tokenHint} elderCount=${elderCount || '-'}`,
    );
    const result = await iapService.verifyAndApplyIapPurchase(userId, {
      platform,
      productId,
      transactionId,
      purchaseToken,
      elderCount: elderCount ? Number(elderCount) : null,
    });
    console.info(
      `[iap] verify success guardian=${userId} sub=${result.subscription_id} provider=${result.provider} status=${result.plan_status} elders=${result.elder_count} expires=${result.plan_expires_at}`,
    );
    return res.json({ success: true, ...result });
  } catch (err) {
    return handleError(res, err, 'Could not verify store subscription.');
  }
}

/** POST /api/payments/iap/restore — verifies store purchases from device and restores highest active tier */
async function restoreIap(req, res) {
  try {
    const userId = req.auth.userId;
    const purchases = req.body?.purchases;
    console.info(`[iap] restore start guardian=${userId} items=${Array.isArray(purchases) ? purchases.length : 0}`);
    const result = await iapService.restoreIapPurchases(userId, purchases);
    console.info(
      `[iap] restore done guardian=${userId} restored=${result.restored} provider=${result.provider || '-'} status=${result.plan_status || '-'}`,
    );
    return res.json({ success: true, ...result });
  } catch (err) {
    return handleError(res, err, 'Could not restore store purchases.');
  }
}

module.exports = {
  getPricing,
  startTrial,
  validateCoupon,
  listPricingTiers,
  createOrder,
  verifyOrder,
  getHistory,
  requireDevPaymentsEnabled,
  devComplete,
  createSubscription,
  verifySubscription,
  cancelSubscription,
  getCurrentSubscription,
  verifyIap,
  restoreIap,
};
