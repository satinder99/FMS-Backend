// [BACKEND · Express] src/Services/inboxService.js
// The organization's mailbox: every itinerary email received, what became of it, and the actions a person can take
// (Retry, Approve, Dismiss, open the PDF / the original email). Used by the dispatcher (own organization, from the
// signed-in user) and by the admin (any organization, named in the URL). orgId is always checked here.
const pool = require('../config/dbConfig');
const { AppError } = require('../Errors/errors');
const { getStorage } = require('../Storage');
const { processRow } = require('../Email/emailIngest');

const STATUSES = ['created', 'needs_attention', 'rejected', 'ignored', 'duplicate', 'quarantined', 'dismissed'];
const DISMISSABLE = ['needs_attention', 'rejected', 'quarantined', 'ignored'];
const ref = (prefix, id) => (id ? `${prefix}-${String(id).padStart(6, '0')}` : null);

const LIST_SQL = `
  SELECT e.id, e.status, e.reason_code, e.reason, e.from_address, e.subject, e.received_at, e.pdf_filename, e.pdf_s3_key,
         e.trip_number, e.order_id, e.trip_id, e.attempts, e.resolved_at,
         (du.first_name || ' ' || du.last_name) AS dispatcher_name,
         (dr.first_name || ' ' || dr.last_name) AS driver_name,
         (ru.first_name || ' ' || ru.last_name) AS resolved_by_name
    FROM inbound_emails e
    LEFT JOIN user_accounts du ON du.id = e.dispatcher_user_id
    LEFT JOIN drivers d ON d.id = e.driver_id
    LEFT JOIN user_accounts dr ON dr.id = d.user_id
    LEFT JOIN user_accounts ru ON ru.id = e.resolved_by
   WHERE e.org_id = $1`;

function toItem(r) {
  const hasPdf = !!r.pdf_s3_key;
  return {
    id: Number(r.id),
    status: r.status,
    reasonCode: r.reason_code,
    reason: r.reason,
    from: r.from_address,
    subject: r.subject,
    receivedAt: r.received_at.toISOString(),
    pdfFilename: r.pdf_filename,
    hasPdf,
    tripNumber: r.trip_number,
    orderId: r.order_id ? Number(r.order_id) : null,
    orderReference: ref('ORD', r.order_id),
    tripId: r.trip_id ? Number(r.trip_id) : null,
    tripReference: ref('TRP', r.trip_id),
    driverName: r.driver_name || null,
    dispatcherName: r.dispatcher_name || null,
    attempts: Number(r.attempts),
    resolvedByName: r.resolved_by_name || null,
    resolvedAt: r.resolved_at ? r.resolved_at.toISOString() : null,
    // what the screen may offer
    canRetry: (r.status === 'needs_attention' || r.status === 'rejected') && hasPdf && r.reason_code !== 'VIRUS',
    canApprove: r.status === 'quarantined' && hasPdf,
    canDismiss: DISMISSABLE.includes(r.status),
    canStandalone: r.reason_code === 'NO_OPEN_ORDER',
  };
}

async function requireOrg(orgId) {
  const { rows } = await pool.query(`SELECT id, name FROM organizations WHERE id = $1`, [orgId]);
  if (!rows[0]) throw new AppError('Organization not found.', 404, 'ORG_NOT_FOUND');
  return rows[0];
}

/** `status`: one status, 'attention' (everything waiting for a person) or undefined (all). Newest first, 50 per page. */
async function listEmails({ orgId, status, page = 1 }) {
  await requireOrg(orgId);
  const params = [orgId];
  let where = '';
  if (status === 'attention') {
    where = ` AND (e.status IN ('needs_attention', 'quarantined') OR (e.status = 'rejected' AND e.reason_code <> 'VIRUS' AND e.pdf_s3_key IS NOT NULL))`;
  } else if (status) {
    if (!STATUSES.includes(status)) throw new AppError('Unknown status filter.', 400, 'INVALID_INPUT');
    params.push(status);
    where = ` AND e.status = $2`;
  }
  const size = 50;
  const offset = (Math.max(1, Number(page) || 1) - 1) * size;
  const [rows, counts] = await Promise.all([
    pool.query(`${LIST_SQL}${where} ORDER BY e.received_at DESC, e.id DESC LIMIT ${size + 1} OFFSET ${offset}`, params),
    pool.query(`SELECT status, count(*)::int AS n FROM inbound_emails WHERE org_id = $1 GROUP BY status`, [orgId]),
  ]);
  const byStatus = Object.fromEntries(counts.rows.map((c) => [c.status, c.n]));
  return {
    items: rows.rows.slice(0, size).map(toItem),
    hasMore: rows.rows.length > size,
    counts: byStatus,
    attention: await countAttention({ orgId }),
  };
}

