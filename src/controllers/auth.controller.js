const { toE164, phoneToAuthEmail, formatMobile, canonicalizeE164, authEmailFromE164, isSyntheticPhoneEmail } = require('../utils/phone');
const { verifyVerificationToken } = require('../utils/verificationToken');
const crypto = require('crypto');
const { execute, withTransaction } = require('../config/mysql');
const { softDeleteProfile } = require('../services/admin.service');
const { purgeUserById } = require('../services/user-purge.service');
const {
  findOrCreateByPhone,
  findByPhone,
  createUserWithPassword,
  verifyPassword,
  issueSession,
  revokeRefreshToken,
  revokeAllRefreshTokensForUser,
  refreshSessionFromToken,
  findOrCreateByGoogle,
  findOrCreateByApple,
  isProfileDeleted,
} = require('../services/auth-users.service');
const { getOrCreateMonitorUser } = require('../services/monitor-user.service');
const { SUPPORT_EMAIL } = require('../config/support');
const subscriptionsService = require('../services/payment-subscriptions.mysql');
const { defaultCurrencyForCountry } = require('../services/payment-pricing.mysql');

const DEACTIVATED_MESSAGE = `Account is deactivated. If you want to activate, please contact ${SUPPORT_EMAIL}`;
const {
  upsertProfile,
  getProfileById,
  updateProfile: saveProfile,
} = require('../services/profiles.service');
const {
  getSettings: loadSettings,
  upsertSettings: saveSettings,
} = require('../services/user-settings.service');
const {
  verifyFirebaseIdToken,
  getFirebaseAdminStatus,
  peekJwtClaims,
  normalizeIdToken,
  MIN_FIREBASE_ID_TOKEN_LENGTH,
} = require('../services/firebase-admin.service');

const OTP_REMOVED_MESSAGE =
  'Twilio OTP was removed. Update the app and sign in with Firebase phone auth.';

/** POST /api/auth/otp/* — removed (Firebase phone auth on device). */
function deprecatedOtpEndpoint(_req, res) {
  return res.status(410).json({
    success: false,
    message: OTP_REMOVED_MESSAGE,
    hint: 'Install a recent TinyBit build. OTP is sent by Firebase on the device, then exchanged at POST /api/auth/phone.',
  });
}

/** POST /api/auth/login */
async function login(req, res) {
  try {
    const { verificationToken, password } = req.body ?? {};
    if (!verificationToken || !password) {
      return res.status(400).json({ success: false, message: 'Verification token and password are required' });
    }

    const { phone, countryCode } = verifyVerificationToken(verificationToken);
    const phoneE164 = toE164(phone, countryCode);

    const user = await findByPhone(phoneE164);
    if (!user || !(await verifyPassword(user, password))) {
      return res.status(401).json({
        success: false,
        message: 'Invalid password or account not found',
        code: 'AUTH_FAILED',
      });
    }

    if (await isProfileDeleted(user.id)) {
      return res.status(403).json({
        success: false,
        message: DEACTIVATED_MESSAGE,
        code: 'ACCOUNT_DEACTIVATED',
        supportEmail: SUPPORT_EMAIL,
      });
    }

    const session = await issueSession(user);

    return res.json({
      success: true,
      session,
    });
  } catch (err) {
    console.error('[auth/login]', err);
    const status = err.message?.includes('expired') ? 400 : 500;
    return res.status(status).json({ success: false, message: err.message || 'Login failed' });
  }
}

/**
 * POST /api/auth/monitor-login — programmatic login for the n8n morning health-report bot.
 * Env-gated by MONITOR_LOGIN_USERNAME / MONITOR_LOGIN_PASSWORD (404 if unset, same pattern as
 * /api/payments/dev-complete). Credentials are compared in constant time and NEVER stored in the
 * DB; the underlying user is a passwordless, lazily-created "monitor" account (see
 * src/services/monitor-user.service.js) that the normal /api/auth/login can never authenticate.
 * Returns the standard session shape so the rest of the flow is unchanged.
 */
