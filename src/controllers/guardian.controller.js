const guardianService = require('../services/guardian.service');
const medicinesService = require('../services/medicines.service');
const medicineLogsService = require('../services/medicine-logs.service');
const healthRecordsService = require('../services/health-records.service');
const healthInsightsService = require('../services/health-insights.service');
const savedDoctorsService = require('../services/saved-doctors.service');
const emergencyContactsService = require('../services/emergency-contacts.service');
const { normalizeCreatePayload, loadRecordBase64 } = require('./health-vault.controller');
const storageService = require('../services/storage.service');
const { mapStorageError } = require('./storage.controller');
const { sendExpoPush, notifyElder, notifyGuardian, createNotification, shouldSendActionNotification, isPushEnabledForType } = require('../services/notifications.service');
const { NOTIFICATION_TYPES } = require('../constants/notification-types');
const paymentsService = require('../services/payments.mysql');
const profilesService = require('../services/profiles.service');
const authUsersService = require('../services/auth-users.service');
const planEntitlementsService = require('../services/plan-entitlements.service');
const { toE164, phoneToAuthEmail } = require('../utils/phone');

const MEDICINE_CHANGE_COPY = {
  added:   { title: 'New Medicine Added', body: 'A new medicine has been added to your schedule.', type: NOTIFICATION_TYPES.MEDICINE_ADDED },
  updated: { title: 'Medicine Updated',   body: 'Your medicine schedule has been updated successfully.', type: NOTIFICATION_TYPES.MEDICINE_UPDATED },
  removed: { title: 'Medicine Removed',   body: 'The selected medicine has been removed from your schedule.', type: NOTIFICATION_TYPES.MEDICINE_REMOVED },
};

async function notifyElderOfMedicineChange(elderId, guardianId, action) {
  try {
    // Debounced (plan Section 17.3); `elder-copy` keeps this distinct from
    // medicine.controller.js's guardian-facing debounce for the same action string, though the
    // two are never triggered by the same request today (elder-self-edit vs guardian-on-behalf-
    // of-elder are different endpoints).
    if (!(await shouldSendActionNotification(elderId, `medicine_${action}`, 'elder-copy'))) return;
    const { title, body, type } = MEDICINE_CHANGE_COPY[action];
    await notifyElder(elderId, {
      senderId: guardianId,
      type,
      title,
      body,
      data: { type },
    });
  } catch (err) {
    console.error('notifyElderOfMedicineChange error:', err);
  }
}

async function requireElderConnection(req, res) {
  const guardianId = req.auth?.userId;
  const { elderId } = req.params;
  if (!guardianId) {
    res.status(401).json({ success: false, message: 'Unauthorized' });
    return null;
  }
  if (!elderId) {
    res.status(400).json({ success: false, message: 'elderId is required' });
    return null;
  }
  const connected = await guardianService.isConnectedToElder(guardianId, elderId);
  if (!connected) {
    res.status(403).json({ success: false, message: 'You are not connected to this elder.' });
    return null;
  }
  return elderId;
}

const STATIC_SAFE_ZONES = [
  { id: 'z1', name: 'Home', note: 'Primary safe zone · 300m radius', badge: { text: 'Primary', bg: '#D1FADF', fg: '#16A34A' } },
  { id: 'z2', name: 'Hospital / Clinic', note: 'Doctor visits', badge: { text: 'Medical', bg: '#E9D5FF', fg: '#7C3AED' } },
  { id: 'z3', name: 'Place of Worship', note: 'Regular morning visits', badge: { text: 'Trusted', bg: '#D1FADF', fg: '#16A34A' } },
  { id: 'z4', name: 'Local Market', note: 'Grocery shopping nearby', badge: { text: 'Allowed', bg: '#D1FADF', fg: '#16A34A' } },
];

// POST /api/guardian/invite
const inviteParent = async (req, res) => {
  const { guardian_name, parent_name, relation, elder_email, elder_phone, elder_phone_country } = req.body;
  const guardian_id = req.auth?.userId;

  if (!guardian_id) {
    return res.status(401).json({ success: false, message: 'Unauthorized' });
  }

  if (!parent_name || !relation || (!elder_email && !elder_phone)) {
    return res.status(400).json({ success: false, message: 'Missing required fields' });
  }

  try {
    await guardianService.ensureGuardianProfile(
      guardian_id,
      guardian_name,
      req.auth?.email,
    );

    const elderProfile = await guardianService.findProfileByEmail(
      elder_email,
      elder_phone,
      elder_phone_country,
    );
    const elder_id = elderProfile?.id ?? null;

    // Resolve a stable non-empty identifier for guardian_elder_links.elder_email so multiple
    // phone-only invites do not collide on ('guardian_id', '', 'pending') and still auto-link
    // when the elder verifies their phone.
    let resolvedElderEmail = String(elder_email || '').trim().toLowerCase();
    if (!resolvedElderEmail && elder_phone) {
      resolvedElderEmail = elderProfile?.email
        ? String(elderProfile.email).trim().toLowerCase()
        : phoneToAuthEmail(elder_phone, elder_phone_country || '+91');
    }

    if (await guardianService.hasPendingInvite(guardian_id, resolvedElderEmail)) {
      return res.status(409).json({ success: false, message: 'A pending invitation already exists for this contact' });
    }

    // Mid-cycle tier upgrade gate (CONTEXT.md Q5/Q10, ADR 0003): elder_count counts
    // pending + connected links, so sending this invite itself counts toward the tier —
    // block until the guardian pays the difference if it would cross into a higher tier.
    const currentElderCount = await paymentsService.getElderCountForGuardian(guardian_id);
    const prospectiveElderCount = currentElderCount + 1;
    const guardianProfile = await profilesService.getProfileById(guardian_id);
    const entitledElderCount = guardianProfile?.plan_elder_count ?? 0;

    if (prospectiveElderCount > entitledElderCount) {
      const { order, appliedImmediately } = await paymentsService.createUpgradeOrder(guardian_id, prospectiveElderCount);
      if (!appliedImmediately) {
        return res.status(402).json({
          success: false,
          message: 'Adding this elder requires a payment.',
          code: 'UPGRADE_REQUIRED',
          order,
          razorpay_key_id: process.env.RAZORPAY_KEY_ID || null,
        });
      }
      // appliedImmediately: tier bump had zero/negative delta (e.g. admin lowered prices)
      // and was applied directly to profiles — fall through and let the invite proceed.
    }

    await guardianService.createInvitation({
      guardian_id,
      elder_id,
      elder_email: resolvedElderEmail,
      parent_name,
      relation,
    });

    // Debounced (plan Section 17.3) — the hasPendingInvite check above is a check-then-act
    // race (two near-simultaneous retries could both pass it before either creates the
    // invitation); this closes the same gap at the notification layer.
    if (elder_id && await shouldSendActionNotification(elder_id, 'guardian_invite', guardian_id)) {
      await notifyElder(elder_id, {
        senderId: guardian_id,
        type: 'guardian_invite',
        title: 'Guardian Connection Request',
        body: `${guardian_name} wants to be your Guardian (as your ${relation}). Open TinyBit to accept.`,
        data: { type: 'guardian_invite', guardianId: guardian_id, relation },
      });
    }

    return res.json({
      success: true,
      message: elder_id
        ? 'Invitation sent and elder account linked.'
        : 'Invitation created. Elder will be linked when they sign up.',
      elder_found: !!elder_id,
    });
  } catch (err) {
    console.error('inviteParent error:', err);
    const status = err.statusCode ?? 500;
    const message = (err?.message && String(err.message).trim())
      ? String(err.message).trim()
      : 'Could not send invitation. Please try again.';
    return res.status(status).json({ success: false, message });
  }
};

