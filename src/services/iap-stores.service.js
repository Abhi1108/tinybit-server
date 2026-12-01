const fs = require('fs');
const { GoogleAuth } = require('google-auth-library');
const {
  AppStoreServerAPIClient,
  SignedDataVerifier,
  Environment,
} = require('@apple/app-store-server-library');

const ANDROID_PUBLISHER_SCOPE = 'https://www.googleapis.com/auth/androidpublisher';
const DEFAULT_ANDROID_PACKAGE = 'com.cloudblue.tinybit';
const DEFAULT_APPLE_BUNDLE_ID = 'com.tinybit';

let cachedGoogleAuth = null;

function createConfigError(message) {
  const err = new Error(message);
  err.status = 503;
  err.code = 'IAP_NOT_CONFIGURED';
  return err;
}

function resolveSecretOrFile(value) {
  const raw = String(value || '').trim();
  if (!raw) return null;
  if (raw.startsWith('{') || raw.includes('-----BEGIN')) {
    return raw.replace(/\\n/g, '\n');
  }
  if (fs.existsSync(raw)) {
    return fs.readFileSync(raw, 'utf8');
  }
  return raw.replace(/\\n/g, '\n');
}

function getGoogleAuthClient() {
  if (cachedGoogleAuth) return cachedGoogleAuth;

  const rawCreds = resolveSecretOrFile(process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON);
  if (!rawCreds) {
    throw createConfigError(
      'Google Play Billing verification is not configured on the server (missing GOOGLE_PLAY_SERVICE_ACCOUNT_JSON).',
    );
  }

  let credentials;
  try {
    credentials = JSON.parse(rawCreds);
  } catch (err) {
    throw createConfigError(`Invalid GOOGLE_PLAY_SERVICE_ACCOUNT_JSON: ${err.message}`);
  }

  cachedGoogleAuth = new GoogleAuth({
    credentials,
    scopes: [ANDROID_PUBLISHER_SCOPE],
  });
  return cachedGoogleAuth;
}

/**
 * Verifies a Google Play subscription purchase via Android Publisher API v3 (subscriptionsv2.get)
 * and acknowledges it if unacknowledged (Google refunds unacknowledged purchases after 3 days).
 */
async function verifyGoogleSubscription({ purchaseToken, expectedProductId = null }) {
  const token = String(purchaseToken || '').trim();
  if (!token) {
    const err = new Error('purchase_token is required for Google Play verification.');
    err.status = 400;
    throw err;
  }

  const packageName = String(process.env.GOOGLE_PLAY_PACKAGE_NAME || DEFAULT_ANDROID_PACKAGE).trim();
  const auth = getGoogleAuthClient();
  const client = await auth.getClient();

  console.info(
    `[iap-google] verifying package=${packageName} expectedProduct=${expectedProductId || '-'} token=...${token.slice(-6)}`,
  );
  const url = `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${encodeURIComponent(packageName)}/purchases/subscriptionsv2/tokens/${encodeURIComponent(token)}`;
  let data;
  try {
    const res = await client.request({ url, method: 'GET' });
    data = res.data || {};
  } catch (err) {
    console.error(
      `[iap-google] subscriptionsv2.get failed status=${err?.response?.status || err?.code || 'ERR'} msg=${err?.response?.data?.error?.message || err.message}`,
    );
    throw err;
  }

  const lineItems = Array.isArray(data.lineItems) ? data.lineItems : [];
  const item = expectedProductId
    ? (lineItems.find((li) => li.productId === expectedProductId) || lineItems[0])
    : lineItems[0];

  const productId = item?.productId || expectedProductId || null;
  const basePlanId = item?.offerDetails?.basePlanId || null;
  const state = data.subscriptionState || 'SUBSCRIPTION_STATE_UNSPECIFIED';
  const isActive = state === 'SUBSCRIPTION_STATE_ACTIVE' || state === 'SUBSCRIPTION_STATE_IN_GRACE_PERIOD';
  const isCanceled = state === 'SUBSCRIPTION_STATE_CANCELED';
  const expiryDate = item?.expiryTime ? new Date(item.expiryTime) : null;
  const notExpired = Boolean(expiryDate && !Number.isNaN(expiryDate.getTime()) && expiryDate.getTime() > Date.now());
  const autoRenewEnabled = Boolean(item?.autoRenewingPlan?.autoRenewEnabled);

  // Acknowledge mandatory within 3 days of purchase for active/canceled-but-paid purchases.
  if (
    (isActive || (isCanceled && notExpired)) &&
    productId &&
    data.acknowledgementState &&
    data.acknowledgementState !== 'ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED'
  ) {
    console.info(`[iap-google] acknowledging product=${productId} token=...${token.slice(-6)}`);
    const ackUrl = `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${encodeURIComponent(packageName)}/purchases/subscriptions/${encodeURIComponent(productId)}/tokens/${encodeURIComponent(token)}:acknowledge`;
    await client.request({
      url: ackUrl,
      method: 'POST',
      data: { developerPayload: 'tinybit-verified' },
    });
    console.info(`[iap-google] acknowledged product=${productId} token=...${token.slice(-6)}`);
  }

  // Note: subscriptionsv2 also marks canceled-until-period-end as SUBSCRIPTION_STATE_CANCELED
  // while `expiryTime > now`, so grant entitlement whenever state is active/grace OR canceled with future expiry.
  const entitled = isActive || (isCanceled && notExpired);
  const startDate = data.startTime ? new Date(data.startTime) : new Date();
  const isTrial = Boolean(
    Array.isArray(item?.offerDetails?.offerTags) &&
    item.offerDetails.offerTags.some((tag) => /trial/i.test(String(tag))),
  ) || Boolean(data.testPurchase && data.subscriptionState === 'SUBSCRIPTION_STATE_ACTIVE' && item?.offerDetails?.offerId);
  const environment = data.testPurchase ? 'sandbox' : 'production';

  console.info(
    `[iap-google] verified product=${productId} basePlan=${basePlanId || '-'} state=${state} ack=${data.acknowledgementState || '-'} entitled=${entitled} trial=${isTrial} autoRenew=${autoRenewEnabled && !isCanceled} env=${environment} expires=${expiryDate ? expiryDate.toISOString() : '-'}`,
  );

  return {
    provider: 'google_play',
    entitled,
    subscriptionState: state,
    productId,
    basePlanId,
    offerId: item?.offerDetails?.offerId || null,
    transactionId: data.latestOrderId || token.slice(0, 64),
    purchaseToken: token,
    autoRenew: autoRenewEnabled && !isCanceled,
    cancelScheduled: isCanceled && notExpired,
    isTrial,
    startsAt: startDate,
    expiresAt: expiryDate,
    environment,
    raw: data,
  };
}