async function monitorLogin(req, res) {
  const envUsername = process.env.MONITOR_LOGIN_USERNAME;
  const envPassword = process.env.MONITOR_LOGIN_PASSWORD;
  if (!envUsername || !envPassword) {
    // Hide the route when the feature is off — don't reveal it exists.
    return res.status(404).json({ success: false, message: 'Not found' });
  }

  const { username, password } = req.body ?? {};
  const loginId = String(username ?? '').trim();
  const pass = String(password ?? '');

  if (!loginId || !pass) {
    return res.status(400).json({ success: false, message: 'Username and password are required' });
  }

  const validUsername = Buffer.from(loginId).length === Buffer.from(envUsername).length
    && crypto.timingSafeEqual(Buffer.from(loginId), Buffer.from(envUsername));
  const validPassword = Buffer.from(pass).length === Buffer.from(envPassword).length
    && crypto.timingSafeEqual(Buffer.from(pass), Buffer.from(envPassword));

  if (!validUsername || !validPassword) {
    return res.status(401).json({ success: false, message: 'Invalid credentials', code: 'AUTH_FAILED' });
  }

  try {
    const user = await getOrCreateMonitorUser();
    const session = await issueSession(user);
    return res.json({ success: true, session });
  } catch (err) {
    console.error('[auth/monitor-login]', err);
    return res.status(500).json({ success: false, message: err.message || 'Monitor login failed' });
  }
}

/** POST /api/auth/register */
async function register(req, res) {
  try {
    const { verificationToken, password, fullName } = req.body ?? {};
    if (!verificationToken || !password || !fullName?.trim()) {
      return res.status(400).json({
        success: false,
        message: 'Verification token, password, and full name are required',
      });
    }

    if (password.length < 8) {
      return res.status(400).json({ success: false, message: 'Password must be at least 8 characters' });
    }

    const { phone, countryCode } = verifyVerificationToken(verificationToken);
    const phoneE164 = toE164(phone, countryCode);
    const email = phoneToAuthEmail(phone, countryCode);
    const mobile = formatMobile(phone, countryCode);
    const trimmedName = fullName.trim();

    let user;
    try {
      user = await createUserWithPassword({ phoneE164, email, password });
    } catch (err) {
      if (err.code === 'USER_EXISTS') {
        return res.status(409).json({
          success: false,
          message: 'Account already exists. Please log in instead.',
          code: 'USER_EXISTS',
        });
      }
      console.error('[auth/register] createUser:', err.message);
      return res.status(500).json({ success: false, message: err.message ?? 'Could not create account' });
    }

    // full_name hint for onboarding — profile row may be completed in the app later
    await upsertProfile({
      id: user.id,
      full_name: trimmedName,
      email,
      mobile,
    });

    const session = await issueSession(user);

    return res.json({
      success: true,
      session,
    });
  } catch (err) {
    console.error('[auth/register]', err);
    const status = err.message?.includes('expired') ? 400 : 500;
    return res.status(status).json({ success: false, message: err.message || 'Registration failed' });
  }
}

/** POST /api/auth/refresh */
async function refreshSession(req, res) {
  try {
    const { refresh_token: refreshToken } = req.body ?? {};
    console.log('[auth/refresh] START - refreshToken received:', refreshToken ? `${refreshToken.slice(0, 16)}...` : 'EMPTY');

    if (!refreshToken) {
      console.log('[auth/refresh] FAIL - refresh_token is missing');
      return res.status(400).json({ success: false, message: 'refresh_token is required' });
    }

    const session = await refreshSessionFromToken(refreshToken);
    console.log('[auth/refresh] SUCCESS - new session issued for user:', session.user.email);

    return res.json({
      success: true,
      session,
    });
  } catch (err) {
    console.error('[auth/refresh] FAIL - error:', err.message || err);
    if (err.status === 403) {
      return res.status(403).json({ success: false, message: err.message });
    }
    const status = err.status === 401 ? 401 : 500;
    return res.status(status).json({ success: false, message: 'Session refresh failed' });
  }
}