async function countAttention({ orgId }) {
  const { rows } = await pool.query(
    `SELECT count(*)::int AS n FROM inbound_emails
      WHERE org_id = $1 AND (status IN ('needs_attention', 'quarantined')
            OR (status = 'rejected' AND reason_code <> 'VIRUS' AND pdf_s3_key IS NOT NULL))`,
    [orgId]
  );
  return rows[0].n;
}

async function loadOwn(orgId, id) {
  const { rows } = await pool.query(`${LIST_SQL} AND e.id = $2`, [orgId, id]);
  if (!rows[0]) throw new AppError('Email not found.', 404, 'EMAIL_NOT_FOUND');
  return rows[0];
}

async function getEmail({ orgId, id }) {
  await requireOrg(orgId);
  const row = await loadOwn(orgId, id);
  const full = (await pool.query(`SELECT to_addresses, recipient, message_id, verdicts, parsed, extracted_text, pdf_s3_key FROM inbound_emails WHERE id = $1`, [id])).rows[0];
  return {
    ...toItem(row),
    recipient: full.recipient,
    toAddresses: full.to_addresses,
    messageId: full.message_id,
    verdicts: full.verdicts,
    parsed: full.parsed,
    extractedText: full.extracted_text,
  };
}

/** Retry / approve / own-order all run the same pipeline again on the stored email. */
async function retryEmail({ orgId, id, userId, approve = false, standalone = false }, deps) {
  await requireOrg(orgId);
  const row = await loadOwn(orgId, id);
  if (approve && row.status !== 'quarantined') throw new AppError('Only a quarantined email needs approval.', 409, 'NOT_QUARANTINED');
  const done = await processRow(id, { actorUserId: userId, approve, standalone }, deps);
  return toItem(await loadOwn(orgId, Number(done.id)));
}

async function dismissEmail({ orgId, id, userId }) {
  await requireOrg(orgId);
  const row = await loadOwn(orgId, id);
  if (!DISMISSABLE.includes(row.status)) throw new AppError('This email cannot be dismissed.', 409, 'NOT_DISMISSABLE');
  await pool.query(`UPDATE inbound_emails SET status = 'dismissed', resolved_by = $2, resolved_at = now() WHERE id = $1`, [id, userId]);
  return toItem(await loadOwn(orgId, id));
}

/** The stored PDF or the whole original email, as a stream. */
async function openFile({ orgId, id, kind }) {
  await requireOrg(orgId);
  await loadOwn(orgId, id);
  const r = (await pool.query(`SELECT pdf_s3_key, pdf_filename, s3_raw_key, subject, reason_code FROM inbound_emails WHERE id = $1`, [id])).rows[0];
  if (kind === 'pdf') {
    if (!r.pdf_s3_key) throw new AppError('No PDF was stored for this email.', 404, 'NO_PDF');
    return { stream: await getStorage().getStream(r.pdf_s3_key), filename: r.pdf_filename || `itinerary-${id}.pdf`, contentType: 'application/pdf' };
  }
  if (r.reason_code === 'VIRUS') throw new AppError('This email contained a virus and cannot be downloaded.', 409, 'EMAIL_VIRUS');
  return { stream: await getStorage().getStream(r.s3_raw_key), filename: `email-${id}.eml`, contentType: 'message/rfc822' };
}

/** Admin only: emails sent to an address nobody owns (typos, old addresses, strangers). */
async function listUnmatched() {
  const { rows } = await pool.query(
    `SELECT id, from_address, recipient, subject, received_at, reason FROM inbound_emails WHERE org_id IS NULL ORDER BY received_at DESC LIMIT 100`
  );
  return rows.map((r) => ({ id: Number(r.id), from: r.from_address, recipient: r.recipient, subject: r.subject, receivedAt: r.received_at.toISOString(), reason: r.reason }));
}

module.exports = { listEmails, countAttention, getEmail, retryEmail, dismissEmail, openFile, listUnmatched, requireOrg };