function getAppleCredentials() {
  const keyId = String(process.env.APPLE_IAP_KEY_ID || '').trim();
  const issuerId = String(process.env.APPLE_IAP_ISSUER_ID || '').trim();
  const privateKey = resolveSecretOrFile(process.env.APPLE_IAP_PRIVATE_KEY);
  const bundleId = String(process.env.APPLE_BUNDLE_ID || DEFAULT_APPLE_BUNDLE_ID).trim();
  const appAppleId = process.env.APPLE_APP_ID ? Number(process.env.APPLE_APP_ID) : undefined;

  if (!keyId || !issuerId || !privateKey) {
    throw createConfigError(
      'Apple IAP verification is not configured on the server (missing APPLE_IAP_KEY_ID, APPLE_IAP_ISSUER_ID, or APPLE_IAP_PRIVATE_KEY).',
    );
  }
  return { keyId, issuerId, privateKey, bundleId, appAppleId };
}

function loadAppleRootCAs() {
  const raw = String(process.env.APPLE_ROOT_CA_PATH || '').trim();
  if (!raw) return null;
  const buffers = [];
  for (const part of raw.split(',').map((s) => s.trim()).filter(Boolean)) {
    if (fs.existsSync(part)) {
      buffers.push(fs.readFileSync(part));
    }
  }
  return buffers.length ? buffers : null;
}

/**
 * Decodes JWS payload returned directly over HTTPS from Apple App Store Server API.
 * When APPLE_ROOT_CA_PATH is set, verifies the JWS chain with SignedDataVerifier too.
 */
async function decodeAppleSignedPayload(jws, verifier) {
  if (!jws) return null;
  if (verifier) {
    return verifier.verifyAndDecodeTransaction(jws);
  }
  const parts = String(jws).split('.');
  if (parts.length !== 3) return null;
  return JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
}

async function decodeAppleRenewalPayload(jws, verifier) {
  if (!jws) return null;
  if (verifier) {
    return verifier.verifyAndDecodeRenewalInfo(jws);
  }
  const parts = String(jws).split('.');
  if (parts.length !== 3) return null;
  return JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
}

function buildAppleVerifier(creds, env) {
  const rootCAs = loadAppleRootCAs();
  if (!rootCAs) return null;
  return new SignedDataVerifier(
    rootCAs,
    true,
    env,
    creds.bundleId,
    env === Environment.PRODUCTION ? creds.appAppleId : undefined,
  );
}

/**
 * Queries Apple App Store Server API v2 for a transaction ID (tries Production first, then Sandbox
 * if Apple reports the transaction wasn't found in Production — supporting TestFlight & Xcode builds).
 */