// POST /api/guardian/elders — ADR 0004: guardian creates a real, immediately-claimable elder
// account directly (the elder isn't on the app yet) — not a pending invite. Creates
// app_users + profiles + guardian_elder_links(status='connected') atomically.
const createElderProfile = async (req, res) => {
  const guardianId = req.auth?.userId;
  if (!guardianId) {
    return res.status(401).json({ success: false, message: 'Unauthorized' });
  }

  const {
    first_name,
    last_name,
    email,
    mobile,
    mobile_country,
    relation,
    location,
    country,
    country_code,
    date_of_birth,
    blood_group,
    biological_sex,
    preferred_language,
    height,
    height_unit,
    weight,
    weight_unit,
    medical_conditions,
    medical_notes,
    other_condition,
    allergies,
    doctor_name,
    doctor_contact,
    profile_image,
  } = req.body ?? {};

  if (!first_name || !email || !mobile || !mobile_country || !relation) {
    return res.status(400).json({ success: false, message: 'Missing required fields' });
  }

  let phoneE164;
  try {
    phoneE164 = toE164(String(mobile), String(mobile_country));
  } catch {
    return res.status(400).json({ success: false, message: 'Invalid mobile number.' });
  }

  try {
    const normalizedEmail = String(email).trim().toLowerCase();

    // Fail loudly on a phone/email already used by a different account (ADR 0004) — never
    // silently attach this data to an unrelated person's profile.
    const [existingByPhone, existingByEmail] = await Promise.all([
      authUsersService.findByPhone(phoneE164),
      authUsersService.findByEmail(normalizedEmail),
    ]);

    if (existingByPhone) {
      return res.status(409).json({
        success: false,
        message: 'This phone number is already registered to an account.',
        code: 'PHONE_TAKEN',
      });
    }
    if (existingByEmail) {
      return res.status(409).json({
        success: false,
        message: 'This email is already registered to an account.',
        code: 'EMAIL_TAKEN',
      });
    }

    // Mid-cycle tier upgrade gate (CONTEXT.md Q5/Q10, ADR 0003): elder_count counts
    // pending + connected links, so creating this shadow elder counts toward the tier —
    // block until the guardian pays the difference if it would cross into a higher tier.
    const currentElderCount = await paymentsService.getElderCountForGuardian(guardianId);
    const prospectiveElderCount = currentElderCount + 1;
    const guardianProfile = await profilesService.getProfileById(guardianId);
    const entitledElderCount = guardianProfile?.plan_elder_count ?? 0;

    if (prospectiveElderCount > entitledElderCount) {
      const { order, appliedImmediately } = await paymentsService.createUpgradeOrder(guardianId, prospectiveElderCount);
      if (!appliedImmediately) {
        return res.status(402).json({
          success: false,
          message: 'Adding this elder requires a payment.',
          code: 'UPGRADE_REQUIRED',
          order,
          razorpay_key_id: process.env.RAZORPAY_KEY_ID || null,
        });
      }
      // appliedImmediately: tier bump had zero/negative delta and was applied directly to
      // profiles — fall through and let the elder profile creation proceed.
    }

    // The guardian creating this shadow profile is the elder's emergency contact — derived
    // server-side from the guardian's own profile (already fetched above), never trusted
    // from the client, so it can't be omitted or spoofed.

    // `other_condition` ("Other condition" free text) and `medical_notes` (a separate
    // "additional notes" field on create-elder-profile.tsx) both target the single
    // `profiles.other_condition` column (CLAUDE.md: no new columns) — concatenate both when
    // present so neither is silently dropped.
    const otherConditionValue = [other_condition, medical_notes]
      .filter((v) => v != null && String(v).trim() !== '')
      .map((v) => String(v).trim())
      .join(' | ') || null;

    const elder = await guardianService.createElderProfile({
      guardianId,
      firstName: String(first_name).trim(),
      lastName: last_name != null ? String(last_name).trim() : '',
      email: normalizedEmail,
      phoneE164,
      relation,
      // `location`/`country`/`country_code` all come from the same country-picker
      // selection — if the client didn't send `country` explicitly, fall back to
      // mirroring `location` (see identical rule in auth.controller.js updateProfile).
      location: location ?? null,
      country: country ?? location ?? null,
      countryCode: country_code ?? null,
      dateOfBirth: date_of_birth ?? null,
      bloodGroup: blood_group ?? null,
      biologicalSex: biological_sex ?? null,
      preferredLanguage: preferred_language ?? null,
      height: height ?? null,
      heightUnit: height_unit ?? null,
      weight: weight ?? null,
      weightUnit: weight_unit ?? null,
      medicalConditions: Array.isArray(medical_conditions) ? medical_conditions : null,
      otherCondition: otherConditionValue,
      allergies: Array.isArray(allergies) ? allergies : null,
      doctorName: doctor_name ?? null,
      doctorContact: doctor_contact ?? null,
      emergencyName: guardianProfile?.full_name ?? null,
      emergencyPhone: guardianProfile?.mobile ?? null,
      emergencyRelation: relation,
      profileImage: profile_image ?? null,
    });

    return res.json({ success: true, elder });
  } catch (err) {
    console.error('createElderProfile error:', err);
    const status = err.statusCode ?? 500;
    const message = (err?.message && String(err.message).trim())
      ? String(err.message).trim()
      : 'Could not create elder profile. Please try again.';
    return res.status(status).json({ success: false, message });
  }
};

