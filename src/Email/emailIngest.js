// [BACKEND · Express] src/Email/emailIngest.js
// The email -> order pipeline. Two stages, both safe to run again for the same email:
//
//   Stage 1  ingestRaw(...)   one stored email -> one log row (inbound_emails) per PDF and organization address.
//                             Decides: unknown address / wrong subject / no PDF / failed security checks.
//   Stage 2  processRow(...)  one log row -> an order (or a clear reason why not). Also what "Retry" runs.
//
// NOTHING IS DROPPED SILENTLY: every outcome is a row with a status and a reason a person can read.
//   created · needs_attention · rejected · ignored · duplicate · quarantined · dismissed
//
// Business rules (see EMAIL_INTAKE_GUIDE.md):
//   organization  = the address the email was sent TO (envelope recipient), never anything inside the email
//   sender        = the From address must be mapped to a dispatcher of THAT organization
//   driver        = any To/Cc/envelope address found in the organization's driver-alias table (the PDF only supplies data)
//   truck/trailer = the PDF's unit numbers must exist (active) in the organization's fleet
const pool = require('../config/dbConfig');
const { AppError } = require('../Errors/errors');
const { withTransaction } = require('../Utils/dbHelpers');
const { createOrder, addLegToOrder } = require('../Services/tripService');
const { parseItineraryText } = require('./parsers');
const { extractPdfText, MAX_PDF_BYTES } = require('./pdfText');
const { readEmail } = require('./mimeReader');

const SUBJECT_RE = /^\s*((re|fw|fwd)\s*:\s*)*driver itinerary\s*$/i;
const RETRYABLE_BLOCKED = new Set(['created', 'duplicate']);

const norm = (s) => String(s || '').toLowerCase().trim();
const unitKey = (s) => String(s || '').toUpperCase().replace(/\s+/g, '');
const nameTokens = (s) => String(s || '').toUpperCase().replace(/[^A-Z\s]/g, ' ').split(/\s+/).filter(Boolean);
const safeFile = (s) => String(s || 'itinerary.pdf').replace(/[^A-Za-z0-9._-]+/g, '_').slice(-80) || 'itinerary.pdf';

function defaultDeps() {
  return {
    storage: require('../Storage').getStorage(),
    parseMime: readEmail,
    extractText: extractPdfText,
  };
}

async function streamToBuffer(stream) {
  const chunks = [];
  for await (const c of stream) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
  return Buffer.concat(chunks);
}

// A soft failure: the email is fine but a person must look. Stops the pipeline and records `status` + `code`.
class Outcome extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.status = status; this.code = code; this.extra = extra;
  }
}
const needs = (code, message, extra) => new Outcome('needs_attention', code, message, extra);

// ------------------------------------------------------------------ security
function checkSecurity(verdicts) {
  const v = verdicts || {};
  const up = (x) => String(x || '').toUpperCase();
  if (up(v.virus) === 'FAIL') return { status: 'rejected', code: 'VIRUS', reason: 'The email scanner found a virus in this email. It was not opened.' };
  const requireAuth = process.env.EMAIL_REQUIRE_AUTH !== 'false';
  if (requireAuth && up(v.dkim) !== 'PASS' && up(v.dmarc) !== 'PASS') {
    return { status: 'quarantined', code: 'NOT_AUTHENTICATED', reason: 'The sender could not be verified (the email failed DKIM and DMARC checks), so it may be forged. A person must approve it before an order is created.' };
  }
  if (up(v.spam) === 'FAIL') return { status: 'quarantined', code: 'SPAM', reason: 'The email was marked as spam. A person must approve it before an order is created.' };
  if (up(v.virus) && !['PASS', 'DISABLED'].includes(up(v.virus))) {
    return { status: 'quarantined', code: 'VIRUS_UNKNOWN', reason: 'The virus scan did not finish. A person must approve it before an order is created.' };
  }
  return null;
}

// ------------------------------------------------------------------ stage 1
/**
 * @param {object} job  { rawKey, raw: Buffer, recipients: string[] (envelope), verdicts: {spf,dkim,dmarc,spam,virus}, receivedAt? }
 * @returns {Promise<number[]>} ids of the log rows written now (a row that already existed is only re-processed when it was left unfinished)
 */