/** POST /api/auth/logout */
async function logout(req, res) {
  try {
    const { refresh_token: refreshToken } = req.body ?? {};
    if (!refreshToken) {
      return res.status(400).json({ success: false, message: 'refresh_token is required' });
    }

    await revokeRefreshToken(refreshToken);

    return res.json({ success: true, message: 'Logged out' });
  } catch (err) {
    console.error('[auth/logout]', err);
    return res.status(500).json({ success: false, message: 'Logout failed' });
  }
}

/**
 * POST /api/auth/delete-account — self-service instant permanent account deletion.
 * Cancels any active Razorpay recurring subscription immediately, revokes all refresh
 * tokens and push tokens, marks the profile trashed, and immediately runs
 * purgeUserById() (S3/storage sweep + cascading DELETE from app_users/profiles).
 */
async function deleteAccount(req, res) {
  try {
    const userId = req.auth?.userId;
    if (!userId) {
      return res.status(401).json({ success: false, message: 'Unauthorized' });
    }

    if (
      req.body &&
      Object.prototype.hasOwnProperty.call(req.body, 'confirmation') &&
      String(req.body.confirmation ?? '').trim().toLowerCase() !== 'delete'
    ) {
      return res.status(400).json({
        success: false,
        code: 'CONFIRMATION_REQUIRED',
        message: 'Please type "delete" to confirm permanent account deletion.',
      });
    }

    // Cancel any active Razorpay recurring subscription immediately first — if Razorpay
    // cancellation fails, abort deletion so billing isn't left active. Store-managed
    // subscriptions (Google Play / Apple IAP) are managed directly via the store.
    try {
      await subscriptionsService.cancelSubscriptionForGuardian(userId, { cancelImmediately: true });
    } catch (subErr) {
      if (subErr.code === 'STORE_MANAGED_SUBSCRIPTION') {
        console.info(`[auth/delete-account] user ${userId} has a store-managed subscription; proceeding with account deletion.`);
      } else if (subErr.status !== 404) {
        console.error(`[auth/delete-account] subscription cancellation failed for user ${userId}:`, subErr.message);
        return res.status(subErr.status || 502).json({
          success: false,
          message: subErr.message || 'Could not cancel active subscription. Account was not deleted.',
        });
      }
    }

    await withTransaction(async (conn) => {
      const exec = (sql, params) => conn.execute(sql, params).then(([result]) => result);
      await revokeAllRefreshTokensForUser(userId, exec);
      await exec('DELETE FROM push_tokens WHERE user_id = ?', [userId]);
      const result = await exec(
        `UPDATE profiles SET deleted_at = CURRENT_TIMESTAMP(3), deleted_by = ?
         WHERE id = ? AND deleted_at IS NULL`,
        ['self', userId],
      );
      if (result.affectedRows === 0) {
        const err = new Error('User not found or already deleted');
        err.status = 404;
        throw err;
      }
    });

    const purgeResult = await purgeUserById(userId, 'self', req.ip);
    console.info(
      `[auth/delete-account] permanently deleted user=${userId} purged=${Boolean(purgeResult?.purged)} objects=${purgeResult?.deletedObjectCount ?? 0}`,
    );

    return res.json({
      success: true,
      purged: Boolean(purgeResult?.purged),
      message: 'Account permanently deleted',
    });
  } catch (err) {
    console.error('[auth/delete-account]', err);
    return res.status(err.status || 500).json({ success: false, message: err.message || 'Could not delete account' });
  }
}

/** GET /api/auth/google/status — Firebase Admin config check (no secrets). */
function googleAuthStatus(req, res) {
  const status = getFirebaseAdminStatus();
  return res.json({
    success: true,
    ...status,
    phoneAuth: 'firebase-on-device',
    hint: status.projectMatchesApp === false
      ? `Vercel service account is for "${status.projectId}" but the app uses "${status.expectedProjectId}". ` +
        'Download the service account key from the same Firebase project as google-services.json.'
      : !status.configured
        ? 'Set FIREBASE_SERVICE_ACCOUNT_JSON on Vercel, then redeploy.'
        : 'Firebase Admin looks correctly configured. Phone OTP is sent on-device via Firebase; rebuild the app after updating google-services.json.',
  });
}