// POST /api/guardian/respond
const respondToInvitation = async (req, res) => {
  const { link_id, action } = req.body;
  const elder_id = req.auth?.userId;

  if (!link_id || !['accept', 'decline'].includes(action)) {
    return res.status(400).json({ success: false, message: 'Invalid request' });
  }

  try {
    const { status: newStatus, guardianId } = await guardianService.respondToInvitation(link_id, action, elder_id);

    if (action === 'accept') {
      try {
        if (await shouldSendActionNotification(guardianId, 'guardian_invite_accepted', link_id)) {
          const elderProfile = await profilesService.getProfileById(elder_id);
          const elderName = elderProfile?.full_name ?? 'Your elder';
          await notifyGuardian(guardianId, {
            senderId: elder_id,
            type: 'guardian_invite_accepted',
            title: 'Invite Accepted',
            body: `${elderName} accepted your invitation.`,
            data: { type: 'guardian_invite_accepted', elderId: elder_id, link_id },
          });
        }
      } catch (notifyErr) {
        console.error('respondToInvitation notifyGuardian error:', notifyErr);
      }
    }

    return res.json({ success: true, status: newStatus });
  } catch (err) {
    console.error('respondToInvitation error:', err);
    return res.status(500).json({ success: false, message: err.message });
  }
};

// GET /api/guardian/pending-invitations
const getPendingInvitations = async (req, res) => {
  const authEmail = req.auth?.email;
  const userId = req.auth?.userId;
  if (!authEmail || !userId) return res.status(401).json({ success: false, message: 'Unauthorized' });

  try {
    // A guardian may invite an elder by email OR by phone (see resolveInviteElderEmail on
    // mobile), which resolves to a synthetic `{digits}@phone.tinybit.app` elder_email. That
    // only equals req.auth.email (app_users.email) when the elder ALSO signed up via phone
    // OTP — a Google-signed-up elder's app_users.email is their real email, so a phone-based
    // invite for them would never match on req.auth.email alone. Match against every
    // identifier this elder is known by: their login email, their profile email (can differ),
    // and the synthetic phone-email derived from their profile's real mobile number.
    const candidateEmails = new Set([authEmail.trim().toLowerCase()]);

    const profile = await profilesService.getProfileById(userId);
    if (profile?.email) candidateEmails.add(String(profile.email).trim().toLowerCase());
    if (profile?.mobile) {
      const digits = String(profile.mobile).replace(/\D/g, '');
      if (digits) {
        candidateEmails.add(`${digits}@phone.tinybit.app`);
        if (digits.length === 10) candidateEmails.add(`91${digits}@phone.tinybit.app`);
        if (digits.length === 12 && digits.startsWith('91')) candidateEmails.add(`${digits.slice(2)}@phone.tinybit.app`);
      }
    }

    const appUser = await authUsersService.findAppUserById(userId);
    if (appUser?.phone_e164) {
      const uDigits = String(appUser.phone_e164).replace(/\D/g, '');
      if (uDigits) {
        candidateEmails.add(`${uDigits}@phone.tinybit.app`);
        if (uDigits.length === 10) candidateEmails.add(`91${uDigits}@phone.tinybit.app`);
        if (uDigits.length === 12 && uDigits.startsWith('91')) candidateEmails.add(`${uDigits.slice(2)}@phone.tinybit.app`);
      }
    }

    // Auto-link any pending invitations matching these identifiers to this elder
    await guardianService.linkPendingInvitationsToElder(userId, [...candidateEmails]);

    const invitations = await guardianService.getPendingInvitations([...candidateEmails], userId);
    return res.json({ success: true, invitations });
  } catch (err) {
    console.error('getPendingInvitations error:', err);
    return res.status(500).json({ success: false, message: err.message });
  }
};

const VALID_PUSH_PLATFORMS = new Set(['ios', 'android', 'web']);

