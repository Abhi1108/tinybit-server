const { randomUUID } = require('crypto');
const { query, execute, withTransaction } = require('../config/mysql');
const journalService = require('./journal.service');
const mindGamesService = require('./mind-games.service');
const { addDays, weekDatesFor, todayForTimezone, dateOnlyForTimezone, localDayBoundsForTimezone, DEFAULT_TIMEZONE } = require('../utils/date');
const { resolveTodayForUser, getUserTimezone } = require('./timezone.service');

/** Normalizes a MySQL DATE/DATETIME value (Date object or string) to 'YYYY-MM-DD'. */
function columnDateOnly(value) {
  if (value == null) return null;
  return value instanceof Date ? value.toISOString().slice(0, 10) : String(value).slice(0, 10);
}

/** mysql2 returns JSON columns as raw strings — parse, tolerating already-parsed values. */
function parseJsonColumn(value) {
  if (value == null) return null;
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function inClause(ids) {
  if (!ids.length) return { sql: 'NULL', params: [] };
  return { sql: ids.map(() => '?').join(', '), params: ids };
}

function isDuplicateKeyError(err) {
  return err?.code === 'ER_DUP_ENTRY' || err?.errno === 1062;
}

function isForeignKeyError(err) {
  return err?.code === 'ER_NO_REFERENCED_ROW_2' || err?.errno === 1452;
}

async function ensureGuardianProfile(guardianId, guardianName, email) {
  const existing = await query('SELECT id FROM profiles WHERE id = ? LIMIT 1', [guardianId]);
  if (existing[0]?.id) return;

  try {
    // plan_status starts 'inactive' — guardians must complete a payment before use
    // (CONTEXT.md Q6, no free trial); requireActivePlan middleware enforces this.
    await execute(
      `INSERT INTO profiles (
         id, email, full_name, role, plan_type, plan_status, plan_currency, streak
       ) VALUES (?, ?, ?, 'guardian', 'free', 'inactive', 'INR', 0)`,
      [guardianId, email ?? null, guardianName || email || 'Family member'],
    );
  } catch (err) {
    const message = isForeignKeyError(err)
      ? 'Complete your profile before inviting an elder.'
      : (err.message || 'Complete your profile before inviting an elder.');
    const error = new Error(message);
    error.statusCode = 400;
    throw error;
  }
}

async function findProfileByEmail(elderEmail, elderPhone = null, elderPhoneCountry = null) {
  const candidates = [];
  if (elderEmail && typeof elderEmail === 'string' && elderEmail.trim()) {
    candidates.push(elderEmail.trim().toLowerCase());
  }

  // 1. Direct email lookup against profiles and app_users
  if (candidates.length > 0) {
    const byProfileEmail = await query(
      'SELECT id FROM profiles WHERE LOWER(email) = ? LIMIT 1',
      [candidates[0]],
    );
    if (byProfileEmail[0]?.id) return byProfileEmail[0];

    const byAppUserEmail = await query(
      'SELECT id FROM app_users WHERE LOWER(email) = ? LIMIT 1',
      [candidates[0]],
    );
    if (byAppUserEmail[0]?.id) return byAppUserEmail[0];
  }

  // 2. Extract potential phone number variants
  const phoneCandidates = new Set();

  const phoneMatch = /^(\d+)@phone\.tinybit\.app$/i.exec(elderEmail?.trim() ?? '');
  if (phoneMatch) {
    const rawDigits = phoneMatch[1];
    phoneCandidates.add(`+${rawDigits}`);
    phoneCandidates.add(rawDigits);
    if (rawDigits.length === 12 && rawDigits.startsWith('91')) {
      phoneCandidates.add(rawDigits.slice(2)); // local 10 digits
      phoneCandidates.add(`+91${rawDigits.slice(2)}`);
    } else if (rawDigits.length === 10) {
      phoneCandidates.add(`+91${rawDigits}`);
      phoneCandidates.add(`91${rawDigits}`);
    }
  }

  if (elderPhone) {
    const digits = String(elderPhone).replace(/\D/g, '');
    const dial = String(elderPhoneCountry ?? '+91').replace(/\D/g, '');
    if (digits) {
      phoneCandidates.add(digits);
      phoneCandidates.add(`+${digits}`);
      if (dial) {
        phoneCandidates.add(`+${dial}${digits}`);
        phoneCandidates.add(`${dial}${digits}`);
      }
    }
  }

  if (phoneCandidates.size > 0) {
    const phoneList = [...phoneCandidates];
    const { sql: inSql, params: inParams } = inClause(phoneList);

    // Check app_users by phone_e164
    const byAppUserPhone = await query(
      `SELECT id FROM app_users WHERE phone_e164 IN (${inSql}) LIMIT 1`,
      inParams,
    );
    if (byAppUserPhone[0]?.id) return byAppUserPhone[0];

    // Check profiles by mobile
    const byProfileMobile = await query(
      `SELECT id FROM profiles WHERE mobile IN (${inSql}) LIMIT 1`,
      inParams,
    );
    if (byProfileMobile[0]?.id) return byProfileMobile[0];

    // Check stripped mobile in profiles
    for (const p of phoneList) {
      const cleanDigits = p.replace(/\D/g, '');
      if (cleanDigits.length >= 10) {
        const byLike = await query(
          `SELECT id FROM profiles
           WHERE REPLACE(REPLACE(REPLACE(REPLACE(mobile, ' ', ''), '-', ''), '(', ''), ')', '') LIKE ?
           LIMIT 1`,
          [`%${cleanDigits.slice(-10)}`],
        );
        if (byLike[0]?.id) return byLike[0];
      }
    }
  }

  return null;
}

async function hasPendingInvite(guardianId, elderEmail) {
  const rows = await query(
    `SELECT id FROM guardian_elder_links
     WHERE guardian_id = ? AND elder_email = ? AND status = 'pending'
     LIMIT 1`,
    [guardianId, elderEmail],
  );
  return rows.length > 0;
}

async function createInvitation({ guardian_id, elder_id, elder_email, parent_name, relation }) {
  try {
    await execute(
      `INSERT INTO guardian_elder_links (
         guardian_id, elder_id, elder_email, parent_name, relation, status
       ) VALUES (?, ?, ?, ?, ?, 'pending')`,
      [guardian_id, elder_id, elder_email, parent_name, relation],
    );
  } catch (err) {
    if (isDuplicateKeyError(err)) {
      throw new Error('A pending invitation already exists for this email');
    }
    throw new Error(err.message || 'Failed to create invitation');
  }
}

/**
 * Guardian-created "shadow" elder profile (ADR 0004): creates a REAL, immediately-usable
 * app_users + profiles + guardian_elder_links(status='connected') row in one transaction —
 * not a pending invite. Caller (controller) is responsible for the phone/email uniqueness
 * pre-check and the mid-cycle tier-upgrade gate before calling this.
 *
 * No new auth-matching logic is needed elsewhere: findOrCreateByPhone/findOrCreateByGoogle
 * already check app_users.phone_e164/email first, so when the real elder later signs in with
 * the same phone (OTP) or email (Google), they land on exactly this profile.
 */
async function createElderProfile({
  guardianId,
  firstName,
  lastName,
  email,
  phoneE164,
  relation,
  location,
  country,
  countryCode,
  dateOfBirth,
  bloodGroup,
  biologicalSex,
  preferredLanguage,
  height,
  heightUnit,
  weight,
  weightUnit,
  medicalConditions,
  otherCondition,
  allergies,
  doctorName,
  doctorContact,
  emergencyName,
  emergencyPhone,
  emergencyRelation,
  profileImage,
}) {
  const elderId = randomUUID();
  const fullName = `${firstName} ${lastName || ''}`.trim();

  await withTransaction(async (conn) => {
    await conn.execute(
      `INSERT INTO app_users (id, phone_e164, email, password_hash) VALUES (?, ?, ?, NULL)`,
      [elderId, phoneE164, email],
    );

    await conn.execute(
      `INSERT INTO profiles (
         id, first_name, last_name, full_name, email, mobile, role,
         location, country, country_code, date_of_birth, blood_group, biological_sex, preferred_language,
         height, height_unit, weight, weight_unit,
         medical_conditions, other_condition, allergies, doctor_name, doctor_contact,
         emergency_name, emergency_phone, emergency_relation, profile_image,
         plan_type, plan_status, plan_currency, streak
       ) VALUES (?, ?, ?, ?, ?, ?, 'elder', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'free', 'active', 'INR', 0)`,
      [
        elderId,
        firstName,
        lastName || null,
        fullName,
        email,
        phoneE164,
        location ?? null,
        country ?? null,
        countryCode ?? null,
        dateOfBirth ?? null,
        bloodGroup ?? null,
        biologicalSex ?? null,
        preferredLanguage ?? null,
        height ?? null,
        heightUnit ?? null,
        weight ?? null,
        weightUnit ?? null,
        medicalConditions ? JSON.stringify(medicalConditions) : null,
        otherCondition ?? null,
        allergies ? JSON.stringify(allergies) : null,
        doctorName ?? null,
        doctorContact ?? null,
        emergencyName ?? null,
        emergencyPhone ?? null,
        emergencyRelation ?? null,
        profileImage ?? null,
      ],
    );

    await conn.execute(
      `INSERT INTO guardian_elder_links (
         guardian_id, elder_id, elder_email, parent_name, relation, status
       ) VALUES (?, ?, ?, ?, ?, 'connected')`,
      [guardianId, elderId, email, fullName, relation],
    );
  });

  return {
    id: elderId,
    first_name: firstName,
    last_name: lastName || '',
    email,
    mobile: phoneE164,
    relation,
    location: location ?? null,
    country: country ?? null,
    country_code: countryCode ?? null,
    date_of_birth: dateOfBirth ?? null,
    blood_group: bloodGroup ?? null,
    biological_sex: biologicalSex ?? null,
    preferred_language: preferredLanguage ?? null,
    height: height ?? null,
    height_unit: heightUnit ?? null,
    weight: weight ?? null,
    weight_unit: weightUnit ?? null,
    medical_conditions: medicalConditions ?? null,
    other_condition: otherCondition ?? null,
    allergies: allergies ?? null,
    doctor_name: doctorName ?? null,
    doctor_contact: doctorContact ?? null,
    emergency_name: emergencyName ?? null,
    emergency_phone: emergencyPhone ?? null,
    emergency_relation: emergencyRelation ?? null,
    profile_image: profileImage ?? null,
  };
}

async function respondToInvitation(linkId, action, elderId) {
  const newStatus = action === 'accept' ? 'connected' : 'declined';

  const rows = await query(
    'SELECT guardian_id, parent_name, relation FROM guardian_elder_links WHERE id = ?',
    [linkId],
  );
  const link = rows[0];
  if (!link) {
    throw new Error('Invitation not found');
  }

  const result = await execute(
    `UPDATE guardian_elder_links
     SET status = ?, elder_id = ?, updated_at = CURRENT_TIMESTAMP(3)
     WHERE id = ?`,
    [newStatus, elderId, linkId],
  );

  if (result.affectedRows === 0) {
    throw new Error('Failed to update invitation');
  }

  return { status: newStatus, guardianId: link.guardian_id, parentName: link.parent_name, relation: link.relation };
}

/** `elderEmails` — every identifier this elder is known by (login email, profile email,
 *  phone-derived synthetic email) — see getPendingInvitations in guardian.controller.js. */
async function getPendingInvitations(elderEmails, elderId = null) {
  const emails = Array.isArray(elderEmails) ? elderEmails.filter(Boolean) : [elderEmails].filter(Boolean);
  const whereClauses = [];
  const params = [];

  if (emails.length > 0) {
    const { sql: inSql, params: inParams } = inClause(emails);
    whereClauses.push(`l.elder_email IN (${inSql})`);
    params.push(...inParams);
  }

  if (elderId) {
    whereClauses.push('l.elder_id = ?');
    params.push(elderId);
  }

  if (whereClauses.length === 0) return [];

  return query(
    `SELECT
       l.id,
       l.guardian_id,
       l.parent_name,
       l.relation,
       l.created_at,
       COALESCE(p.full_name, 'Unknown') AS guardian_name
     FROM guardian_elder_links l
     LEFT JOIN profiles p ON p.id = l.guardian_id
     WHERE (${whereClauses.join(' OR ')}) AND l.status = 'pending'
     ORDER BY l.created_at DESC`,
    params,
  );
}

/** Links any pending invitations matching the elder's identifiers to their elder_id,
 * and ensures an in-app notification exists so they see it in their inbox. */
async function linkPendingInvitationsToElder(elderId, elderEmails) {
  const emails = Array.isArray(elderEmails) ? elderEmails.filter(Boolean) : [elderEmails].filter(Boolean);
  if (emails.length === 0 || !elderId) return 0;

  const { sql: inSql, params: inParams } = inClause(emails);
  const unlinked = await query(
    `SELECT id, guardian_id, parent_name, relation
     FROM guardian_elder_links
     WHERE elder_email IN (${inSql}) AND status = 'pending' AND elder_id IS NULL`,
    inParams,
  );

  if (unlinked.length === 0) return 0;

  await execute(
    `UPDATE guardian_elder_links
     SET elder_id = ?, updated_at = CURRENT_TIMESTAMP(3)
     WHERE elder_email IN (${inSql}) AND status = 'pending' AND elder_id IS NULL`,
    [elderId, ...inParams],
  );

  for (const inv of unlinked) {
    try {
      const guardianProfile = await query('SELECT full_name FROM profiles WHERE id = ? LIMIT 1', [inv.guardian_id]);
      const guardianName = guardianProfile[0]?.full_name || 'A family member';
      const existingNotif = await query(
        `SELECT id FROM notifications
         WHERE user_id = ? AND sender_id = ? AND type = 'guardian_invite' LIMIT 1`,
        [elderId, inv.guardian_id],
      );
      if (existingNotif.length === 0) {
        const notifService = require('./notifications.service');
        await notifService.createNotification({
          userId: elderId,
          senderId: inv.guardian_id,
          type: 'guardian_invite',
          title: 'Guardian Connection Request',
          body: `${guardianName} wants to be your Guardian (as your ${inv.relation}). Open TinyBit to accept.`,
          data: { type: 'guardian_invite', guardianId: inv.guardian_id, relation: inv.relation },
        });
      }
    } catch (e) {
      console.warn('[guardian] failed to create notification for unlinked invite:', e.message);
    }
  }

  return unlinked.length;
}

/**
 * Upserts a device's push token. `token` is globally unique (not per-user) — an Expo push
 * token is scoped to the physical device + app install, not to whichever account is
 * currently logged in, so re-saving an existing token just reassigns it to the new owner
 * and refreshes last_seen_at, rather than erroring or creating a duplicate row.
 */
async function savePushToken({ userId, token, platform, deviceId = null }) {
  await execute(
    `INSERT INTO push_tokens (id, user_id, token, platform, device_id)
     VALUES (?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE user_id = VALUES(user_id), platform = VALUES(platform),
       device_id = VALUES(device_id), last_seen_at = CURRENT_TIMESTAMP(3)`,
    [randomUUID(), userId, token, platform, deviceId],
  );
}

/**
 * Removes only the token row matching this device — never every token for the user, so
 * logging out on one device must not stop push from reaching the user's other devices.
 * Requires at least one of token/deviceId to scope the delete.
 */
async function clearPushToken({ userId, token = null, deviceId = null }) {
  if (!token && !deviceId) return;

  const conditions = ['user_id = ?'];
  const params = [userId];
  if (token) {
    conditions.push('token = ?');
    params.push(token);
  } else {
    conditions.push('device_id = ?');
    params.push(deviceId);
  }

  await execute(`DELETE FROM push_tokens WHERE ${conditions.join(' AND ')}`, params);
}

/** All push tokens currently registered for a user, across every device. */
async function getPushTokensForUser(userId) {
  const rows = await query('SELECT token FROM push_tokens WHERE user_id = ?', [userId]);
  return rows.map((r) => r.token);
}

async function getConnectedLinksForGuardian(guardianId) {
  return query(
    `SELECT elder_id, parent_name, relation, elder_email
     FROM guardian_elder_links
     WHERE guardian_id = ? AND status = 'connected'
       AND elder_id NOT IN (SELECT id FROM profiles WHERE deleted_at IS NOT NULL)`,
    [guardianId],
  );
}

async function getGuardianEldersDashboard(guardianId) {
  const links = await getConnectedLinksForGuardian(guardianId);
  if (links.length === 0) return [];

  const elderIds = links.map((l) => l.elder_id).filter(Boolean);
  if (elderIds.length === 0) {
    return links.map((link) => ({
      elderId: link.elder_id,
      parentName: link.parent_name,
      relation: link.relation,
      elderEmail: link.elder_email,
      profile: null,
      checkedInToday: false,
      medicineCount: 0,
      medicinesDone: 0,
      doctorCount: 0,
      mood: null,
      healthScore: null,
      lastActiveAt: null,
    }));
  }

  const { sql: inSql, params: inParams } = inClause(elderIds);

  const [profiles, meds, doctorCounts] = await Promise.all([
    query(
      `SELECT id, full_name, age, location, country, country_code, mobile, last_active, biological_sex,
              date_of_birth, blood_group, preferred_language, height, height_unit,
              weight, weight_unit, medical_conditions, other_condition, allergies,
              doctor_name, doctor_contact, emergency_name, emergency_phone, emergency_relation, timezone
       FROM profiles
       WHERE id IN (${inSql})`,
      inParams,
    ),
    query(
      `SELECT id, user_id
       FROM medicines
       WHERE is_active = 1 AND user_id IN (${inSql})`,
      inParams,
    ),
    query(
      `SELECT user_id, COUNT(*) AS doctor_count
       FROM saved_doctors
       WHERE user_id IN (${inSql})
       GROUP BY user_id`,
      inParams,
    ),
  ]);

  const pMap = {};
  profiles.forEach((p) => { pMap[p.id] = p; });

  // Each elder's own "today" — a guardian's elders can be in different timezones, so this
  // cannot be resolved once for the whole batch. Query candidate rows across every distinct
  // date in play (usually 1, occasionally 2 across a UTC boundary), then match each row back
  // to its own user's specific "today" in JS below — one batched query, not N+1.
  const todayByElder = {};
  const dayBoundsByElder = {};
  elderIds.forEach((id) => {
    const tz = pMap[id]?.timezone || DEFAULT_TIMEZONE;
    todayByElder[id] = todayForTimezone(tz);
    dayBoundsByElder[id] = localDayBoundsForTimezone(todayByElder[id], tz);
  });
  const distinctTodays = [...new Set(Object.values(todayByElder))];
  const { sql: dateInSql, params: dateInParams } = inClause(distinctTodays);
  const boundsList = Object.values(dayBoundsByElder);
  const minStart = new Date(Math.min(...boundsList.map((b) => b.start.getTime())));
  const maxEnd = new Date(Math.max(...boundsList.map((b) => b.end.getTime())));

  const [checkinRows, logRows] = await Promise.all([
    query(
      `SELECT user_id, mood, notes, check_in_date
       FROM daily_checkins
       WHERE user_id IN (${inSql}) AND check_in_date IN (${dateInSql})`,
      [...inParams, ...dateInParams],
    ),
    // `taken_date` (MySQL-generated `DATE(taken_at)`) is a literal UTC-truncated date, not
    // the elder's local calendar date — filtering on it directly drops doses taken near an
    // elder's local midnight. Pull the raw `taken_at` instant across the widest window any
    // elder in this batch needs, then match each row to its own elder's real local-day
    // bounds in JS below (still one batched query, not N+1).
    query(
      `SELECT medicine_id, user_id, taken_at
       FROM medicine_logs
       WHERE user_id IN (${inSql}) AND taken_at >= ? AND taken_at <= ?`,
      [...inParams, minStart, maxEnd],
    ),
  ]);

  const checkins = checkinRows.filter((c) => columnDateOnly(c.check_in_date) === todayByElder[c.user_id]);
  const logs = logRows.filter((l) => {
    const bounds = dayBoundsByElder[l.user_id];
    if (!bounds) return false;
    const t = new Date(l.taken_at).getTime();
    return t >= bounds.start.getTime() && t <= bounds.end.getTime();
  });

  const checkinIds = new Set(checkins.map((c) => c.user_id));
  const moodByUser = {};
  const healthScoreByUser = {};
  checkins.forEach((c) => {
    moodByUser[c.user_id] = c.mood ?? null;
    // `notes` is plain free text for the simple check-in flow, but the "Daily Wellness" form
    // (the elder's Daily Health Check-In screen) stores a JSON-encoded payload there instead —
    // this is the single source of truth for the 0-100 health score shown to the elder, so the
    // guardian's summary must read it back rather than deriving its own proxy score.
    const parsedNotes = parseJsonColumn(c.notes);
    if (parsedNotes && typeof parsedNotes.healthScore === 'number') {
      healthScoreByUser[c.user_id] = parsedNotes.healthScore;
    }
  });
  const medsByUser = {};
  meds.forEach((m) => {
    if (!medsByUser[m.user_id]) medsByUser[m.user_id] = [];
    medsByUser[m.user_id].push(m.id);
  });
  const loggedMeds = new Set(logs.map((l) => l.medicine_id));
  const doctorCountByUser = {};
  doctorCounts.forEach((d) => { doctorCountByUser[d.user_id] = Number(d.doctor_count) || 0; });

  return links.map((link) => {
    const profile = pMap[link.elder_id] || null;
    const userMeds = medsByUser[link.elder_id] || [];
    return {
      elderId: link.elder_id,
      parentName: link.parent_name,
      relation: link.relation,
      elderEmail: link.elder_email,
      profile: profile
        ? {
          fullName:          profile.full_name,
          age:               profile.age,
          location:          profile.location,
          country:           profile.country,
          countryCode:       profile.country_code,
          mobile:            profile.mobile,
          biologicalSex:     profile.biological_sex,
          dateOfBirth:       profile.date_of_birth,
          bloodGroup:        profile.blood_group,
          preferredLanguage: profile.preferred_language,
          height:            profile.height,
          heightUnit:        profile.height_unit,
          weight:            profile.weight,
          weightUnit:        profile.weight_unit,
          medicalConditions: parseJsonColumn(profile.medical_conditions),
          otherCondition:    profile.other_condition,
          allergies:         parseJsonColumn(profile.allergies),
          doctorName:        profile.doctor_name,
          doctorContact:     profile.doctor_contact,
          emergencyName:     profile.emergency_name,
          emergencyPhone:    profile.emergency_phone,
          emergencyRelation: profile.emergency_relation,
        }
        : null,
      checkedInToday: checkinIds.has(link.elder_id),
      medicineCount: userMeds.length,
      medicinesDone: userMeds.filter((id) => loggedMeds.has(id)).length,
      mood: moodByUser[link.elder_id] ?? null,
      healthScore: healthScoreByUser[link.elder_id] ?? null,
      lastActiveAt: profile?.last_active
        ? (profile.last_active instanceof Date ? profile.last_active.toISOString() : profile.last_active)
        : null,
      doctorCount: doctorCountByUser[link.elder_id] ?? 0,
    };
  });
}

async function getGuardianAlerts(guardianId) {
  const links = await query(
    `SELECT l.elder_id, l.parent_name, p.mobile AS elder_mobile, p.timezone AS elder_timezone
     FROM guardian_elder_links l
     LEFT JOIN profiles p ON p.id = l.elder_id
     WHERE l.guardian_id = ? AND l.status = 'connected'
       AND l.elder_id NOT IN (SELECT id FROM profiles WHERE deleted_at IS NOT NULL)`,
    [guardianId],
  );

  if (links.length === 0) return [];

  const generated = [];
  // Fallback time label for the all-clear card below — set on every iteration, so it survives
  // the loop scope (the per-elder `t` is block-scoped to `for...of` and isn't usable after it).
  let lastTimeLabel = new Intl.DateTimeFormat('en-US', {
    timeZone: DEFAULT_TIMEZONE, hour: 'numeric', minute: '2-digit', hour12: true,
  }).format(new Date());

  for (const link of links) {
    const name = link.parent_name.toUpperCase();
    const eid = link.elder_id;
    // A guardian's elders can be in different timezones — "today" and "is it past 9am yet"
    // must be resolved per elder, never once for the whole batch.
    const elderTimezone = link.elder_timezone || DEFAULT_TIMEZONE;
    const today = todayForTimezone(elderTimezone);
    const hour = Number(
      new Intl.DateTimeFormat('en-US', { timeZone: elderTimezone, hour: 'numeric', hourCycle: 'h23' }).format(new Date()),
    );
    const t = new Intl.DateTimeFormat('en-US', {
      timeZone: elderTimezone, hour: 'numeric', minute: '2-digit', hour12: true,
    }).format(new Date());
    lastTimeLabel = t;

    const [checkinRows, medRows] = await Promise.all([
      query(
        `SELECT id FROM daily_checkins
         WHERE user_id = ? AND check_in_date = ?
         LIMIT 1`,
        [eid, today],
      ),
      query(
        `SELECT id, name FROM medicines
         WHERE user_id = ? AND is_active = 1`,
        [eid],
      ),
    ]);

    if (!checkinRows[0] && hour >= 9) {
      generated.push({
        id: `checkin_${eid}`,
        elderId: eid,
        elderPhone: link.elder_mobile ?? null,
        tag: { text: 'Check-in', bg: '#FEF3C7', fg: '#B45309' },
        who: name,
        title: 'No Morning Check-in',
        body: `${link.parent_name} has not completed today's health check-in. Tap to remind.`,
        time: t,
      });
    }

    if (medRows.length > 0) {
      // Same fix as `getElderDashboardForGuardian`: `taken_date` is a UTC-truncated
      // generated column, not the elder's local day — filter on the real `taken_at`
      // instant range instead.
      const { start: medStart, end: medEnd } = localDayBoundsForTimezone(today, elderTimezone);
      const logRows = await query(
        `SELECT medicine_id FROM medicine_logs
         WHERE user_id = ? AND taken_at >= ? AND taken_at <= ?`,
        [eid, medStart, medEnd],
      );

      const loggedIds = new Set(logRows.map((l) => l.medicine_id));
      const missed = medRows.filter((m) => !loggedIds.has(m.id));

      if (missed.length > 0) {
        const names = missed.slice(0, 2).map((m) => m.name).join(', ');
        generated.push({
          id: `med_${eid}`,
          elderId: eid,
          elderPhone: link.elder_mobile ?? null,
          tag: { text: 'Medicine', bg: '#FEE2E2', fg: '#DC2626' },
          who: name,
          title: `${missed.length} Medicine${missed.length > 1 ? 's' : ''} Missed`,
          body: `${link.parent_name} has not taken: ${names}${missed.length > 2 ? ` and ${missed.length - 2} more` : ''}`,
          time: t,
        });
      } else {
        generated.push({
          id: `med_ok_${eid}`,
          elderId: eid,
          elderPhone: link.elder_mobile ?? null,
          tag: { text: 'Good Going', bg: '#D1FADF', fg: '#16A34A' },
          who: name,
          title: 'All Medicines Taken Today',
          body: `${link.parent_name} has confirmed all ${medRows.length} medicine${medRows.length > 1 ? 's' : ''} today.`,
          time: t,
        });
      }
    }
  }

  if (generated.length === 0) {
    generated.push({
      id: 'all_ok',
      tag: { text: 'Good Going', bg: '#D1FADF', fg: '#16A34A' },
      who: 'ALL',
      title: 'Everything looks good!',
      body: 'No urgent alerts right now. All family members are on track.',
      time: lastTimeLabel,
    });
  }

  return generated;
}

async function getGuardianLocationElders(guardianId) {
  const links = await query(
    `SELECT elder_id, parent_name, relation
     FROM guardian_elder_links
     WHERE guardian_id = ? AND status = 'connected'
       AND elder_id NOT IN (SELECT id FROM profiles WHERE deleted_at IS NOT NULL)`,
    [guardianId],
  );

  const ids = links.map((l) => l.elder_id).filter(Boolean);
  const pMap = {};
  const locMap = {};

  if (ids.length > 0) {
    const { sql: inSql, params: inParams } = inClause(ids);
    const [profiles, locations] = await Promise.all([
      query(`SELECT id, full_name FROM profiles WHERE id IN (${inSql})`, inParams),
      query(
        `SELECT elder_id, latitude, longitude, accuracy, address, is_sharing, updated_at
         FROM elder_locations
         WHERE elder_id IN (${inSql})`,
        inParams,
      ),
    ]);
    profiles.forEach((p) => { pMap[p.id] = p; });
    locations.forEach((l) => { locMap[l.elder_id] = l; });
  }

  return links.map((link) => {
    const loc = locMap[link.elder_id];
    const isSharing = !!loc?.is_sharing;
    return {
      elderId:    link.elder_id,
      name:       pMap[link.elder_id]?.full_name || link.parent_name,
      relation:   link.relation,
      isSharing,
      latitude:   isSharing ? loc.latitude : null,
      longitude:  isSharing ? loc.longitude : null,
      accuracy:   isSharing ? loc.accuracy : null,
      address:    isSharing ? loc.address : null,
      updatedAt:  isSharing && loc.updated_at
        ? (loc.updated_at instanceof Date ? loc.updated_at.toISOString() : loc.updated_at)
        : null,
    };
  });
}

const PERIOD_DAYS = { weekly: 7, monthly: 30, yearly: 365 };

/** Groups `windowDays` days ending on `endDateStr` into `bucketCount` roughly-equal
 *  buckets, returning [{ startIso, endIso }] oldest-first — used to build the bar chart
 *  at weekly (7 daily bars), monthly (~4 weekly bars), yearly (12 monthly bars), or a
 *  custom date-range granularity from the same underlying per-day data. */
function buildBuckets(windowDays, bucketCount, endDateStr) {
  const buckets = [];
  const daysPerBucket = windowDays / bucketCount;
  for (let i = 0; i < bucketCount; i++) {
    const endOffset = Math.round(windowDays - i * daysPerBucket) - 1;
    const startOffset = Math.round(windowDays - (i + 1) * daysPerBucket);
    const startIso = addDays(endDateStr, -Math.max(startOffset, 0));
    const endIso = addDays(endDateStr, -endOffset);
    buckets.push({ startIso, endIso });
  }
  return buckets;
}

/**
 * @param {string} guardianId
 * @param {'weekly'|'monthly'|'yearly'} [period]
 * @param {string|null} [elderId] - when omitted, falls back to the guardian's first
 *   connected elder (original behavior). When provided, must belong to this guardian.
 * @param {{ startDate: string, endDate: string } | null} [dateRange] - explicit
 *   YYYY-MM-DD bounds for a "Custom" period, overriding `period`'s bucket lookup.
 */
async function getGuardianReports(guardianId, period = 'weekly', elderId = null, dateRange = null) {
  const emptyMetrics = {
    medAdherence: '--',
    medTrend: '--',
    avgMood: '--',
    moodTrend: '--',
    checkinStreak: '--',
    avgSleep: '--',
    totalCheckins: 0,
    medAdherenceToday: '0/0',
    wellness: { avgSleep: '--', avgEnergyLevel: null, painReportedCount: 0 },
  };

  // If an elderId is given it must belong to this guardian — same ownership-check
  // convention as getElderSummaryForGuardian/getElderDashboardForGuardian.
  if (elderId) {
    const connected = await isConnectedToElder(guardianId, elderId);
    if (!connected) {
      const error = new Error('You are not connected to this elder.');
      error.statusCode = 403;
      throw error;
    }
  }

  const links = await query(
    `SELECT elder_id, parent_name
     FROM guardian_elder_links
     WHERE guardian_id = ? AND status = 'connected'
       ${elderId ? 'AND elder_id = ?' : ''}
       AND elder_id NOT IN (SELECT id FROM profiles WHERE deleted_at IS NOT NULL)
     LIMIT 1`,
    elderId ? [guardianId, elderId] : [guardianId],
  );

  const hasCustomRange = !!(dateRange && dateRange.startDate && dateRange.endDate);
  const emptyBucketCount = hasCustomRange
    ? Math.max(1, Math.min(12, Math.round(
      (Date.parse(`${dateRange.endDate}T00:00:00.000Z`) - Date.parse(`${dateRange.startDate}T00:00:00.000Z`)) / 86400000,
    ) + 1))
    : (period === 'weekly' ? 7 : period === 'monthly' ? 4 : 12);

  if (!links[0]) {
    const emptyBars = Array.from({ length: emptyBucketCount }, () => 0);
    return {
      elderName: 'Elder',
      bars: emptyBars,
      todayIso: todayForTimezone(DEFAULT_TIMEZONE),
      windowStartIso: null,
      windowEndIso: null,
      metrics: emptyMetrics,
    };
  }

  const resolvedElderId = links[0].elder_id;
  const elderName = links[0].parent_name.split(' ')[0].toUpperCase();

  // "Today" is always the elder's own — never the guardian's — regardless of which
  // guardian is asking or where their device currently is.
  const elderTimezone = await getUserTimezone(resolvedElderId);
  const today = await resolveTodayForUser(resolvedElderId);

  let windowDays;
  let windowStartIso;
  let windowEndIso;
  let bucketCount;

  if (hasCustomRange) {
    windowStartIso = dateRange.startDate;
    windowEndIso = dateRange.endDate;
    const startD = new Date(`${windowStartIso}T00:00:00.000Z`);
    const endD = new Date(`${windowEndIso}T00:00:00.000Z`);
    windowDays = Math.max(1, Math.round((endD.getTime() - startD.getTime()) / 86400000) + 1);
    bucketCount = Math.max(1, Math.min(12, windowDays));
  } else {
    windowDays = PERIOD_DAYS[period] ?? PERIOD_DAYS.weekly;
    windowStartIso = addDays(today, -(windowDays - 1));
    windowEndIso = today;
    bucketCount = period === 'weekly' ? 7 : period === 'monthly' ? 4 : 12;
  }

  const windowStartTs = `${windowStartIso} 00:00:00.000`;
  const windowEndTs = `${windowEndIso} 23:59:59.999`;

  // Streak is always "consecutive days ending today", independent of the selected period.
  const streakWindowStartIso = addDays(today, -29);
  const { start: todayStart, end: todayEnd } = localDayBoundsForTimezone(today, elderTimezone);

  const [
    moodRows, activeMedRows, logRows, sleepRows, streakCheckinRows,
    totalCheckinRows, medLogsTodayRows, wellnessRows,
  ] = await Promise.all([
    query(
      `SELECT check_in_date, mood_score
       FROM daily_checkins
       WHERE user_id = ? AND check_in_date >= ? AND check_in_date <= ? AND mood_score IS NOT NULL`,
      [resolvedElderId, windowStartIso, windowEndIso],
    ),
    query(
      `SELECT id FROM medicines
       WHERE user_id = ? AND is_active = 1`,
      [resolvedElderId],
    ),
    query(
      `SELECT medicine_id FROM medicine_logs
       WHERE user_id = ? AND taken_at >= ? AND taken_at <= ?`,
      [resolvedElderId, windowStartTs, windowEndTs],
    ),
    query(
      `SELECT sleep_hours
       FROM daily_checkins
       WHERE user_id = ? AND check_in_date >= ? AND check_in_date <= ? AND sleep_hours IS NOT NULL`,
      [resolvedElderId, windowStartIso, windowEndIso],
    ),
    query(
      `SELECT check_in_date FROM daily_checkins
       WHERE user_id = ? AND check_in_date >= ?`,
      [resolvedElderId, streakWindowStartIso],
    ),
    query(
      `SELECT COUNT(*) as cnt FROM daily_checkins
       WHERE user_id = ? AND check_in_date >= ? AND check_in_date <= ?`,
      [resolvedElderId, windowStartIso, windowEndIso],
    ),
    query(
      // `taken_date` is a UTC-truncated generated column, not the elder's local day —
      // filter on the real `taken_at` instant range instead (same fix as elsewhere).
      `SELECT COUNT(*) as cnt FROM medicine_logs
       WHERE user_id = ? AND taken_at >= ? AND taken_at <= ?`,
      [resolvedElderId, todayStart, todayEnd],
    ),
    query(
      `SELECT energy_level, pain_reported
       FROM daily_checkins
       WHERE user_id = ? AND check_in_date >= ? AND check_in_date <= ?`,
      [resolvedElderId, windowStartIso, windowEndIso],
    ),
  ]);

  const moodByDate = {};
  moodRows.forEach((m) => {
    const dateKey = m.check_in_date instanceof Date
      ? m.check_in_date.toISOString().slice(0, 10)
      : String(m.check_in_date).slice(0, 10);
    if (!moodByDate[dateKey]) moodByDate[dateKey] = [];
    moodByDate[dateKey].push(m.mood_score);
  });

  const buckets = buildBuckets(windowDays, bucketCount, windowEndIso);
  const bars = buckets.map(({ startIso, endIso }) => {
    const scores = [];
    Object.keys(moodByDate).forEach((dateKey) => {
      if (dateKey >= startIso && dateKey <= endIso) scores.push(...moodByDate[dateKey]);
    });
    if (scores.length === 0) return 0;
    const avg = scores.reduce((s, v) => s + v, 0) / scores.length;
    return Math.round(avg * 20);
  });

  const activeMeds = activeMedRows.length;
  const logCount = logRows.length;
  const maxPossible = activeMeds * windowDays;
  const adherence = maxPossible > 0 ? Math.round((logCount / maxPossible) * 100) : null;

  const avgMoodRaw = moodRows.length > 0
    ? moodRows.reduce((s, m) => s + m.mood_score, 0) / moodRows.length
    : null;
  // Whole numbers show as "5", fractional as "4.5" — no trailing ".0" and no "/5" suffix.
  // Round to 1 decimal *before* checking integer-ness, so e.g. 4.96 -> "5" not "5.0".
  const avgMoodRounded = avgMoodRaw != null ? Math.round(avgMoodRaw * 10) / 10 : null;
  const avgMoodScore = avgMoodRounded != null
    ? (Number.isInteger(avgMoodRounded) ? String(avgMoodRounded) : avgMoodRounded.toFixed(1))
    : null;

  const streakCheckinDates = new Set(
    streakCheckinRows.map((c) => (
      c.check_in_date instanceof Date
        ? c.check_in_date.toISOString().slice(0, 10)
        : String(c.check_in_date).slice(0, 10)
    )),
  );
  let streak = 0;
  for (let i = 0; i < 30; i++) {
    if (streakCheckinDates.has(addDays(today, -i))) streak++;
    else break;
  }

  const avgSleep = sleepRows.length > 0
    ? (sleepRows.reduce((s, r) => s + Number(r.sleep_hours), 0) / sleepRows.length).toFixed(1)
    : null;

  const totalCheckins = Number(totalCheckinRows[0]?.cnt ?? 0);
  const medDoneToday = Number(medLogsTodayRows[0]?.cnt ?? 0);
  const medAdherenceToday = `${medDoneToday}/${activeMeds}`;

  const energyLevels = wellnessRows.map((r) => r.energy_level).filter(Boolean);
  let avgEnergyLevel = null;
  if (energyLevels.length > 0) {
    const counts = {};
    energyLevels.forEach((e) => { counts[e] = (counts[e] || 0) + 1; });
    avgEnergyLevel = Object.keys(counts).sort((a, b) => counts[b] - counts[a])[0];
  }
  const painReportedCount = wellnessRows.filter((r) => Number(r.pain_reported) === 1).length;

  return {
    elderName,
    bars,
    // Elder's own resolved "today" and window bounds — the frontend uses these instead of
    // the guardian's device clock, so date labels/display match what the data actually covers.
    todayIso: today,
    windowStartIso,
    windowEndIso,
    metrics: {
      medAdherence: adherence != null ? `${adherence}%` : '--',
      medTrend: adherence != null ? (adherence >= 80 ? '+Good' : 'Low') : '--',
      avgMood: avgMoodScore ?? '--',
      moodTrend: avgMoodRounded != null ? (avgMoodRounded >= 3.5 ? 'Good' : 'Low') : '--',
      checkinStreak: `${streak}d`,
      avgSleep: avgSleep ? `${avgSleep}h` : '--',
      totalCheckins,
      medAdherenceToday,
      wellness: {
        avgSleep: avgSleep ? `${avgSleep}h` : '--',
        avgEnergyLevel,
        painReportedCount,
      },
    },
  };
}

async function getConnectedGuardians(elderId) {
  const links = await query(
    `SELECT guardian_id, relation, created_at, updated_at
     FROM guardian_elder_links
     WHERE elder_id = ? AND status = 'connected'
       AND guardian_id NOT IN (SELECT id FROM profiles WHERE deleted_at IS NOT NULL)`,
    [elderId],
  );

  if (links.length === 0) return [];

  const guardianIds = links.map((l) => l.guardian_id).filter(Boolean);
  const { sql: inSql, params: inParams } = inClause(guardianIds);

  const profiles = guardianIds.length > 0
    ? await query(
      `SELECT id, full_name, location, mobile, email, profile_image
       FROM profiles
       WHERE id IN (${inSql})`,
      inParams,
    )
    : [];
  const tokenRows = guardianIds.length > 0
    ? await query(
      `SELECT user_id, token FROM push_tokens WHERE user_id IN (${inSql})`,
      inParams,
    )
    : [];

  const profileMap = {};
  profiles.forEach((p) => { profileMap[p.id] = p; });
  const tokensByGuardian = {};
  tokenRows.forEach((r) => {
    (tokensByGuardian[r.user_id] ??= []).push(r.token);
  });

  return links.map((link) => ({
    id: link.guardian_id,
    name: profileMap[link.guardian_id]?.full_name ?? 'Guardian',
    relation: link.relation,
    location: profileMap[link.guardian_id]?.location ?? null,
    phone: profileMap[link.guardian_id]?.mobile ?? null,
    email: profileMap[link.guardian_id]?.email ?? null,
    profile_image: profileMap[link.guardian_id]?.profile_image ?? null,
    connected_at: isoDate(link.updated_at ?? link.created_at),
    push_tokens: tokensByGuardian[link.guardian_id] ?? [],
  }));
}

async function isConnectedToElder(guardianId, elderId) {
  const rows = await query(
    `SELECT id FROM guardian_elder_links
     WHERE guardian_id = ? AND elder_id = ? AND status = 'connected'
     LIMIT 1`,
    [guardianId, elderId],
  );
  return rows.length > 0;
}

async function unlinkElder(guardianId, elderId) {
  const result = await execute(
    `DELETE FROM guardian_elder_links
     WHERE guardian_id = ? AND elder_id = ? AND status = 'connected'`,
    [guardianId, elderId],
  );
  return result.affectedRows > 0;
}

async function getElderPushTokens(elderId) {
  return getPushTokensForUser(elderId);
}

function isoDate(value) {
  if (!value) return null;
  return value instanceof Date ? value.toISOString() : String(value);
}

async function getElderSummaryForGuardian(guardianId, elderId) {
  const connected = await isConnectedToElder(guardianId, elderId);
  if (!connected) {
    const error = new Error('You are not connected to this elder.');
    error.statusCode = 403;
    throw error;
  }

  const [profileRows, checkins, moods] = await Promise.all([
    query('SELECT id, full_name, age, location FROM profiles WHERE id = ? LIMIT 1', [elderId]),
    query(
      `SELECT check_in_date, mood, mood_score, sleep_hours, sleep_quality, energy_level,
              pain_level, physical_activity, breakfast_done, hydration_done, notes
       FROM daily_checkins
       WHERE user_id = ?
       ORDER BY check_in_date DESC
       LIMIT 14`,
      [elderId],
    ),
    query(
      `SELECT mood, mood_score, note, created_at
       FROM mood_entries
       WHERE user_id = ?
       ORDER BY created_at DESC
       LIMIT 14`,
      [elderId],
    ),
  ]);

  const profile = profileRows[0] ?? null;

  return {
    elderId,
    profile: profile
      ? { fullName: profile.full_name, age: profile.age, location: profile.location }
      : null,
    checkins: checkins.map((c) => ({
      date:             isoDate(c.check_in_date),
      mood:             c.mood,
      moodScore:        c.mood_score,
      sleepHours:       c.sleep_hours != null ? Number(c.sleep_hours) : null,
      sleepQuality:     c.sleep_quality,
      energyLevel:      c.energy_level,
      painLevel:        c.pain_level,
      physicalActivity: c.physical_activity,
      breakfastDone:    c.breakfast_done != null ? Boolean(c.breakfast_done) : null,
      hydrationDone:    c.hydration_done != null ? Boolean(c.hydration_done) : null,
      notes:            c.notes,
    })),
    moods: moods.map((m) => ({
      mood:      m.mood,
      moodScore: m.mood_score,
      note:      m.note,
      createdAt: isoDate(m.created_at),
    })),
  };
}

const GAME_TYPE_LABELS = {
  number_memory: 'Number Memory',
  word_match: 'Word Match',
  color_recall: 'Colour Recall',
  quiz: 'Story Quiz',
  reaction: 'Reaction Time',
  memory_tiles: 'Memory Tiles',
  typing_speed: 'Typing Speed',
  daily_quiz: 'Daily Quiz',
};

/** Builds the merged, real-data "Today's Activity" feed for the guardian home dashboard —
 *  no fabricated entries; anything with no rows today just contributes nothing. */
function buildActivityFeed({ journalEntries, moods, checkin, medLogs, medNameById, mindGameLogs = [], today }) {
  const items = [];

  journalEntries
    .filter((j) => (isoDate(j.created_at) ?? '').slice(0, 10) === today)
    .forEach((j) => {
      items.push({
        type:      'journal',
        title:     j.type === 'Voice' ? 'Recorded a memory in journal' : 'Wrote a journal entry',
        subtitle:  j.content ? String(j.content).slice(0, 120) : (j.prompt ?? ''),
        timestamp: j.created_at,
      });
    });

  moods
    .filter((m) => (isoDate(m.created_at) ?? '').slice(0, 10) === today)
    .forEach((m) => {
      items.push({
        type:      'mood',
        title:     `Logged mood: ${m.mood ?? '—'}`,
        subtitle:  m.note ?? '',
        timestamp: m.created_at,
      });
    });

  if (checkin) {
    items.push({
      type:      'checkin',
      title:     'Completed daily check-in',
      subtitle:  [checkin.mood, checkin.sleep_hours != null ? `${checkin.sleep_hours}h sleep` : null]
        .filter(Boolean).join(' · '),
      timestamp: checkin.created_at,
    });
  }

  medLogs.forEach((log) => {
    items.push({
      type:      'medicine',
      title:     'Confirmed medicine taken',
      subtitle:  medNameById[log.medicine_id] ?? '',
      timestamp: log.taken_at,
    });
  });

  mindGameLogs.forEach((g) => {
    const label = GAME_TYPE_LABELS[g.gameType] ?? 'Brain Game';
    items.push({
      type:      'mind_game',
      title:     `Played ${label}`,
      subtitle:  `Score: ${g.score ?? 0} pts`,
      timestamp: g.createdAt,
    });
  });

  return items
    .sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime())
    .slice(0, 8);
}