/** POST /api/auth/google — Firebase Google ID token → TinyBit session */
async function googleAuth(req, res) {
  try {
    const { idToken } = req.body ?? {};
    if (!idToken) {
      return res.status(400).json({ success: false, message: 'idToken is required' });
    }

    let token;
    try {
      token = normalizeIdToken(idToken);
    } catch (err) {
      return res.status(400).json({
        success: false,
        message: err.message || 'idToken is invalid',
      });
    }

    let decoded;
    try {
      decoded = await verifyFirebaseIdToken(token);
    } catch (err) {
      const status = getFirebaseAdminStatus();
      const claims = peekJwtClaims(token);
      console.error('[auth/google] token verify failed:', err.code || err.message, {
        adminProjectId: status.projectId,
        expectedProjectId: status.expectedProjectId,
        tokenLength: token.length,
        tokenClaims: claims,
      });

      let hint;
      if (token.length < MIN_FIREBASE_ID_TOKEN_LENGTH) {
        hint = 'App sent a value that is too short to be a Firebase ID token. Rebuild the app — OTP digits must not be sent as idToken.';
      } else if (claims?.iss && !String(claims.iss).includes('securetoken.google.com')) {
        hint = 'App sent a Google OAuth token, not a Firebase ID token. Rebuild the app and sign in again.';
      } else if (claims?.aud && claims.aud !== status.expectedProjectId) {
        hint = `Token audience is "${claims.aud}" but server expects "${status.expectedProjectId}".`;
      } else if (status.projectMatchesApp === false) {
        hint = `Server Firebase project (${status.projectId}) does not match app (${status.expectedProjectId}).`;
      }

      return res.status(401).json({
        success: false,
        message: 'Invalid Google sign-in token',
        hint,
      });
    }

    const email = decoded.email;
    if (!email) {
      return res.status(400).json({
        success: false,
        message: 'Google account must include an email address',
      });
    }

    // Deliberately NOT persisting decoded.name to profiles.full_name here — the mobile
    // onboarding flow (role.tsx -> your-name.tsx) must be the sole place full_name/role get
    // confirmed for a new user, same as phone-OTP sign-in. Pre-filling it from Google would
    // make the app's needsNameSetup/needsRoleSetup checks treat onboarding as already done,
    // skipping role selection entirely and permanently defaulting to the 'elder' DB default.
    // See src/services/auth-users.mysql.js#upsertGoogleProfile for the matching fix.
    const { user, isNewUser } = await findOrCreateByGoogle({
      email,
      firebaseUid: decoded.uid,
    });

    if (await isProfileDeleted(user.id)) {
      return res.status(403).json({
        success: false,
        message: DEACTIVATED_MESSAGE,
        code: 'ACCOUNT_DEACTIVATED',
        supportEmail: SUPPORT_EMAIL,
      });
    }

    const session = await issueSession(user);

    return res.json({
      success: true,
      isNewUser,
      session,
    });
  } catch (err) {
    console.error('[auth/google]', err);
    return res.status(500).json({ success: false, message: err.message || 'Google sign-in failed' });
  }
}