async function ingestRaw(job, deps = defaultDeps()) {
  const email = await deps.parseMime(job.raw);
  const recipients = [...new Set((job.recipients || []).map(norm).filter(Boolean))];
  const { rows: addresses } = await pool.query(
    `SELECT org_id, address, enabled FROM org_inbound_addresses WHERE address = ANY($1::text[])`,
    [recipients]
  );
  const base = {
    from: email.from, subject: email.subject.slice(0, 500), messageId: email.messageId ? email.messageId.slice(0, 500) : null,
    toAddresses: [...new Set([...email.to, ...email.cc, ...recipients])],
    rawKey: job.rawKey, verdicts: job.verdicts || {}, receivedAt: job.receivedAt || new Date().toISOString(),
  };

  if (addresses.length === 0) {
    const x = await insertRow({ ...base, orgId: null, recipient: recipients[0] || '', attachmentIndex: 0, status: 'rejected', code: 'UNKNOWN_ADDRESS',
      reason: `Nobody owns the address this email was sent to (${recipients.join(', ') || 'unknown'}).` });
    return x.created ? [Number(x.row.id)] : [];
  }

  const touched = [];
  const log = async (r) => { const x = await insertRow(r); if (x.created) touched.push(Number(x.row.id)); return x; };
  for (const addr of addresses) {
    const org = { ...base, orgId: Number(addr.org_id), recipient: addr.address };
    if (!addr.enabled) {
      await log({ ...org, attachmentIndex: 0, status: 'rejected', code: 'ADDRESS_DISABLED', reason: 'Receiving itineraries by email is switched off for this organization.' });
      continue;
    }
    if (!SUBJECT_RE.test(email.subject)) {
      await log({ ...org, attachmentIndex: 0, status: 'ignored', code: 'SUBJECT_NOT_MATCHED',
        reason: `The subject "${email.subject.slice(0, 120)}" is not "Driver Itinerary", so the email was ignored.` });
      continue;
    }
    const pdfs = email.attachments.filter((a) => a.content.subarray(0, 5).toString('latin1') === '%PDF-');
    if (pdfs.length === 0) {
      await log({ ...org, attachmentIndex: 0, status: 'ignored', code: 'NO_PDF', reason: 'The email has no PDF attachment.' });
      continue;
    }

    const security = checkSecurity(base.verdicts);
    for (let i = 0; i < pdfs.length; i++) {
      const pdf = pdfs[i];
      const common = { ...org, attachmentIndex: i, pdfFilename: pdf.filename.slice(0, 255) };
      if (pdf.content.length > MAX_PDF_BYTES) {
        await log({ ...common, status: 'needs_attention', code: 'PDF_TOO_LARGE', reason: 'The PDF is larger than 10 MB.' });
        continue;
      }
      if (security && security.code === 'VIRUS') { // never store or open it
        await log({ ...common, status: security.status, code: security.code, reason: security.reason });
        continue;
      }
      const inserted = await insertRow({
        ...common, status: security ? security.status : 'needs_attention', code: security ? security.code : 'PROCESSING',
        reason: security ? security.reason : 'Processing…',
      });
      if (!inserted.created && inserted.row.reason_code !== 'PROCESSING') continue; // SQS delivered it twice and it is already finished
      const key = `orgs/${org.orgId}/itineraries/${inserted.row.id}/${safeFile(pdf.filename)}`;
      await deps.storage.put({ key, body: pdf.content, contentType: 'application/pdf' });
      await pool.query(`UPDATE inbound_emails SET pdf_s3_key = $2 WHERE id = $1`, [inserted.row.id, key]);
      touched.push(Number(inserted.row.id));
      if (!security) await processRow(Number(inserted.row.id), {}, deps);
    }
  }
  return touched;
}