async function getElderDashboardForGuardian(guardianId, elderId) {
  const connected = await isConnectedToElder(guardianId, elderId);
  if (!connected) {
    const error = new Error('You are not connected to this elder.');
    error.statusCode = 403;
    throw error;
  }

  // Always the elder's own "today" — never the guardian's.
  const elderTimezone = await getUserTimezone(elderId);
  const today = await resolveTodayForUser(elderId);
  const weekDates = weekDatesFor(today);
  // `medicine_logs.taken_date` is a MySQL-generated `DATE(taken_at)` column — a literal
  // UTC-truncated date, not the elder's local calendar date. Comparing it directly to
  // `today` (the elder's real local day) silently drops doses taken near local midnight
  // for any elder whose timezone offset isn't 0. Query the real `taken_at` instant range
  // instead, computed from the elder's stored timezone (same fix as `listForDay`/
  // `getElderMedicineAdherenceWeek`).
  const { start: todayStart, end: todayEnd } = localDayBoundsForTimezone(today, elderTimezone);

  const [
    profileRows, medicines, medLogsToday, checkinToday, moods, journalEntries,
    memoriesCount, mindStats, weekCheckins, locationRows,
  ] = await Promise.all([
    query('SELECT id, full_name, age, location, profile_image, mobile, streak, last_active FROM profiles WHERE id = ? LIMIT 1', [elderId]),
    query('SELECT id, name, dosage, time, schedule_time, instruction, priority FROM medicines WHERE user_id = ? AND is_active = 1', [elderId]),
    query('SELECT medicine_id, taken_at FROM medicine_logs WHERE user_id = ? AND taken_at >= ? AND taken_at <= ?', [elderId, todayStart, todayEnd]),
    query(
      `SELECT mood, sleep_hours, created_at FROM daily_checkins WHERE user_id = ? AND check_in_date = ? LIMIT 1`,
      [elderId, today],
    ),
    query('SELECT mood, note, created_at FROM mood_entries WHERE user_id = ? AND created_at >= ? ORDER BY created_at DESC LIMIT 10', [elderId, `${today} 00:00:00.000`]),
    journalService.listByUser(elderId),
    journalService.countByUser(elderId),
    mindGamesService.getUserStats(elderId),
    query(
      `SELECT check_in_date FROM daily_checkins WHERE user_id = ? AND check_in_date BETWEEN ? AND ?`,
      [elderId, weekDates[0], weekDates[6]],
    ),
    query(
      `SELECT latitude, longitude, accuracy, address, is_sharing, updated_at
       FROM elder_locations WHERE elder_id = ? LIMIT 1`,
      [elderId],
    ),
  ]);

  const profile = profileRows[0] ?? null;
  const loggedMedIds = new Set(medLogsToday.map((l) => l.medicine_id));
  const medNameById = {};
  medicines.forEach((m) => { medNameById[m.id] = m.name; });

  const checkedInDates = new Set(
    weekCheckins.map((c) => (c.check_in_date instanceof Date
      ? c.check_in_date.toISOString().split('T')[0]
      : String(c.check_in_date))),
  );
  const checkinWeek = weekDates.map((date) => {
    let status;
    if (date > today) status = 'future';
    else if (date === today) status = checkedInDates.has(date) ? 'done' : 'pending';
    else status = checkedInDates.has(date) ? 'done' : 'missed';
    return { date, status };
  });

  const loc = locationRows[0] ?? null;
  const isSharing = !!loc?.is_sharing;
  const location = loc ? {
    isSharing,
    latitude:  isSharing ? loc.latitude : null,
    longitude: isSharing ? loc.longitude : null,
    accuracy:  isSharing ? loc.accuracy : null,
    address:   isSharing ? loc.address : null,
    updatedAt: isSharing && loc.updated_at
      ? (loc.updated_at instanceof Date ? loc.updated_at.toISOString() : loc.updated_at)
      : null,
  } : null;

  const mindGameLogsToday = (mindStats.recentGames ?? []).filter(
    (g) => g.createdAt && dateOnlyForTimezone(new Date(g.createdAt), elderTimezone) === today,
  );

  const activity = buildActivityFeed({
    journalEntries: journalEntries.slice(0, 10),
    moods,
    checkin: checkinToday[0] ?? null,
    medLogs: medLogsToday,
    medNameById,
    mindGameLogs: mindGameLogsToday,
    today,
  });

  const activeMedCount = medicines.length;
  const takenMedCount = medicines.filter((m) => loggedMedIds.has(m.id)).length;
  const adherencePercent = activeMedCount > 0 ? Math.round((takenMedCount / activeMedCount) * 100) : null;

  return {
    elderId,
    profile: profile ? {
      fullName:     profile.full_name,
      age:          profile.age,
      location:     profile.location,
      profileImage: profile.profile_image,
      mobile:       profile.mobile,
      streak:       profile.streak ?? 0,
    } : null,
    medicines: medicines.map((m) => ({
      id:           m.id,
      name:         m.name,
      dosage:       m.dosage,
      time:         m.time,
      scheduleTime: m.schedule_time,
      instruction:  m.instruction,
      priority:     m.priority,
      takenToday:   loggedMedIds.has(m.id),
    })),
    adherencePercent,
    memoriesCount,
    mindGamesScore: mindStats.totalScore ?? 0,
    mindGamesTodayScore: mindStats.todayScore ?? 0,
    mindGamesPlayedToday: mindStats.todayGames ?? 0,
    checkedInToday: !!checkinToday[0],
    mood: checkinToday[0]?.mood ?? null,
    lastActiveAt: profile?.last_active
      ? (profile.last_active instanceof Date ? profile.last_active.toISOString() : profile.last_active)
      : null,
    checkinWeek,
    location,
    activity,
  };
}