/** POST /api/auth/apple — Firebase Apple ID token → TinyBit session */
async function appleAuth(req, res) {
  try {
    const { idToken } = req.body ?? {};
    if (!idToken) {
      return res.status(400).json({ success: false, message: 'idToken is required' });
    }

    let token;
    try {
      token = normalizeIdToken(idToken);
    } catch (err) {
      return res.status(400).json({
        success: false,
        message: err.message || 'idToken is invalid',
      });
    }

    let decoded;
    try {
      decoded = await verifyFirebaseIdToken(token);
    } catch (err) {
      const status = getFirebaseAdminStatus();
      const claims = peekJwtClaims(token);
      console.error('[auth/apple] token verify failed:', err.code || err.message, {
        adminProjectId: status.projectId,
        expectedProjectId: status.expectedProjectId,
        tokenLength: token.length,
        tokenClaims: claims,
      });

      let hint;
      if (token.length < MIN_FIREBASE_ID_TOKEN_LENGTH) {
        hint = 'App sent a value that is too short to be a Firebase ID token. Rebuild the app — OTP digits must not be sent as idToken.';
      } else if (claims?.iss && !String(claims.iss).includes('securetoken.google.com')) {
        hint = 'App sent an Apple OAuth token, not a Firebase ID token. Rebuild the app and sign in again.';
      } else if (claims?.aud && claims.aud !== status.expectedProjectId) {
        hint = `Token audience is "${claims.aud}" but server expects "${status.expectedProjectId}".`;
      } else if (status.projectMatchesApp === false) {
        hint = `Server Firebase project (${status.projectId}) does not match app (${status.expectedProjectId}).`;
      }

      return res.status(401).json({
        success: false,
        message: 'Invalid Apple sign-in token',
        hint,
      });
    }

    const email = decoded.email;
    if (!email) {
      return res.status(400).json({
        success: false,
        message: 'Apple account must include an email address',
      });
    }

    // See findOrCreateByGoogle above / auth-users.mysql.js#upsertSocialProfile — same
    // deliberate omission of full_name/role from the provider applies here.
    const { user, isNewUser } = await findOrCreateByApple({
      email,
      firebaseUid: decoded.uid,
    });

    if (await isProfileDeleted(user.id)) {
      return res.status(403).json({
        success: false,
        message: DEACTIVATED_MESSAGE,
        code: 'ACCOUNT_DEACTIVATED',
        supportEmail: SUPPORT_EMAIL,
      });
    }

    const session = await issueSession(user);

    return res.json({
      success: true,
      isNewUser,
      session,
    });
  } catch (err) {
    console.error('[auth/apple]', err);
    return res.status(500).json({ success: false, message: err.message || 'Apple sign-in failed' });
  }
}

/** POST /api/auth/phone — Firebase phone ID token → TinyBit session */
async function phoneAuth(req, res) {
  try {
    const { idToken } = req.body ?? {};
    if (!idToken) {
      return res.status(400).json({ success: false, message: 'idToken is required' });
    }

    let token;
    try {
      token = normalizeIdToken(idToken);
    } catch (err) {
      return res.status(400).json({
        success: false,
        message: err.message || 'idToken is invalid',
      });
    }

    let decoded;
    try {
      decoded = await verifyFirebaseIdToken(token);
    } catch (err) {
      const status = getFirebaseAdminStatus();
      const claims = peekJwtClaims(token);
      console.error('[auth/phone] token verify failed:', err.code || err.message, {
        adminProjectId: status.projectId,
        expectedProjectId: status.expectedProjectId,
        tokenLength: token.length,
        tokenClaims: claims,
      });

      let hint;
      if (token.length < MIN_FIREBASE_ID_TOKEN_LENGTH) {
        hint = 'App sent a value that is too short to be a Firebase ID token. Rebuild the app — OTP digits must not be sent as idToken.';
      } else if (claims?.iss && !String(claims.iss).includes('securetoken.google.com')) {
        hint = 'App sent a non-Firebase token. Rebuild the app and sign in again.';
      } else if (claims?.aud && claims.aud !== status.expectedProjectId) {
        hint = `Token audience is "${claims.aud}" but server expects "${status.expectedProjectId}".`;
      } else if (status.projectMatchesApp === false) {
        hint = `Server Firebase project (${status.projectId}) does not match app (${status.expectedProjectId}).`;
      } else if (!status.configured) {
        hint = 'Set FIREBASE_SERVICE_ACCOUNT_JSON on Vercel, then redeploy tinybit-server.';
      }

      return res.status(401).json({
        success: false,
        message: 'Invalid phone sign-in token',
        hint,
      });
    }

    const phoneNumber = decoded.phone_number;
    if (!phoneNumber) {
      return res.status(400).json({
        success: false,
        message: 'Firebase token must include a verified phone_number claim',
      });
    }

    // Same canonicalizer the guardian "create elder" path uses, so a phone that was stored at
    // create time resolves to the identical E.164 here (Firebase already returns E.164 form).
    const phoneE164 = canonicalizeE164(phoneNumber);
    const email = authEmailFromE164(phoneE164);

    const { user, isNewUser } = await findOrCreateByPhone(phoneE164, email);

    if (isNewUser) {
      await upsertProfile({
        id: user.id,
        email: null,
        mobile: phoneE164,
      });
    }

    if (await isProfileDeleted(user.id)) {
      return res.status(403).json({
        success: false,
        message: DEACTIVATED_MESSAGE,
        code: 'ACCOUNT_DEACTIVATED',
        supportEmail: SUPPORT_EMAIL,
      });
    }

    const session = await issueSession(user);

    return res.json({
      success: true,
      isNewUser,
      session,
    });
  } catch (err) {
    console.error('[auth/phone]', err);
    return res.status(500).json({ success: false, message: err.message || 'Phone sign-in failed' });
  }
}