// POST /api/guardian/save-push-token — { push_token, platform, device_id? }
// Upserts one row per device; works for both elder and guardian callers (see routes file note).
const savePushToken = async (req, res) => {
  const user_id = req.auth?.userId;
  const { push_token, platform, device_id } = req.body;

  if (!user_id || !push_token || !platform) {
    return res.status(400).json({ success: false, message: 'Missing push_token or platform' });
  }
  if (!VALID_PUSH_PLATFORMS.has(platform)) {
    return res.status(400).json({ success: false, message: 'platform must be ios, android, or web' });
  }

  try {
    await guardianService.savePushToken({ userId: user_id, token: push_token, platform, deviceId: device_id ?? null });
    return res.json({ success: true });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};

// POST /api/guardian/clear-push-token — { push_token } or { device_id }
// Scoped to exactly one device's row — never clears every token for this user, so logging
// out on one device must not stop push from reaching the caller's other devices.
const clearPushToken = async (req, res) => {
  const user_id = req.auth?.userId;
  if (!user_id) {
    return res.status(401).json({ success: false, message: 'Unauthorized' });
  }
  const { push_token, device_id } = req.body;
  if (!push_token && !device_id) {
    return res.status(400).json({ success: false, message: 'Missing push_token or device_id' });
  }

  try {
    await guardianService.clearPushToken({ userId: user_id, token: push_token ?? null, deviceId: device_id ?? null });
    return res.json({ success: true });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};

// GET /api/guardian/elders
const guardianElders = async (req, res) => {
  const guardianId = req.auth?.userId;
  if (!guardianId) return res.status(401).json({ success: false, message: 'Unauthorized' });

  try {
    const data = await guardianService.getGuardianEldersDashboard(guardianId);
    return res.json({ success: true, data });
  } catch (err) {
    console.error('guardianElders error:', err);
    return res.status(500).json({ success: false, message: err.message || 'Server error' });
  }
};

// GET /api/guardian/alerts
const guardianAlerts = async (req, res) => {
  const guardianId = req.auth?.userId;
  if (!guardianId) return res.status(401).json({ success: false, message: 'Unauthorized' });

  try {
    const data = await guardianService.getGuardianAlerts(guardianId);
    return res.json({ success: true, data });
  } catch (err) {
    console.error('guardianAlerts error:', err);
    return res.status(500).json({ success: false, message: err.message || 'Server error' });
  }
};

// GET /api/guardian/location
const guardianLocation = async (req, res) => {
  const guardianId = req.auth?.userId;
  if (!guardianId) return res.status(401).json({ success: false, message: 'Unauthorized' });

  try {
    const elders = await guardianService.getGuardianLocationElders(guardianId);
    return res.json({
      success: true,
      data: {
        elders,
        safeZones: STATIC_SAFE_ZONES,
      },
    });
  } catch (err) {
    console.error('guardianLocation error:', err);
    return res.status(500).json({ success: false, message: err.message || 'Server error' });
  }
};

const VALID_REPORT_PERIODS = new Set(['weekly', 'monthly', 'yearly']);

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// GET /api/guardian/reports?period=weekly|monthly|yearly&elderId=&startDate=&endDate=
const guardianReports = async (req, res) => {
  const guardianId = req.auth?.userId;
  if (!guardianId) return res.status(401).json({ success: false, message: 'Unauthorized' });

  const periodRaw = String(req.query.period ?? 'weekly').toLowerCase();
  const period = VALID_REPORT_PERIODS.has(periodRaw) ? periodRaw : 'weekly';
  const elderId = req.query.elderId ? String(req.query.elderId) : null;

  const { startDate, endDate } = req.query;
  const dateRange = (ISO_DATE_RE.test(startDate ?? '') && ISO_DATE_RE.test(endDate ?? ''))
    ? { startDate: String(startDate), endDate: String(endDate) }
    : null;

  try {
    const data = await guardianService.getGuardianReports(guardianId, period, elderId, dateRange);
    return res.json({ success: true, data });
  } catch (err) {
    console.error('guardianReports error:', err);
    const status = err.statusCode ?? 500;
    return res.status(status).json({ success: false, message: err.message || 'Server error' });
  }
};

// GET /api/guardian/connected-guardians
const getConnectedGuardians = async (req, res) => {
  const elderId = req.auth?.userId;
  if (!elderId) return res.status(401).json({ success: false, message: 'Unauthorized' });

  try {
    const data = await guardianService.getConnectedGuardians(elderId);
    return res.json({ success: true, data });
  } catch (err) {
    console.error('getConnectedGuardians error:', err);
    return res.status(500).json({ success: false, message: err.message || 'Server error' });
  }
};

// DELETE /api/guardian/connected-guardians/:guardianId — elder removes a connected guardian
const removeConnectedGuardian = async (req, res) => {
  const elderId = req.auth?.userId;
  const { guardianId } = req.params;
  if (!elderId) return res.status(401).json({ success: false, message: 'Unauthorized' });
  if (!guardianId) return res.status(400).json({ success: false, message: 'guardianId is required' });

  try {
    const removed = await guardianService.unlinkElder(guardianId, elderId);
    if (!removed) {
      return res.status(404).json({ success: false, message: 'Connection not found.' });
    }

    try {
      const elderProfile = await profilesService.getProfileById(elderId);
      const elderName = elderProfile?.full_name ?? 'Your elder';
      await notifyGuardian(guardianId, {
        senderId: elderId,
        type: 'guardian_removed',
        title: 'Guardian Removed',
        body: `${elderName} removed your guardian access.`,
        data: { type: 'guardian_removed', elderId },
      });
    } catch (notifyErr) {
      console.error('removeConnectedGuardian notifyGuardian error:', notifyErr);
    }

    return res.json({ success: true });
  } catch (err) {
    console.error('removeConnectedGuardian error:', err);
    return res.status(500).json({ success: false, message: err.message || 'Server error' });
  }
};

// GET /api/guardian/elders/:elderId/co-guardians — other guardians also watching this elder
const getElderCoGuardians = async (req, res) => {
  const elderId = await requireElderConnection(req, res);
  if (!elderId) return;
  const guardianId = req.auth?.userId;

  try {
    const all = await guardianService.getConnectedGuardians(elderId);
    const others = all.filter((g) => g.id !== guardianId);
    return res.json({ success: true, data: others });
  } catch (err) {
    console.error('getElderCoGuardians error:', err);
    return res.status(500).json({ success: false, message: err.message || 'Server error' });
  }
};

// POST /api/guardian/elders/:elderId/notify-guardians — { message }
const notifyOtherGuardians = async (req, res) => {
  const elderId = await requireElderConnection(req, res);
  if (!elderId) return;
  const guardianId = req.auth?.userId;

  try {
    const message = String(req.body?.message ?? '').trim() || 'Please check on this alert.';

    // Debounced (plan Section 17.3) — a double-tap on "notify other guardians" shouldn't
    // re-broadcast the same message to everyone twice. Keyed by the triggering guardian +
    // elder, not a fixed message, so a different real alert (even worded identically) just
    // outside the window still sends.
    if (!(await shouldSendActionNotification(guardianId, 'guardian_alert_notify', elderId))) {
      return res.json({ success: true, notified: 0 });
    }

    const allGuardians = await guardianService.getConnectedGuardians(elderId);
    const others = allGuardians.filter((g) => g.id !== guardianId);

    await Promise.allSettled(
      others.map(async (g) => {
        await createNotification({
          userId: g.id,
          senderId: guardianId,
          type: 'guardian_alert_notify',
          title: 'Care Alert',
          body: message,
          data: { type: 'guardian_alert_notify', elderId },
        });
        if (await isPushEnabledForType(g.id, 'guardian_alert_notify')) {
          await Promise.allSettled((g.push_tokens ?? []).map((token) => sendExpoPush(token, {
            title: 'Care Alert',
            body: message,
            data: { type: 'guardian_alert_notify', elderId },
          })));
        }
      }),
    );

    return res.json({ success: true, notified: others.length });
  } catch (err) {
    console.error('notifyOtherGuardians error:', err);
    return res.status(500).json({ success: false, message: err.message || 'Server error' });
  }
};

// GET /api/guardian/elders/:elderId/emergency-contacts
const listElderEmergencyContacts = async (req, res) => {
  const elderId = await requireElderConnection(req, res);
  if (!elderId) return;

  try {
    const contacts = await emergencyContactsService.listByUserId(elderId);
    return res.json({ success: true, contacts });
  } catch (err) {
    console.error('listElderEmergencyContacts error:', err);
    return res.status(500).json({ success: false, message: err.message || 'Could not load emergency contacts.' });
  }
};

// POST /api/guardian/elders/:elderId/emergency-contacts
const createElderEmergencyContact = async (req, res) => {
  const elderId = await requireElderConnection(req, res);
  if (!elderId) return;

  try {
    const { name, role, phone, color } = req.body ?? {};
    if (!name || !phone) {
      return res.status(400).json({ success: false, message: 'name and phone are required.' });
    }
    const contact = await emergencyContactsService.create(elderId, { name, role: role ?? null, phone, color: color ?? null });
    return res.json({ success: true, contact });
  } catch (err) {
    console.error('createElderEmergencyContact error:', err);
    return res.status(500).json({ success: false, message: err.message || 'Could not save emergency contact.' });
  }
};

// POST /api/guardian/elders/:elderId/send-reminder — { message }
const sendElderReminder = async (req, res) => {
  const elderId = await requireElderConnection(req, res);
  if (!elderId) return;

  try {
    const message = String(req.body?.message ?? '').trim();
    if (!message) {
      return res.status(400).json({ success: false, message: 'message is required.' });
    }
    // Always records an inbox row via notifyElder, even if the elder has no push token
    // registered yet — the reminder is still durably delivered (visible next time they open
    // the app), rather than hard-failing the request with no record anywhere.
    const guardianId = req.auth?.userId;

    // Debounced (plan Section 17.3) — keyed on the message text itself (truncated), not just
    // guardian+elder, since a guardian could legitimately send two different real reminders in
    // quick succession; only an identical repeat within the window (a double-tap/retry) should
    // be suppressed.
    // entity_id column is VARCHAR(64) — guardianId (a UUID, 36 chars) + ':' leaves 27 for the
    // message slice, kept comfortably under that.
    if (!(await shouldSendActionNotification(elderId, 'guardian_reminder', `${guardianId}:${message.slice(0, 25)}`))) {
      return res.json({ success: true });
    }

    await notifyElder(elderId, {
      senderId: guardianId,
      type: 'guardian_reminder',
      title: 'Reminder from your family',
      body: message,
      data: { type: NOTIFICATION_TYPES.GUARDIAN_REMINDER },
    });
    return res.json({ success: true });
  } catch (err) {
    console.error('sendElderReminder error:', err);
    return res.status(500).json({ success: false, message: err.message || 'Could not send reminder.' });
  }
};

// GET /api/guardian/elders/:elderId/dashboard
const getElderDashboard = async (req, res) => {
  const guardianId = req.auth?.userId;
  const { elderId } = req.params;
  if (!guardianId) return res.status(401).json({ success: false, message: 'Unauthorized' });
  if (!elderId) return res.status(400).json({ success: false, message: 'elderId is required' });

  try {
    const data = await guardianService.getElderDashboardForGuardian(guardianId, elderId);
    return res.json({ success: true, data });
  } catch (err) {
    console.error('getElderDashboard error:', err);
    const status = err.statusCode ?? 500;
    return res.status(status).json({ success: false, message: err.message || 'Server error' });
  }
};

// GET /api/guardian/elders/:elderId/profile — full profile prefill for the guardian's "edit
// elder" screen.
const getElderProfileForGuardian = async (req, res) => {
  const elderId = await requireElderConnection(req, res);
  if (!elderId) return;

  try {
    const data = await guardianService.getElderProfileForGuardian(elderId, req.auth.userId);
    if (!data) {
      return res.status(404).json({ success: false, message: 'Elder profile not found.' });
    }
    return res.json({ success: true, data });
  } catch (err) {
    console.error('getElderProfileForGuardian error:', err);
    return res.status(500).json({ success: false, message: err.message || 'Could not load elder profile.' });
  }
};

// Mirrors PATCH /api/auth/profile's whitelist (auth.controller.js), minus `role` (doesn't
// apply when a guardian is editing). `relation` is handled separately below — it lives on
// `guardian_elder_links`, not `profiles`.
const ELDER_PROFILE_UPDATE_FIELDS = [
  'first_name',
  'last_name',
  'email',
  'mobile',
  'location',
  'country',
  'country_code',
  'date_of_birth',
  'blood_group',
  'biological_sex',
  'preferred_language',
  'height',
  'height_unit',
  'weight',
  'weight_unit',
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

// PATCH /api/guardian/elders/:elderId/profile
const updateElderProfileForGuardian = async (req, res) => {
  const guardianId = req.auth?.userId;
  const elderId = await requireElderConnection(req, res);
  if (!elderId) return;

  const body = req.body ?? {};
  const patch = {};
  for (const key of ELDER_PROFILE_UPDATE_FIELDS) {
    if (body[key] !== undefined) patch[key] = body[key];
  }
  const relation = body.relation !== undefined ? String(body.relation).trim() : undefined;

  if (Object.keys(patch).length === 0 && relation === undefined) {
    return res.status(400).json({ success: false, message: 'No profile fields to update' });
  }

  try {
    if (patch.email !== undefined) {
      const normalizedEmail = String(patch.email).trim().toLowerCase();
      const taken = await guardianService.isEmailTakenByOther(normalizedEmail, elderId);
      if (taken) {
        return res.status(409).json({
          success: false,
          message: 'This email is already registered to an account.',
          code: 'EMAIL_TAKEN',
        });
      }
      patch.email = normalizedEmail;
    }

    if (patch.mobile !== undefined) {
      const taken = await guardianService.isPhoneTakenByOther(patch.mobile, elderId);
      if (taken) {
        return res.status(409).json({
          success: false,
          message: 'This phone number is already registered to an account.',
          code: 'PHONE_TAKEN',
        });
      }
    }

    if (relation) {
      await guardianService.updateElderRelation(guardianId, elderId, relation);
    }

    const data = Object.keys(patch).length > 0
      ? await guardianService.updateElderProfile(elderId, patch, guardianId)
      : await guardianService.getElderProfileForGuardian(elderId, guardianId);
    return res.json({ success: true, data });
  } catch (err) {
    console.error('updateElderProfileForGuardian error:', err);
    const status = err.statusCode ?? 500;
    return res.status(status).json({ success: false, message: err.message || 'Could not update elder profile.' });
  }
};

// DELETE /api/guardian/elders/:elderId
const removeElder = async (req, res) => {
  const guardianId = req.auth?.userId;
  const { elderId } = req.params;
  if (!guardianId) return res.status(401).json({ success: false, message: 'Unauthorized' });
  if (!elderId) return res.status(400).json({ success: false, message: 'elderId is required' });

  try {
    const removed = await guardianService.unlinkElder(guardianId, elderId);
    if (!removed) {
      return res.status(404).json({ success: false, message: 'Connection not found.' });
    }
    return res.json({ success: true });
  } catch (err) {
    console.error('removeElder error:', err);
    return res.status(500).json({ success: false, message: err.message || 'Server error' });
  }
};

// GET /api/guardian/elders/:elderId/summary
const getElderSummary = async (req, res) => {
  const guardianId = req.auth?.userId;
  const { elderId } = req.params;
  if (!guardianId) return res.status(401).json({ success: false, message: 'Unauthorized' });
  if (!elderId) return res.status(400).json({ success: false, message: 'elderId is required' });

  try {
    const data = await guardianService.getElderSummaryForGuardian(guardianId, elderId);
    return res.json({ success: true, data });
  } catch (err) {
    console.error('getElderSummary error:', err);
    const status = err.statusCode ?? 500;
    return res.status(status).json({ success: false, message: err.message || 'Server error' });
  }
};

// GET /api/guardian/elders/:elderId/medicines
const listElderMedicines = async (req, res) => {
  const elderId = await requireElderConnection(req, res);
  if (!elderId) return;

  try {
    const activeOnly = String(req.query.active ?? 'true').toLowerCase() !== 'false';
    const medicines = await medicinesService.listByUser(elderId, { activeOnly });
    return res.json({ success: true, medicines });
  } catch (err) {
    console.error('listElderMedicines error:', err);
    return res.status(500).json({ success: false, message: err.message || 'Could not load medicines.' });
  }
};

// GET /api/guardian/elders/:elderId/medicines/:id
const getElderMedicine = async (req, res) => {
  const elderId = await requireElderConnection(req, res);
  if (!elderId) return;

  try {
    const medicine = await medicinesService.getById(elderId, req.params.id);
    if (!medicine) {
      return res.status(404).json({ success: false, message: 'Medicine not found.' });
    }
    return res.json({ success: true, medicine });
  } catch (err) {
    console.error('getElderMedicine error:', err);
    return res.status(500).json({ success: false, message: err.message || 'Could not load medicine.' });
  }
};

// POST /api/guardian/elders/:elderId/medicines
const createElderMedicine = async (req, res) => {
  const elderId = await requireElderConnection(req, res);
  if (!elderId) return;

  try {
    const body = req.body ?? {};
    const rawRows = Array.isArray(body.medicines) ? body.medicines : [body];

    if (rawRows.length === 0 || !rawRows[0]?.name?.trim()) {
      return res.status(400).json({ success: false, message: 'Medicine name is required.' });
    }

    const medicines = await medicinesService.create(elderId, rawRows);
    await notifyElderOfMedicineChange(elderId, req.auth?.userId, 'added');
    return res.json({ success: true, medicines });
  } catch (err) {
    console.error('createElderMedicine error:', err);
    return res.status(500).json({ success: false, message: err.message || 'Could not save medicine.' });
  }
};

// PATCH /api/guardian/elders/:elderId/medicines/:id
const updateElderMedicine = async (req, res) => {
  const elderId = await requireElderConnection(req, res);
  if (!elderId) return;

  try {
    const {
      user_id: _ignoredUserId,
      id: _ignoredId,
      created_at: _ignoredCreatedAt,
      updated_at: _ignoredUpdatedAt,
      ...patch
    } = req.body ?? {};

    if (Object.keys(patch).length === 0) {
      return res.status(400).json({ success: false, message: 'No fields to update.' });
    }

    const medicine = await medicinesService.update(elderId, req.params.id, patch);
    if (!medicine) {
      return res.status(404).json({ success: false, message: 'Medicine not found.' });
    }

    await notifyElderOfMedicineChange(elderId, req.auth?.userId, 'updated');
    return res.json({ success: true, medicine });
  } catch (err) {
    console.error('updateElderMedicine error:', err);
    return res.status(500).json({ success: false, message: err.message || 'Could not update medicine.' });
  }
};

// DELETE /api/guardian/elders/:elderId/medicines/:id
const deleteElderMedicine = async (req, res) => {
  const elderId = await requireElderConnection(req, res);
  if (!elderId) return;

  try {
    const deleted = await medicinesService.delete(elderId, req.params.id);
    if (!deleted) {
      return res.status(404).json({ success: false, message: 'Medicine not found.' });
    }

    await notifyElderOfMedicineChange(elderId, req.auth?.userId, 'removed');
    return res.json({ success: true, id: deleted.id });
  } catch (err) {
    console.error('deleteElderMedicine error:', err);
    return res.status(500).json({ success: false, message: err.message || 'Could not delete medicine.' });
  }
};

// GET /api/guardian/elders/:elderId/medicines/logs
const listElderMedicineLogs = async (req, res) => {
  const elderId = await requireElderConnection(req, res);
  if (!elderId) return;

  try {
    const scope = String(req.query.scope ?? '').toLowerCase();
    // Day/week bounds are always resolved server-side from the elder's own stored
    // timezone (see medicineLogsService.listForDay/listForWeek) — no client-supplied
    // date range for this route, since the requester is the guardian, not the elder.
    const logs = scope === 'week'
      ? await medicineLogsService.listForWeek(elderId)
      : await medicineLogsService.listForDay(elderId);
    return res.json({ success: true, logs });
  } catch (err) {
    console.error('listElderMedicineLogs error:', err);
    return res.status(500).json({ success: false, message: err.message || 'Could not load medicine logs.' });
  }
};

// GET /api/guardian/elders/:elderId/medicines/adherence-week
const getElderMedicineAdherenceWeek = async (req, res) => {
  const guardianId = req.auth?.userId;
  const { elderId } = req.params;
  if (!guardianId) return res.status(401).json({ success: false, message: 'Unauthorized' });
  if (!elderId) return res.status(400).json({ success: false, message: 'elderId is required' });

  try {
    const week = await guardianService.getElderMedicineAdherenceWeek(guardianId, elderId);
    return res.json({ success: true, week });
  } catch (err) {
    console.error('getElderMedicineAdherenceWeek error:', err);
    const status = err.statusCode ?? 500;
    return res.status(status).json({ success: false, message: err.message || 'Server error' });
  }
};

// GET /api/guardian/elders/:elderId/health-records
const listElderHealthRecords = async (req, res) => {
  const elderId = await requireElderConnection(req, res);
  if (!elderId) return;

  try {
    const { category, date_range: dateRange } = req.query ?? {};
    const records = await healthRecordsService.listByUser(elderId, { category, dateRange });
    return res.json({ success: true, records });
  } catch (err) {
    console.error('listElderHealthRecords error:', err);
    return res.status(500).json({ success: false, message: err.message || 'Could not load health records.' });
  }
};

// POST /api/guardian/elders/:elderId/health-records
const createElderHealthRecord = async (req, res) => {
  const elderId = await requireElderConnection(req, res);
  if (!elderId) return;

  try {
    const payload = normalizeCreatePayload(req.body ?? {});

    if (!payload.title) {
      return res.status(400).json({ success: false, message: 'Record title is required.' });
    }
    if (!payload.uri || !/^https?:\/\//i.test(payload.uri)) {
      return res.status(400).json({
        success: false,
        message: 'file_url is required. Upload the file via POST /api/storage/presign-upload first.',
      });
    }

    const record = await healthRecordsService.create(elderId, payload);
    healthInsightsService.scheduleRecordInsightsExtraction(elderId, record);

    // Record scan usage in persistent report_scan_usage table (remains even if record is deleted)
    try {
      await planEntitlementsService.recordReportScanUsage(req.auth.userId, elderId, payload.title);
    } catch (logErr) {
      console.error('[createElderHealthRecord] Failed to record report_scan_usage:', logErr.message);
    }

    return res.json({ success: true, record });
  } catch (err) {
    console.error('createElderHealthRecord error:', err);
    if (err?.code === 'ER_CHECK_CONSTRAINT_VIOLATED' || err?.errno === 3819) {
      return res.status(400).json({ success: false, message: 'Invalid health record category.' });
    }
    return res.status(500).json({ success: false, message: err.message || 'Could not save health record.' });
  }
};

// POST /api/guardian/elders/:elderId/storage/presign-upload
const presignElderUpload = async (req, res) => {
  const elderId = await requireElderConnection(req, res);
  if (!elderId) return;

  try {
    const body = req.body ?? {};
    const filename = body.filename ?? body.file_name ?? body.fileName;
    const contentType = body.content_type ?? body.contentType ?? body.mime_type ?? body.mimeType;
    const rawPurpose = String(body.purpose || 'health-vault').trim();
    const purpose = rawPurpose === 'health-record' ? 'health-vault' : rawPurpose;

    if (!filename || !String(filename).trim()) {
      return res.status(400).json({ success: false, message: 'filename is required.' });
    }

    // Check monthly scan limit when uploading health records for an elder
    if (purpose === 'health-vault') {
      const guardianProfile = await profilesService.getProfileById(req.auth.userId);
      const canUpload = await planEntitlementsService.canUploadReportScan(req.auth.userId, guardianProfile);
      if (!canUpload.allowed) {
        return res.status(403).json({
          success: false,
          code: canUpload.code,
          message: canUpload.message,
          used: canUpload.used,
          limit: canUpload.limit,
          resets_at: canUpload.resets_at,
        });
      }
    }

    const result = await storageService.createPresignedUpload({
      purpose,
      userId: elderId,
      filename: String(filename).trim(),
      contentType,
    });

    return res.json({ success: true, ...result });
  } catch (err) {
    console.error('presignElderUpload error:', err);
    const mapped = mapStorageError(err, res);
    if (mapped) return mapped;
    return res.status(500).json({ success: false, message: err.message || 'Could not create upload URL.' });
  }
};

// POST /api/guardian/elders/:elderId/storage/presign-download
const presignElderDownload = async (req, res) => {
  const elderId = await requireElderConnection(req, res);
  if (!elderId) return;

  try {
    const key = req.body?.key ?? req.query?.key;
    if (!key || !String(key).trim()) {
      return res.status(400).json({ success: false, message: 'key is required.' });
    }

    const result = await storageService.createPresignedDownload({
      key: String(key).trim(),
      userId: elderId,
    });

    return res.json({ success: true, ...result });
  } catch (err) {
    console.error('presignElderDownload error:', err);
    const mapped = mapStorageError(err, res);
    if (mapped) return mapped;
    return res.status(500).json({ success: false, message: err.message || 'Could not create download URL.' });
  }
};

// DELETE /api/guardian/elders/:elderId/health-records/:id
const deleteElderHealthRecord = async (req, res) => {
  const elderId = await requireElderConnection(req, res);
  if (!elderId) return;

  try {
    const deleted = await healthRecordsService.deleteById(elderId, req.params.id);
    if (!deleted) {
      return res.status(404).json({ success: false, message: 'Health record not found.' });
    }
    return res.json({ success: true, id: deleted.id });
  } catch (err) {
    console.error('deleteElderHealthRecord error:', err);
    return res.status(500).json({ success: false, message: err.message || 'Could not delete health record.' });
  }
};

// POST /api/guardian/elders/:elderId/health-records/:id/insights?refresh=true
const getElderHealthRecordInsights = async (req, res) => {
  const elderId = await requireElderConnection(req, res);
  if (!elderId) return;

  try {
    const record = await healthRecordsService.getById(elderId, req.params.id);
    if (!record) {
      return res.status(404).json({ success: false, message: 'Health record not found.' });
    }

    const forceRefresh = String(req.query?.refresh || '').toLowerCase() === 'true';
    const { insights, cached, computed_at } = await healthInsightsService.extractAndSaveRecordInsights(
      elderId,
      record,
      { forceRefresh },
    );

    return res.json({
      success: true,
      data: insights,
      cached,
      computed_at,
    });
  } catch (err) {
    console.error('getElderHealthRecordInsights error:', err);
    return res.status(err.statusCode || 500).json({ success: false, message: err.message || 'Could not analyze this record.' });
  }
};

// POST /api/guardian/elders/:elderId/health-records/compare — body: { recordIds: string[] } (2+)
const compareElderHealthRecords = async (req, res) => {
  const elderId = await requireElderConnection(req, res);
  if (!elderId) return;

  try {
    const { recordIds } = req.body ?? {};
    if (!Array.isArray(recordIds) || recordIds.length < 2) {
      return res.status(400).json({ success: false, message: 'Select at least 2 records to compare.' });
    }

    const records = [];
    for (const id of recordIds) {
      const record = await healthRecordsService.getById(elderId, id);
      if (!record) {
        return res.status(404).json({ success: false, message: `Health record ${id} not found.` });
      }
      records.push(record);
    }

    const documents = [];
    for (const record of records) {
      let base64 = null;
      try {
        base64 = await loadRecordBase64(record);
      } catch (err) {
        console.warn(`compareElderHealthRecords: failed to load record ${record.id}`, err.message);
      }
      if (!base64) continue;
      documents.push({
        base64,
        mimeType: record.mime_type || 'image/jpeg',
        category:  record.category,
        title:     record.title,
        date:      record.date,
      });
    }

    const insights = await healthInsightsService.runMultiHealthForecast(documents);
    return res.json({ success: true, data: insights });
  } catch (err) {
    console.error('compareElderHealthRecords error:', err);
    return res.status(err.statusCode || 500).json({ success: false, message: err.message || 'Could not compare these records.' });
  }
};

// GET /api/guardian/elders/:elderId/doctors
const listElderDoctors = async (req, res) => {
  const elderId = await requireElderConnection(req, res);
  if (!elderId) return;

  try {
    const doctors = await savedDoctorsService.listByUser(elderId);
    return res.json({ success: true, doctors });
  } catch (err) {
    console.error('listElderDoctors error:', err);
    return res.status(500).json({ success: false, message: err.message || 'Could not load doctors.' });
  }
};

// POST /api/guardian/elders/:elderId/doctors
const createElderDoctor = async (req, res) => {
  const elderId = await requireElderConnection(req, res);
  if (!elderId) return;

  try {
    const { name, phone } = req.body ?? {};
    const doctor = await savedDoctorsService.create(elderId, { name, phone });
    return res.json({ success: true, doctor });
  } catch (err) {
    console.error('createElderDoctor error:', err);
    return res.status(err.statusCode || 500).json({ success: false, message: err.message || 'Could not add doctor.' });
  }
};

// DELETE /api/guardian/elders/:elderId/doctors/:id
const deleteElderDoctor = async (req, res) => {
  const elderId = await requireElderConnection(req, res);
  if (!elderId) return;

  try {
    const deleted = await savedDoctorsService.deleteById(elderId, req.params.id);
    if (!deleted) {
      return res.status(404).json({ success: false, message: 'Doctor not found.' });
    }
    return res.json({ success: true });
  } catch (err) {
    console.error('deleteElderDoctor error:', err);
    return res.status(500).json({ success: false, message: err.message || 'Could not delete doctor.' });
  }
};

const getSentInvitations = async (req, res) => {
  const guardianId = req.auth?.userId;
  if (!guardianId) return res.status(401).json({ success: false, message: 'Unauthorized' });

  try {
    const invitations = await guardianService.listSentInvitations(guardianId);
    return res.json({ success: true, invitations });
  } catch (err) {
    console.error('getSentInvitations error:', err);
    return res.status(500).json({ success: false, message: err.message || 'Server error' });
  }
};

module.exports = {
  inviteParent,
  createElderProfile,
  respondToInvitation,
  getPendingInvitations,
  getSentInvitations,
  savePushToken,
  clearPushToken,
  guardianElders,
  guardianAlerts,
  guardianLocation,
  guardianReports,
  getConnectedGuardians,
  removeConnectedGuardian,
  removeElder,
  getElderSummary,
  getElderDashboard,
  getElderProfileForGuardian,
  updateElderProfileForGuardian,
  getElderCoGuardians,
  notifyOtherGuardians,
  listElderEmergencyContacts,
  createElderEmergencyContact,
  sendElderReminder,
  listElderMedicines,
  getElderMedicine,
  createElderMedicine,
  updateElderMedicine,
  deleteElderMedicine,
  listElderMedicineLogs,
  getElderMedicineAdherenceWeek,
  listElderHealthRecords,
  createElderHealthRecord,
  deleteElderHealthRecord,
  getElderHealthRecordInsights,
  compareElderHealthRecords,
  listElderDoctors,
  createElderDoctor,
  deleteElderDoctor,
  presignElderUpload,
  presignElderDownload,
};