async function insertRow(r) {
  const { rows } = await pool.query(
    `INSERT INTO inbound_emails (org_id, status, reason_code, reason, recipient, from_address, to_addresses, subject, message_id,
                                 received_at, s3_raw_key, attachment_index, pdf_filename, verdicts)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
     ON CONFLICT (s3_raw_key, attachment_index, recipient) DO NOTHING
     RETURNING *`,
    [r.orgId, r.status, r.code, r.reason, r.recipient || '', r.from, r.toAddresses, r.subject, r.messageId, r.receivedAt,
     r.rawKey, r.attachmentIndex, r.pdfFilename || null, JSON.stringify(r.verdicts || {})]
  );
  if (rows[0]) return { created: true, row: rows[0] };
  const existing = await pool.query(
    `SELECT * FROM inbound_emails WHERE s3_raw_key = $1 AND attachment_index = $2 AND recipient = $3`,
    [r.rawKey, r.attachmentIndex, r.recipient || '']
  );
  return { created: false, row: existing.rows[0] };
}

// ------------------------------------------------------------------ stage 2
/**
 * Works from the stored row (and its PDF in storage). `opts`: { actorUserId, approve (quarantined -> go ahead), standalone (allow a
 * return ride with no open outbound order to become its own order) }. Throws AppError only for "cannot retry this" and real faults.
 */
async function processRow(id, opts = {}, deps = defaultDeps()) {
  const row = (await pool.query(`SELECT * FROM inbound_emails WHERE id = $1`, [id])).rows[0];
  if (!row) throw new AppError('Email not found.', 404, 'EMAIL_NOT_FOUND');
  if (RETRYABLE_BLOCKED.has(row.status)) throw new AppError('This email is already finished and cannot be processed again.', 409, 'EMAIL_FINISHED');
  if (row.reason_code === 'VIRUS') throw new AppError('This email contained a virus and can never be processed.', 409, 'EMAIL_VIRUS');
  if (row.status === 'quarantined' && !opts.approve) throw new AppError('Approve this email first; it failed the sender checks.', 409, 'EMAIL_QUARANTINED');
  if (row.status === 'dismissed' && !opts.actorUserId) throw new AppError('This email was dismissed.', 409, 'EMAIL_DISMISSED');
  if (row.org_id == null) throw new AppError('This email was sent to an address nobody owns.', 409, 'EMAIL_NO_ORG');
  if (!row.pdf_s3_key) throw new AppError('This email has no stored PDF to process.', 409, 'EMAIL_NO_PDF');

  let outcome;
  try {
    outcome = await decide(row, opts, deps);
  } catch (err) {
    if (!(err instanceof Outcome)) throw err; // real fault (database down ...): the queue will deliver it again
    outcome = err;
  }
  if (!outcome.saved) await saveOutcome(pool, id, outcome, opts);
  return (await pool.query(`SELECT * FROM inbound_emails WHERE id = $1`, [id])).rows[0];
}

/** Writes the result onto the log row. `db` = pool, or the transaction client when the rides were just created. */
async function saveOutcome(db, id, outcome, opts) {
  const { status, code = null, extra = {} } = outcome;
  await db.query(
    `UPDATE inbound_emails
        SET status = $2, reason_code = $3, reason = $4,
            extracted_text = COALESCE($5, extracted_text), parsed = COALESCE($6::jsonb, parsed),
            trip_number = COALESCE($7, trip_number), dispatcher_user_id = COALESCE($8, dispatcher_user_id),
            driver_id = COALESCE($9, driver_id), order_id = COALESCE($10, order_id), trip_id = COALESCE($11, trip_id),
            attempts = attempts + 1, last_processed_at = now(),
            resolved_by = $12, resolved_at = CASE WHEN $12::bigint IS NULL THEN resolved_at ELSE now() END
      WHERE id = $1`,
    [id, status, code, status === 'created' ? null : outcome.message, extra.text || null,
     extra.parsed ? JSON.stringify(extra.parsed) : null, extra.tripNumber || null, extra.dispatcherUserId || null,
     extra.driverId || null, extra.orderId || null, extra.tripId || null, opts.actorUserId || null]
  );
}