/** PATCH /api/auth/profile — upsert onboarding / profile fields (custom JWT auth, no client-side DB access). */
async function updateProfile(req, res) {
  try {
    const userId = req.auth?.userId;
    const email = req.auth?.email;
    const body = req.body ?? {};

    const allowed = [
      'role',
      'first_name',
      'last_name',
      'full_name',
      'email',
      'mobile',
      'location',
      'country',
      'country_code',
      'preferred_language',
      'timezone',
      'biological_sex',
      'height',
      'height_unit',
      'weight',
      'weight_unit',
      'date_of_birth',
      'blood_group',
      'medical_conditions',
      'other_condition',
      'allergies',
      'doctor_name',
      'doctor_contact',
      'emergency_name',
      'emergency_phone',
      'emergency_relation',
      'profile_image',
    ];

    const patch = {};
    for (const key of allowed) {
      if (body[key] !== undefined) patch[key] = body[key];
    }

    if (patch.email !== undefined) {
      const normalized = patch.email === null ? null : String(patch.email).trim().toLowerCase();
      if (!normalized || isSyntheticPhoneEmail(normalized)) {
        delete patch.email;
      } else {
        patch.email = normalized;
      }
    }

    // `location` is the name from the same country-picker selection as `country_code`
    // (see your-name.tsx) — fall back to mirroring it into `country` only if the client
    // didn't already send an explicit value for it.
    if (patch.location !== undefined && patch.country === undefined) {
      patch.country = patch.location;
    }

    if (Object.keys(patch).length === 0) {
      return res.status(400).json({ success: false, message: 'No profile fields to update' });
    }

    if (
      patch.profile_image !== undefined
      && patch.profile_image !== null
      && String(patch.profile_image).trim() !== ''
      && !/^https?:\/\//i.test(String(patch.profile_image).trim())
    ) {
      return res.status(400).json({
        success: false,
        message: 'profile_image must be an HTTPS URL. Upload via POST /api/storage/presign-upload first.',
      });
    }

    let data;
    try {
      if (patch.country_code !== undefined) {
        const existing = await getProfileById(userId);
        if (!existing || (existing.plan_status !== 'active' && existing.plan_status !== 'trial')) {
          patch.plan_currency = defaultCurrencyForCountry(patch.country_code);
        }
      }

      const profileEmail = patch.email !== undefined
        ? patch.email
        : (isSyntheticPhoneEmail(email) ? undefined : email);
      data = await saveProfile(userId, profileEmail, patch);
    } catch (error) {
      console.error('[auth/profile] upsert error:', error.message);
      if (error.code === 'ER_DUP_ENTRY' || error.errno === 1062) {
        return res.status(409).json({
          success: false,
          message: 'This email or phone number is already associated with another account.',
        });
      }
      if (error.code === 'ER_NO_REFERENCED_ROW_2' || error.errno === 1452) {
        return res.status(500).json({
          success: false,
          message:
            'Database setup incomplete: profiles must reference app_users. Ensure app_users row exists before saving profile.',
        });
      }
      return res.status(500).json({ success: false, message: 'Could not save profile' });
    }

    try {
      const guardianService = require('../services/guardian.service');
      const candidateEmails = [email, data?.email].filter(Boolean).map((e) => e.trim().toLowerCase());
      if (data?.mobile) {
        const digits = String(data.mobile).replace(/\D/g, '');
        if (digits) {
          candidateEmails.push(`${digits}@phone.tinybit.app`);
          if (digits.length === 10) candidateEmails.push(`91${digits}@phone.tinybit.app`);
          if (digits.length === 12 && digits.startsWith('91')) candidateEmails.push(`${digits.slice(2)}@phone.tinybit.app`);
        }
      }
      await guardianService.linkPendingInvitationsToElder(userId, candidateEmails);
    } catch (linkErr) {
      console.warn('[auth/profile] linkPendingInvitationsToElder error:', linkErr.message);
    }

    return res.json({ success: true, profile: data });
  } catch (err) {
    console.error('[auth/profile]', err);
    return res.status(500).json({ success: false, message: err.message || 'Could not save profile' });
  }
}