/** Normalizes a MySQL DATE/DATETIME value (Date object or string) to 'YYYY-MM-DD'. */
function toDateOnlyString(value) {
  if (value == null) return null;
  return value instanceof Date ? value.toISOString().split('T')[0] : String(value).slice(0, 10);
}

/**
 * Per-day medicine-adherence bucket for the "7-Day Adherence" strip on the guardian
 * elder-medicines screen — Monday..Sunday of the current calendar week (UTC), mirroring
 * `checkinWeek`'s date-range convention above. For each day, "expected" doses are the
 * elder's active medicines whose `days_of_week` includes that weekday and whose
 * start/end date window covers the day; "taken" is how many of those were logged.
 * `status` buckets the taken/expected ratio into good (>=80%) / ok (50-79%) / poor (<50%),
 * plus `none` (nothing scheduled that day) and `future` (day hasn't happened yet).
 */
async function getElderMedicineAdherenceWeek(guardianId, elderId) {
  const connected = await isConnectedToElder(guardianId, elderId);
  if (!connected) {
    const error = new Error('You are not connected to this elder.');
    error.statusCode = 403;
    throw error;
  }

  const elderTimezone = await getUserTimezone(elderId);
  const today = todayForTimezone(elderTimezone);
  const weekDates = weekDatesFor(today);

  const [medicineRows, logRows] = await Promise.all([
    query(
      `SELECT id, days_of_week, start_date, end_date
       FROM medicines WHERE user_id = ? AND is_active = 1`,
      [elderId],
    ),
    // Raw `taken_at` (not MySQL's `DATE(taken_at)`, which truncates using the DB
    // connection's session timezone) — the calendar day is derived in JS via
    // `dateOnlyForTimezone` instead, using the elder's own stored timezone. The query
    // window is widened by a day on each side of the UTC-anchored week bounds so a
    // timezone offset from UTC can't clip off a log that actually falls in-week locally.
    query(
      `SELECT medicine_id, taken_at
       FROM medicine_logs
       WHERE user_id = ? AND taken_at >= ? AND taken_at <= ?`,
      [elderId, `${addDays(weekDates[0], -1)} 00:00:00.000`, `${addDays(weekDates[6], 1)} 23:59:59.999`],
    ),
  ]);

  const medicines = medicineRows.map((m) => {
    let days = m.days_of_week;
    if (typeof days === 'string') {
      try { days = JSON.parse(days); } catch { days = []; }
    }
    return {
      id:    m.id,
      days:  Array.isArray(days) ? days : [],
      start: toDateOnlyString(m.start_date),
      end:   toDateOnlyString(m.end_date),
    };
  });

  const takenByDate = new Map();
  for (const row of logRows) {
    const date = dateOnlyForTimezone(new Date(row.taken_at), elderTimezone);
    if (!takenByDate.has(date)) takenByDate.set(date, new Set());
    takenByDate.get(date).add(row.medicine_id);
  }

  return weekDates.map((date) => {
    if (date > today) {
      return { date, status: 'future', percent: null };
    }

    const dow = new Date(`${date}T00:00:00.000Z`).getUTCDay();
    const expected = medicines.filter((m) => {
      if (!m.days.includes(dow)) return false;
      if (m.start && date < m.start) return false;
      if (m.end && date > m.end) return false;
      return true;
    });

    if (expected.length === 0) {
      return { date, status: 'none', percent: null };
    }

    const takenIds = takenByDate.get(date) ?? new Set();
    const takenCount = expected.filter((m) => takenIds.has(m.id)).length;
    const percent = Math.round((takenCount / expected.length) * 100);
    const status = percent >= 80 ? 'good' : percent >= 50 ? 'ok' : 'poor';
    return { date, status, percent };
  });
}