async function verifyAppleSubscription({ transactionId, expectedProductId = null }) {
  const txId = String(transactionId || '').trim();
  if (!txId) {
    const err = new Error('transaction_id is required for Apple IAP verification.');
    err.status = 400;
    throw err;
  }

  const creds = getAppleCredentials();
  const environments = [Environment.PRODUCTION, Environment.SANDBOX];
  let statusResp = null;
  let matchedEnv = Environment.PRODUCTION;
  let lastErr = null;

  for (const env of environments) {
    try {
      const client = new AppStoreServerAPIClient(
        creds.privateKey,
        creds.keyId,
        creds.issuerId,
        creds.bundleId,
        env,
      );
      statusResp = await client.getAllSubscriptionStatuses(txId);
      matchedEnv = env;
      break;
    } catch (err) {
      lastErr = err;
      console.info(`[iap-apple] tx=${txId} env=${env === Environment.SANDBOX ? 'sandbox' : 'production'} lookup miss: ${err.message}`);
    }
  }

  if (!statusResp) {
    console.error(`[iap-apple] verification failed tx=${txId}: ${lastErr?.message || 'unknown error'}`);
    const err = new Error(lastErr?.message || 'Could not verify transaction with Apple App Store.');
    err.status = 400;
    throw err;
  }

  const verifier = buildAppleVerifier(creds, matchedEnv);
  const groups = Array.isArray(statusResp.data) ? statusResp.data : [];
  let chosen = null;

  for (const group of groups) {
    for (const item of (group.lastTransactions || [])) {
      const tx = await decodeAppleSignedPayload(item.signedTransactionInfo, verifier);
      const renewal = await decodeAppleRenewalPayload(item.signedRenewalInfo, verifier);
      if (expectedProductId && tx?.productId === expectedProductId) {
        chosen = { item, tx, renewal };
        break;
      }
      if (!chosen) chosen = { item, tx, renewal };
    }
    if (chosen && (!expectedProductId || chosen.tx?.productId === expectedProductId)) break;
  }

  if (!chosen?.tx) {
    const err = new Error('No matching App Store subscription found for this transaction.');
    err.status = 404;
    throw err;
  }

  // Status 1 = active, 4 = grace period. Status 2 = expired, 3 = billing retry, 5 = revoked.
  const appleStatus = Number(chosen.item.status);
  const expiresMs = chosen.tx.expiresDate ? Number(chosen.tx.expiresDate) : null;
  const startsMs = chosen.tx.purchaseDate ? Number(chosen.tx.purchaseDate) : Date.now();
  const notExpired = Boolean(expiresMs && expiresMs > Date.now());
  const entitled = (appleStatus === 1 || appleStatus === 4) && notExpired;
  const autoRenew = Number(chosen.renewal?.autoRenewStatus) === 1;
  const isTrial = Number(chosen.tx.offerType) === 1;
  const environment = matchedEnv === Environment.SANDBOX ? 'sandbox' : 'production';

  console.info(
    `[iap-apple] verified product=${chosen.tx.productId || expectedProductId} status=${appleStatus} entitled=${entitled} trial=${isTrial} autoRenew=${autoRenew} env=${environment} expires=${expiresMs ? new Date(expiresMs).toISOString() : '-'}`,
  );

  return {
    provider: 'apple_iap',
    entitled,
    subscriptionState: String(appleStatus),
    productId: chosen.tx.productId || expectedProductId,
    basePlanId: null,
    offerId: chosen.tx.offerIdentifier || null,
    transactionId: String(chosen.tx.originalTransactionId || chosen.tx.transactionId || txId),
    purchaseToken: null,
    autoRenew,
    cancelScheduled: entitled && !autoRenew,
    isTrial,
    startsAt: new Date(startsMs),
    expiresAt: expiresMs ? new Date(expiresMs) : null,
    environment,
    raw: { status: appleStatus, tx: chosen.tx, renewal: chosen.renewal },
  };
}

/** Verifies and decodes an App Store Server Notification V2 signedPayload JWS. */
async function decodeAppleNotification(signedPayload) {
  const creds = getAppleCredentials();
  for (const env of [Environment.PRODUCTION, Environment.SANDBOX]) {
    const verifier = buildAppleVerifier(creds, env);
    if (!verifier) continue;
    try {
      const notification = await verifier.verifyAndDecodeNotification(signedPayload);
      const tx = notification.data?.signedTransactionInfo
        ? await verifier.verifyAndDecodeTransaction(notification.data.signedTransactionInfo)
        : null;
      const renewal = notification.data?.signedRenewalInfo
        ? await verifier.verifyAndDecodeRenewalInfo(notification.data.signedRenewalInfo)
        : null;
      return { notification, tx, renewal, environment: env === Environment.SANDBOX ? 'sandbox' : 'production' };
    } catch {
      // try next environment
    }
  }
  throw createConfigError(
    'Apple Server Notification V2 signature verification requires APPLE_ROOT_CA_PATH (AppleRootCA-G3.cer).',
  );
}

module.exports = {
  verifyGoogleSubscription,
  verifyAppleSubscription,
  decodeAppleNotification,
};