/** GET /api/auth/me */
async function getMe(req, res) {
  try {
    const userId = req.auth?.userId;
    const email = req.auth?.email;

    let profile;
    try {
      profile = await getProfileById(userId);
    } catch (error) {
      console.error('[auth/me] profile error:', error.message);
      return res.status(500).json({ success: false, message: 'Could not load profile' });
    }

    return res.json({
      success: true,
      user: {
        id: userId,
        email,
      },
      profile,
    });
  } catch (err) {
    console.error('[auth/me]', err);
    return res.status(500).json({ success: false, message: 'Could not load user' });
  }
}

/** GET /api/auth/settings */
async function getSettings(req, res) {
  try {
    const userId = req.auth.userId;
    let settings;
    try {
      settings = await loadSettings(userId);
    } catch (error) {
      console.error('[auth/settings] read error:', error.message);
      return res.status(500).json({ success: false, message: 'Could not load settings' });
    }

    return res.json({ success: true, settings });
  } catch (err) {
    console.error('[auth/settings]', err);
    return res.status(500).json({ success: false, message: 'Could not load settings' });
  }
}

/** PATCH /api/auth/settings */
async function updateSettings(req, res) {
  try {
    const userId = req.auth.userId;
    const body = req.body ?? {};
    const allowed = [
      'voice_navigation',
      'fall_detection',
      'night_mode',
      'font_scale',
      'language',
      'notify_medicine',
      'notify_wellness',
      'notify_journal',
      'notify_health_reports',
      'notify_care_calendar',
      'notify_family',
      'notify_location',
    ];

    const patch = {};
    for (const key of allowed) {
      if (body[key] !== undefined) patch[key] = body[key];
    }

    if (Object.keys(patch).length === 0) {
      return res.status(400).json({ success: false, message: 'No settings to update' });
    }

    let data;
    try {
      data = await saveSettings(userId, patch);
    } catch (error) {
      console.error('[auth/settings] upsert error:', error.message);
      return res.status(500).json({ success: false, message: 'Could not save settings' });
    }

    return res.json({ success: true, settings: data });
  } catch (err) {
    console.error('[auth/settings]', err);
    return res.status(500).json({ success: false, message: 'Could not save settings' });
  }
}

module.exports = {
  deprecatedOtpEndpoint,
  login,
  register,
  monitorLogin,
  googleAuth,
  appleAuth,
  phoneAuth,
  googleAuthStatus,
  refreshSession,
  logout,
  deleteAccount,
  getMe,
  updateProfile,
  getSettings,
  updateSettings,
};