/** Columns returned by GET /api/guardian/elders/:elderId/profile — no SELECT *. */
const ELDER_PROFILE_COLUMNS = [
  'id', 'first_name', 'last_name', 'full_name', 'email', 'mobile', 'location',
  'country', 'country_code',
  'date_of_birth', 'age', 'blood_group', 'biological_sex', 'preferred_language',
  'height', 'height_unit', 'weight', 'weight_unit', 'medical_conditions', 'other_condition',
  'allergies', 'doctor_name', 'doctor_contact', 'emergency_name', 'emergency_phone',
  'emergency_relation', 'profile_image',
];

/** Same JSON columns as PROFILE_JSON_COLUMNS in profiles.mysql.js — mirrored here since
 *  that set isn't exported. */
const ELDER_PROFILE_JSON_COLUMNS = new Set(['medical_conditions', 'allergies']);

function parseElderProfileJsonField(value) {
  if (value == null) return null;
  if (typeof value === 'string') {
    try {
      return JSON.parse(value);
    } catch {
      return null;
    }
  }
  return value;
}

function mapElderProfileRow(row, relation) {
  if (!row) return null;
  return {
    id: row.id,
    firstName: row.first_name,
    lastName: row.last_name,
    fullName: row.full_name,
    email: row.email,
    mobile: row.mobile,
    relation: relation ?? null,
    location: row.location,
    country: row.country,
    countryCode: row.country_code,
    dateOfBirth: isoDate(row.date_of_birth),
    age: row.age,
    bloodGroup: row.blood_group,
    biologicalSex: row.biological_sex,
    preferredLanguage: row.preferred_language,
    height: row.height != null ? Number(row.height) : null,
    heightUnit: row.height_unit,
    weight: row.weight != null ? Number(row.weight) : null,
    weightUnit: row.weight_unit,
    medicalConditions: parseElderProfileJsonField(row.medical_conditions),
    otherCondition: row.other_condition,
    allergies: parseElderProfileJsonField(row.allergies),
    doctorName: row.doctor_name,
    doctorContact: row.doctor_contact,
    emergencyName: row.emergency_name,
    emergencyPhone: row.emergency_phone,
    emergencyRelation: row.emergency_relation,
    profileImage: row.profile_image,
  };
}