async function decide(row, opts, deps) {
  const orgId = Number(row.org_id);
  const extra = {};

  // 1. the same email (Message-ID) already turned into an order for this organization
  if (row.message_id) {
    const dup = (await pool.query(
      `SELECT id FROM inbound_emails WHERE org_id = $1 AND message_id = $2 AND attachment_index = $3 AND id <> $4 AND status = 'created' LIMIT 1`,
      [orgId, row.message_id, row.attachment_index, row.id]
    )).rows[0];
    if (dup) throw new Outcome('duplicate', 'DUPLICATE_EMAIL', `This exact email was already processed (email #${dup.id}).`);
  }

  // 2. who sent it: must be mapped to a dispatcher of THIS organization
  const from = norm(row.from_address);
  const sender = (await pool.query(
    `SELECT s.dispatcher_user_id
       FROM org_dispatcher_senders s
       JOIN user_accounts u ON u.id = s.dispatcher_user_id AND u.org_id = s.org_id AND u.status = 'active'
       JOIN roles r ON r.id = u.role_id AND r.name = 'dispatcher'
      WHERE s.org_id = $1 AND s.external_email = $2`,
    [orgId, from]
  )).rows[0];
  if (!sender) {
    throw new Outcome('rejected', 'UNKNOWN_SENDER',
      `The sender ${from || '(none)'} is not set up as a dispatcher for this organization, so no order was created. ` +
      `If this person should be able to send itineraries, add their email under Senders, then press Retry.`);
  }
  const dispatcherUserId = Number(sender.dispatcher_user_id);
  extra.dispatcherUserId = dispatcherUserId;

  // 3. read the PDF
  let text = row.extracted_text;
  if (!text) {
    const buf = await streamToBuffer(await deps.storage.getStream(row.pdf_s3_key));
    try {
      text = await deps.extractText(buf);
    } catch (e) {
      throw needs('PDF_UNREADABLE', e.message, extra);
    }
  }
  extra.text = text;
  if (!text.trim()) throw needs('PDF_NO_TEXT', 'The PDF has no readable text (it may be a scanned picture). Open the PDF and create the order by hand.', extra);

  const result = parseItineraryText(text);
  extra.parsed = { ...(result.data || {}), problems: result.problems, profile: result.profile };
  if (result.data && result.data.tripNumber) extra.tripNumber = result.data.tripNumber;
  if (!result.ok) throw needs(result.problems[0].code, result.problems.map((p) => p.message).join(' '), extra);
  const itin = result.data;

  // 4. the same trip number already became rides
  const known = (await pool.query(
    `SELECT t.id, t.direction FROM trips t WHERE t.org_id = $1 AND upper(t.external_trip_number) = upper($2) AND t.direction = ANY($3::text[]) LIMIT 1`,
    [orgId, itin.tripNumber, itin.legs.map((l) => l.direction)]
  )).rows[0];
  if (known) {
    throw new Outcome('duplicate', 'DUPLICATE_TRIP',
      `Itinerary ${itin.tripNumber} was already imported as ride TRP-${String(known.id).padStart(6, '0')} (${known.direction}). If it was changed, the new itinerary must come with a new trip number.`, extra);
  }

  // 5. the driver: any address on the email that is in the organization's driver list
  const addresses = [...new Set((row.to_addresses || []).map(norm).filter((a) => a && a !== norm(row.recipient)))];
  const matches = (await pool.query(
    `SELECT DISTINCT a.driver_id, (u.first_name || ' ' || u.last_name) AS name, d.employment_status
       FROM org_driver_email_aliases a
       JOIN drivers d ON d.id = a.driver_id AND d.org_id = a.org_id
       JOIN user_accounts u ON u.id = d.user_id
      WHERE a.org_id = $1 AND a.email = ANY($2::text[])`,
    [orgId, addresses]
  )).rows;
  if (matches.length === 0) {
    throw needs('DRIVER_NOT_FOUND',
      `None of the addresses on this email (${addresses.join(', ') || 'none'}) belongs to a driver of this organization. ` +
      `Add the driver's outside email under Driver emails, then press Retry.`, extra);
  }
  if (matches.length > 1) {
    throw needs('AMBIGUOUS_DRIVER', `The email was sent to more than one driver (${matches.map((m) => m.name).join(', ')}). Create the orders by hand.`, extra);
  }
  const driver = matches[0];
  const driverId = Number(driver.driver_id);
  extra.driverId = driverId;
  if (driver.employment_status !== 'active') throw needs('DRIVER_INACTIVE', `${driver.name} is not an active driver.`, extra);

  // 6. the name printed on the PDF must be the same person
  const pdfTokens = nameTokens(itin.leadDriver);
  const appTokens = nameTokens(driver.name);
  const sameName = pdfTokens.length > 0 && (pdfTokens.every((t) => appTokens.includes(t)) || appTokens.every((t) => pdfTokens.includes(t)));
  if (!sameName) {
    throw needs('DRIVER_NAME_MISMATCH',
      `The PDF is for "${itin.leadDriver}" but the email was sent to ${driver.name}. Check that the right driver was addressed.`, extra);
  }

  // 7. truck and trailer: must exist in this organization's fleet
  const truck = await findUnit(orgId, 'trucks', itin.truck);
  if (!truck) throw needs('TRUCK_NOT_FOUND', `Truck ${itin.truck} was not found in this organization's fleet. Add it under Trucks, then press Retry.`, extra);
  if (truck.status !== 'active') throw needs('TRUCK_INACTIVE', `Truck ${truck.unit_number} is not active.`, extra);
  const trailer = await findUnit(orgId, 'trailers', itin.trailer);
  if (!trailer) throw needs('TRAILER_NOT_FOUND', `Trailer ${itin.trailer} was not found in this organization's fleet. Add it under Trailers, then press Retry.`, extra);
  if (trailer.status !== 'active') throw needs('TRAILER_INACTIVE', `Trailer ${trailer.unit_number} is not active.`, extra);

  // 8. a probill is on one live ride only
  for (const leg of itin.legs) {
    const dupBill = (await pool.query(
      `SELECT id FROM trips WHERE org_id = $1 AND upper(probill) = upper($2) AND status <> 'cancelled' LIMIT 1`,
      [orgId, leg.probill]
    )).rows[0];
    if (dupBill) {
      throw needs('DUPLICATE_PROBILL', `Probill ${leg.probill} is already on ride TRP-${String(dupBill.id).padStart(6, '0')}. Cancel that ride first if this itinerary replaces it, then press Retry.`, extra);
    }
  }

  const legInputs = itin.legs.map((leg) => ({
    direction: leg.direction,
    origin: leg.origin,
    destination: leg.destination,
    scheduledPickup: leg.pickupIso,
    crossBorder: leg.crossBorder,
    source: 'email',
    probill: leg.probill,
    externalTripNumber: itin.tripNumber,
    deliveryAppointmentAt: leg.deliveryAppointmentIso,
    itinerary: legDetails(itin, leg),
    inboundEmailId: Number(row.id),
  }));

  // 9. create (one transaction: the rides and the log row stand or fall together)
  try {
    return await withTransaction(async (client) => {
      let created;
      if (legInputs.length === 2) {
        const sorted = [...legInputs].sort((x) => (x.direction === 'outbound' ? -1 : 1)); // outbound first
        created = await createOrder({ orgId, userId: dispatcherUserId, client, input: {
          driverId, truckId: Number(truck.id), trailerId: Number(trailer.id), legs: sorted } });
      } else if (legInputs[0].direction === 'outbound') {
        created = await createOrder({ orgId, userId: dispatcherUserId, client, input: {
          driverId, truckId: Number(truck.id), trailerId: Number(trailer.id), legs: legInputs } });
      } else {
        const target = await findOrderForReturn(client, { orgId, driverId, truck, trailer, standalone: !!opts.standalone, extra });
        created = target
          ? [await addLegToOrder({ client, orgId, userId: dispatcherUserId, orderId: target, leg: legInputs[0] })]
          : await createOrder({ orgId, userId: dispatcherUserId, client, input: {
              driverId, truckId: Number(truck.id), trailerId: Number(trailer.id), legs: legInputs } });
      }
      const first = created[0];
      const outcome = {
        status: 'created', code: null, message: `Created ${created.map((t) => t.reference).join(' + ')}`, saved: true,
        extra: { ...extra, orderId: first.orderId, tripId: first.id },
      };
      await saveOutcome(client, row.id, outcome, opts);
      return outcome;
    });
  } catch (err) {
    throw mapCreateError(err, extra);
  }
}

