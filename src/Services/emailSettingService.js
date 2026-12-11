// [BACKEND · Express] src/Services/emailSettingsService.js
// Per-organization email set-up:
//   inbound address   the one address the organization's itineraries are sent to (created at onboarding, never typed by users)
//   senders           outside dispatcher email -> the dispatcher in our app (WHO may create orders)       admin edits
//   driver emails     outside driver email     -> the driver in our app    (WHICH driver the order is for)  admin + dispatcher edit
const crypto = require('crypto');
const pool = require('../config/dbConfig');
const { AppError } = require('../Errors/errors');
const { requireOrg } = require('./inboxService');

const EMAIL_RE = /^[a-z0-9._%+'-]+@[a-z0-9-]+(\.[a-z0-9-]+)+$/;
const domain = () => (process.env.INBOUND_EMAIL_DOMAIN || '').trim().toLowerCase();

function cleanEmail(value, label = 'Email') {
  const s = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (!s || s.length > 254 || !EMAIL_RE.test(s)) throw new AppError(`${label} must be a valid email address.`, 400, 'INVALID_INPUT');
  return s;
}

/** "ranger-7k2q9@orders.example.com": a readable start plus random letters, so nobody can guess another organization's address. */
function generateAddress(slug, host) {
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789'; // no look-alike letters
  const bytes = crypto.randomBytes(6);
  const rand = Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
  const prefix = String(slug || 'org').toLowerCase().replace(/[^a-z0-9]+/g, '').slice(0, 12) || 'org';
  return `${prefix}-${rand}@${host}`;
}

/** Used when an organization is created. Does nothing (returns null) until INBOUND_EMAIL_DOMAIN is configured. */
async function ensureInboundAddress(db, { orgId, slug }) {
  const host = domain();
  if (!host) return null;
  const existing = (await db.query(`SELECT address FROM org_inbound_addresses WHERE org_id = $1`, [orgId])).rows[0];
  if (existing) return existing.address;
  for (let i = 0; i < 5; i++) {
    const address = generateAddress(slug, host);
    const { rows } = await db.query(
      `INSERT INTO org_inbound_addresses (org_id, address) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING address`,
      [orgId, address]
    );
    if (rows[0]) return rows[0].address;
  }
  throw new Error('Could not generate a unique inbound address.');
}

async function getSettings({ orgId }) {
  await requireOrg(orgId);
  const [addr, senders, aliases, dispatchers, drivers] = await Promise.all([
    pool.query(`SELECT address, enabled FROM org_inbound_addresses WHERE org_id = $1`, [orgId]),
    pool.query(
      `SELECT s.id, s.external_email, s.dispatcher_user_id, s.note, (u.first_name || ' ' || u.last_name) AS dispatcher_name
         FROM org_dispatcher_senders s JOIN user_accounts u ON u.id = s.dispatcher_user_id
        WHERE s.org_id = $1 ORDER BY s.external_email`, [orgId]),
    pool.query(
      `SELECT a.id, a.email, a.driver_id, (u.first_name || ' ' || u.last_name) AS driver_name
         FROM org_driver_email_aliases a JOIN drivers d ON d.id = a.driver_id JOIN user_accounts u ON u.id = d.user_id
        WHERE a.org_id = $1 ORDER BY a.email`, [orgId]),
    pool.query(
      `SELECT u.id, (u.first_name || ' ' || u.last_name) AS name FROM user_accounts u JOIN roles r ON r.id = u.role_id
        WHERE u.org_id = $1 AND r.name = 'dispatcher' AND u.status = 'active' ORDER BY u.first_name, u.last_name`, [orgId]),
    pool.query(
      `SELECT d.id, (u.first_name || ' ' || u.last_name) AS name FROM drivers d JOIN user_accounts u ON u.id = d.user_id
        WHERE d.org_id = $1 AND d.employment_status = 'active' ORDER BY u.first_name, u.last_name`, [orgId]),
  ]);
  return {
    inboundAddress: addr.rows[0] ? { address: addr.rows[0].address, enabled: addr.rows[0].enabled } : null,
    inboundDomain: domain() || null,
    senders: senders.rows.map((r) => ({ id: Number(r.id), email: r.external_email, dispatcherUserId: Number(r.dispatcher_user_id), dispatcherName: r.dispatcher_name, note: r.note })),
    driverEmails: aliases.rows.map((r) => ({ id: Number(r.id), email: r.email, driverId: Number(r.driver_id), driverName: r.driver_name })),
    dispatchers: dispatchers.rows.map((r) => ({ id: Number(r.id), name: r.name })),
    drivers: drivers.rows.map((r) => ({ id: Number(r.id), name: r.name })),
  };
}

/** body: { enabled?: boolean, regenerate?: true, address?: string } — admin only. */
async function updateAddress({ orgId, body }) {
  const org = await requireOrg(orgId);
  const b = body || {};
  const host = domain();
  const current = (await pool.query(`SELECT address FROM org_inbound_addresses WHERE org_id = $1`, [orgId])).rows[0];

  let address = null;
  if (b.regenerate === true) {
    if (!host) throw new AppError('INBOUND_EMAIL_DOMAIN is not set on the server.', 409, 'NO_INBOUND_DOMAIN');
    address = generateAddress((await pool.query(`SELECT slug FROM organizations WHERE id = $1`, [orgId])).rows[0].slug, host);
  } else if (b.address !== undefined) {
    address = cleanEmail(b.address, 'Address');
    if (host && !address.endsWith(`@${host}`)) throw new AppError(`The address must end with @${host}.`, 400, 'INVALID_INPUT');
  }
  if (b.enabled !== undefined && typeof b.enabled !== 'boolean') throw new AppError('Enabled must be true or false.', 400, 'INVALID_INPUT');
  if (!current && !address) address = await ensureInboundAddress(pool, { orgId, slug: org.name });

  try {
    if (!current) {
      await pool.query(`INSERT INTO org_inbound_addresses (org_id, address, enabled) VALUES ($1, $2, $3)`, [orgId, address, b.enabled !== false]);
    } else {
      await pool.query(
        `UPDATE org_inbound_addresses SET address = COALESCE($2, address), enabled = COALESCE($3, enabled) WHERE org_id = $1`,
        [orgId, address, b.enabled === undefined ? null : b.enabled]
      );
    }
  } catch (err) {
    if (err.code === '23505') throw new AppError('That address is already used by another organization.', 409, 'ADDRESS_EXISTS');
    throw err;
  }
  return getSettings({ orgId });
}

async function addSender({ orgId, body }) {
  await requireOrg(orgId);
  const email = cleanEmail(body && body.email, 'Sender email');
  const userId = Number(body && body.dispatcherUserId);
  const ok = Number.isSafeInteger(userId) && (await pool.query(
    `SELECT 1 FROM user_accounts u JOIN roles r ON r.id = u.role_id WHERE u.id = $1 AND u.org_id = $2 AND r.name = 'dispatcher' AND u.status = 'active'`,
    [userId, orgId])).rows[0];
  if (!ok) throw new AppError('Choose an active dispatcher of this organization.', 400, 'INVALID_DISPATCHER');
  const note = body && typeof body.note === 'string' && body.note.trim() ? body.note.trim().slice(0, 200) : null;
  try {
    await pool.query(`INSERT INTO org_dispatcher_senders (org_id, external_email, dispatcher_user_id, note) VALUES ($1,$2,$3,$4)`, [orgId, email, userId, note]);
  } catch (err) {
    if (err.code === '23505') throw new AppError('That sender email is already set up for this organization.', 409, 'SENDER_EXISTS');
    throw err;
  }
  return getSettings({ orgId });
}

async function removeSender({ orgId, id }) {
  await requireOrg(orgId);
  const r = await pool.query(`DELETE FROM org_dispatcher_senders WHERE id = $1 AND org_id = $2 RETURNING id`, [id, orgId]);
  if (r.rows.length === 0) throw new AppError('Sender not found.', 404, 'NOT_FOUND');
  return getSettings({ orgId });
}

async function addDriverEmail({ orgId, body }) {
  await requireOrg(orgId);
  const email = cleanEmail(body && body.email, 'Driver email');
  const driverId = Number(body && body.driverId);
  const ok = Number.isSafeInteger(driverId) && (await pool.query(`SELECT 1 FROM drivers WHERE id = $1 AND org_id = $2`, [driverId, orgId])).rows[0];
  if (!ok) throw new AppError('Choose a driver of this organization.', 400, 'INVALID_DRIVER');
  try {
    await pool.query(`INSERT INTO org_driver_email_aliases (org_id, email, driver_id) VALUES ($1,$2,$3)`, [orgId, email, driverId]);
  } catch (err) {
    if (err.code === '23505') throw new AppError('That email already belongs to a driver of this organization.', 409, 'ALIAS_EXISTS');
    throw err;
  }
  return getSettings({ orgId });
}

async function removeDriverEmail({ orgId, id }) {
  await requireOrg(orgId);
  const r = await pool.query(`DELETE FROM org_driver_email_aliases WHERE id = $1 AND org_id = $2 RETURNING id`, [id, orgId]);
  if (r.rows.length === 0) throw new AppError('Driver email not found.', 404, 'NOT_FOUND');
  return getSettings({ orgId });
}

module.exports = { getSettings, updateAddress, addSender, removeSender, addDriverEmail, removeDriverEmail, ensureInboundAddress, generateAddress, cleanEmail };