/** GET /api/guardian/elders/:elderId/profile — caller must have already verified the
 *  guardian-elder connection (see requireElderConnection in guardian.controller.js).
 *  `relation` (the guardian's relation to this elder) lives on `guardian_elder_links`,
 *  not `profiles`, so it's fetched separately and merged in. */
async function getElderProfileForGuardian(elderId, guardianId) {
  const [rows, linkRows] = await Promise.all([
    query(
      `SELECT ${ELDER_PROFILE_COLUMNS.join(', ')} FROM profiles WHERE id = ? LIMIT 1`,
      [elderId],
    ),
    query(
      `SELECT relation FROM guardian_elder_links
       WHERE guardian_id = ? AND elder_id = ? AND status = 'connected' LIMIT 1`,
      [guardianId, elderId],
    ),
  ]);
  return mapElderProfileRow(rows[0] ?? null, linkRows[0]?.relation ?? null);
}

/** Updates the guardian's relation label for a connected elder (e.g. "Son", "Daughter") —
 *  lives on `guardian_elder_links`, not `profiles`, so it's a separate write from
 *  updateElderProfile. */
async function updateElderRelation(guardianId, elderId, relation) {
  await execute(
    `UPDATE guardian_elder_links SET relation = ?
     WHERE guardian_id = ? AND elder_id = ? AND status = 'connected'`,
    [relation, guardianId, elderId],
  );
}