// ------------------------------------------------------------------ helpers
async function findUnit(orgId, table, unit) {
  const t = table === 'trucks' ? 'trucks' : 'trailers'; // fixed names only, never user input
  return (await pool.query(
    `SELECT id, unit_number, status FROM ${t} WHERE org_id = $1 AND upper(regexp_replace(unit_number, '\\s+', '', 'g')) = $2 ORDER BY (status = 'active') DESC LIMIT 1`,
    [orgId, unitKey(unit)]
  )).rows[0];
}

/** What the driver and dispatcher later see about the ride: the parsed leg plus the document header. */
function legDetails(itin, leg) {
  return {
    ...leg,
    tripNumber: itin.tripNumber,
    leadDriver: itin.leadDriver,
    teamDriver: itin.teamDriver,
    dispatchedBy: itin.dispatchedBy,
    issuedOn: itin.issuedOn,
    totalMiles: itin.totalMiles,
    specialInstructions: itin.specialInstructions,
    timeZoneNote: 'All times are Eastern time.',
    profile: itin.profile,
  };
}

/**
 * A return (inbound) itinerary joins the driver's open outbound order. Exactly one such order is needed;
 * the new leg also replaces a cancelled inbound. Returns the order id, or null when a standalone order is allowed.
 */
async function findOrderForReturn(client, { orgId, driverId, truck, trailer, standalone, extra }) {
  const { rows } = await client.query(
    `SELECT o.id, o.truck_id, o.trailer_id,
            (SELECT t.id FROM trips t WHERE t.order_id = o.id AND t.direction = 'inbound' AND t.status <> 'cancelled' LIMIT 1) AS live_inbound
       FROM trip_orders o
      WHERE o.org_id = $1 AND o.driver_id = $2
        AND EXISTS (SELECT 1 FROM trips t
                     WHERE t.order_id = o.id AND t.direction = 'outbound'
                       AND (t.status IN ('assigned', 'in_progress') OR (t.status = 'completed' AND t.completed_at > now() - interval '3 days')))
      ORDER BY o.id DESC`,
    [orgId, driverId]
  );
  const ref = (id) => `ORD-${String(id).padStart(6, '0')}`;
  const open = rows.filter((o) => !o.live_inbound);
  if (open.length === 0) {
    if (rows.length > 0) {
      throw needs('INBOUND_EXISTS',
        `This driver's order ${ref(rows[0].id)} already has a live inbound ride. If this itinerary replaces it, cancel that inbound ride first, then press Retry.`, extra);
    }
    if (standalone) return null;
    throw needs('NO_OPEN_ORDER',
      'This is a return itinerary but the driver has no open outbound order to attach it to. Create or import the outbound first and press Retry, or choose "Create as its own order".', extra);
  }
  if (open.length > 1) {
    throw needs('AMBIGUOUS_ORDER', `The driver has ${open.length} open outbound orders (${open.map((o) => ref(o.id)).join(', ')}); it is not clear which one this return ride belongs to. Add it by hand.`, extra);
  }
  const order = open[0];
  if (Number(order.truck_id) !== Number(truck.id) || Number(order.trailer_id) !== Number(trailer.id)) {
    throw needs('EQUIPMENT_MISMATCH',
      `The return itinerary uses truck ${truck.unit_number} / trailer ${trailer.unit_number}, which is not what ${ref(order.id)} uses. Check the equipment, then add it by hand if it really changed.`, extra);
  }
  return Number(order.id);
}

function mapCreateError(err, extra) {
  if (err instanceof Outcome) return err.extra && Object.keys(err.extra).length ? err : Object.assign(err, { extra });
  if (err instanceof AppError && ['NO_PAY_RATE', 'INVALID_DRIVER', 'INVALID_TRUCK', 'INVALID_TRAILER'].includes(err.code)) {
    return needs(err.code, err.message, extra);
  }
  if (err && err.code === '23505') {
    if (err.constraint === 'uq_trips_org_external_trip') return new Outcome('duplicate', 'DUPLICATE_TRIP', 'This itinerary number was already imported (another copy was processed at the same moment).', extra);
    if (err.constraint === 'uq_trips_org_probill_live') return needs('DUPLICATE_PROBILL', 'A probill on this itinerary is already on another live ride.', extra);
    if (err.constraint === 'uq_trips_order_direction_live') return needs('INBOUND_EXISTS', 'The order already has a live ride in that direction. Cancel it first, then press Retry.', extra);
  }
  return err;
}

module.exports = { ingestRaw, processRow, checkSecurity, SUBJECT_RE, unitKey, nameTokens };