/** True if some OTHER account (app_users.id != excludeId) already owns this email. */
async function isEmailTakenByOther(email, excludeId) {
  const rows = await query(
    'SELECT id FROM app_users WHERE email = ? AND id != ? LIMIT 1',
    [email, excludeId],
  );
  return rows.length > 0;
}

/** True if some OTHER account (app_users.id != excludeId) already owns this phone. */
async function isPhoneTakenByOther(phoneE164, excludeId) {
  const rows = await query(
    'SELECT id FROM app_users WHERE phone_e164 = ? AND id != ? LIMIT 1',
    [phoneE164, excludeId],
  );
  return rows.length > 0;
}

/** PATCH /api/guardian/elders/:elderId/profile — partial update, same dynamic-columns
 *  pattern as upsertProfile in profiles.mysql.js. `fields` is a snake_case patch object
 *  (only keys actually present in the request body). */
async function updateElderProfile(elderId, fields, guardianId) {
  const columns = Object.keys(fields);
  if (columns.length === 0) return getElderProfileForGuardian(elderId, guardianId);

  const setSql = columns.map((col) => `${col} = ?`).join(', ');
  const values = columns.map((col) => {
    const value = fields[col];
    if (ELDER_PROFILE_JSON_COLUMNS.has(col) && value != null) {
      return JSON.stringify(value);
    }
    return value;
  });

  await execute(
    `UPDATE profiles SET ${setSql} WHERE id = ?`,
    [...values, elderId],
  );

  return getElderProfileForGuardian(elderId, guardianId);
}

async function listSentInvitations(guardianId) {
  const rows = await query(
    `SELECT id, guardian_id, elder_id, elder_email, parent_name, relation, status, created_at, updated_at
     FROM guardian_elder_links
     WHERE guardian_id = ? AND status = 'pending'
     ORDER BY created_at DESC`,
    [guardianId],
  );
  return rows.map((row) => ({
    ...row,
    created_at: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
    updated_at: row.updated_at instanceof Date ? row.updated_at.toISOString() : row.updated_at,
  }));
}

module.exports = {
  ensureGuardianProfile,
  findProfileByEmail,
  hasPendingInvite,
  createInvitation,
  createElderProfile,
  respondToInvitation,
  getPendingInvitations,
  savePushToken,
  clearPushToken,
  getPushTokensForUser,
  getConnectedLinksForGuardian,
  getGuardianEldersDashboard,
  getGuardianAlerts,
  getGuardianLocationElders,
  getGuardianReports,
  getConnectedGuardians,
  listSentInvitations,
  isConnectedToElder,
  unlinkElder,
  getElderPushTokens,
  getElderSummaryForGuardian,
  getElderDashboardForGuardian,
  getElderMedicineAdherenceWeek,
  getElderProfileForGuardian,
  updateElderProfile,
  updateElderRelation,
  isEmailTakenByOther,
  isPhoneTakenByOther,
  linkPendingInvitationsToElder,
};
