// [BACKEND · Express] src/Services/tripService.js
// Reading trips (for all three portals) and creating ORDERS (one order = one or two legs: outbound CAN->US, inbound US->CAN). Step actions: checkpointService.js. Step lists: checkpointTemplateService.js.
const { AppError } = require('../Errors/errors');
const { withTransaction } = require('../Utils/dbHelpers');
const { DRIVER_EDIT_WINDOW_MINUTES } = require('./checkpointLogic');
const { stepsForTrip } = require('./checkpointTemplateService');
const { downloadNameFor } = require('./documentTypes');
const { extensionFor } = require('../Utils/fileType');
const { computeStages } = require('./legLogic');

// One row per trip. Each step carries its start/end time, whether it was edited, and how many seconds the
// DRIVER still has to undo/change it (measured from the server-recorded tap time; NULL once locked).
const TRIP_SQL = `
  SELECT t.id,
         'TRP-' || lpad(t.id::text, 6, '0') AS reference,
         t.driver_id,
         (u.first_name || ' ' || u.last_name) AS driver_name,
         (cu.first_name || ' ' || cu.last_name) AS created_by_name,
         CASE WHEN d.profile_photo_url ~* '^https?://' THEN d.profile_photo_url END AS driver_photo_url,
         t.order_id,
         'ORD-' || lpad(t.order_id::text, 6, '0') AS order_reference,
         t.direction,
         t.response AS acceptance,
         t.deny_reason,
         t.responded_at,
         t.source, t.probill, t.external_trip_number, t.delivery_appointment_at, t.itinerary, t.inbound_email_id,
         t.cancelled_at, t.cancelled_by_role, t.cancel_reason,
         tr.unit_number AS truck_number,
         tl.unit_number AS trailer_number,
         t.origin, t.destination, t.cross_border, t.scheduled_pickup_at, t.status,
         (SELECT json_agg(json_build_object(
                    'key', c.key,
                    'label', c.label,
                    'startedAt', c.started_at,
                    'completedAt', c.completed_at,
                    'timeEditCount', c.time_edit_count,
                    'dispatcherEdited', c.dispatcher_edited_at IS NOT NULL,
                    'freeEditUsed', c.dispatcher_free_edit_used,
                    'driverEditableSeconds',
                      CASE WHEN c.dispatcher_edited_at IS NULL
                                AND COALESCE(c.complete_recorded_at, c.start_recorded_at) IS NOT NULL
                           THEN GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (
                                  COALESCE(c.complete_recorded_at, c.start_recorded_at)
                                  + make_interval(mins => ${DRIVER_EDIT_WINDOW_MINUTES}) - now()))))::int
                      END
                  ) ORDER BY c.seq)
            FROM trip_checkpoints c WHERE c.trip_id = t.id) AS checkpoints,
         (SELECT COALESCE(json_agg(json_build_object(
                    'id', d.id,
                    'docType', d.doc_type,
                    'checkpointKey', d.checkpoint_key,
                    'filename', d.original_filename,
                    'contentType', d.content_type,
                    'sizeBytes', d.size_bytes,
                    'uploadedAt', d.uploaded_at,
                    'uploadedByName', (du.first_name || ' ' || du.last_name)
                  ) ORDER BY d.uploaded_at, d.id), '[]'::json)
            FROM trip_documents d
            LEFT JOIN user_accounts du ON du.id = d.uploaded_by
           WHERE d.trip_id = t.id AND d.deleted_at IS NULL) AS documents
    FROM trips t
    JOIN trip_orders o    ON o.id = t.order_id AND o.org_id = t.org_id
    JOIN drivers d        ON d.id = t.driver_id
    JOIN user_accounts u  ON u.id = d.user_id
    LEFT JOIN user_accounts cu ON cu.id = t.created_by
    JOIN trucks tr        ON tr.id = t.truck_id
    JOIN trailers tl      ON tl.id = t.trailer_id
   WHERE t.org_id = $1
     AND ($9::boolean OR t.status <> 'cancelled')
     AND ($2::bigint IS NULL OR t.driver_id = $2)
     AND ($3::bigint IS NULL OR t.id = $3)
     AND ($4::text[] IS NULL OR t.status = ANY($4))
     AND ($5::int IS NULL OR t.status <> 'completed' OR t.completed_at > now() - make_interval(days => $5::int))
     AND ($6::bigint IS NULL OR t.created_by = $6)
     AND ($10::bigint[] IS NULL OR t.order_id = ANY($10))
   ORDER BY (CASE WHEN $7::boolean THEN 0 ELSE CASE t.status WHEN 'in_progress' THEN 0 WHEN 'assigned' THEN 1 ELSE 2 END END),
            (CASE WHEN $7::boolean THEN NULL ELSE t.scheduled_pickup_at END) ASC NULLS LAST,
            (CASE WHEN $7::boolean THEN t.scheduled_pickup_at END) DESC NULLS LAST,
            t.id
   LIMIT $8::int`;

const stepStatus = (c) => (c.completedAt ? 'completed' : c.startedAt ? 'in_progress' : 'pending');

// pg returns BIGINT as strings; convert ids so the API matches the frontend types.
function toTrip(row) {
  // The query returns documents oldest first; number them per kind exactly as the download endpoints do.
  const seen = {};
  const checkpoints = (row.checkpoints || []).map((c) => ({ ...c, status: stepStatus(c) }));
  const documents = (row.documents || []).map((d) => {
    seen[d.docType] = (seen[d.docType] || 0) + 1;
    return { ...d, downloadName: downloadNameFor(row.id, d.docType, seen[d.docType], extensionFor(d.contentType)) };
  });
  return {
    id: Number(row.id),
    reference: row.reference,
    driverId: Number(row.driver_id),
    driverName: row.driver_name,
    driverPhotoUrl: row.driver_photo_url || null,
    orderId: Number(row.order_id),
    orderReference: row.order_reference,
    direction: row.direction,
    /** The driver's answer to THIS leg: pending (not answered), accepted or denied */
    acceptance: row.acceptance,
    source: row.source,                                   // 'manual' or 'email'
    probill: row.probill,
    externalTripNumber: row.external_trip_number,
    deliveryAppointment: row.delivery_appointment_at ? row.delivery_appointment_at.toISOString() : null,
    itinerary: row.itinerary || null,                     // full parsed itinerary (email rides only)
    inboundEmailId: row.inbound_email_id ? Number(row.inbound_email_id) : null,
    denyReason: row.deny_reason,
    respondedAt: row.responded_at ? row.responded_at.toISOString() : null,
    cancelledAt: row.cancelled_at ? row.cancelled_at.toISOString() : null,
    cancelledByRole: row.cancelled_by_role,
    cancelReason: row.cancel_reason,
    createdByName: row.created_by_name,
    truckNumber: row.truck_number,
    trailerNumber: row.trailer_number,
    origin: row.origin,
    destination: row.destination,
    crossBorder: row.cross_border,
    scheduledPickup: row.scheduled_pickup_at.toISOString(),
    status: row.status,
    checkpoints,
    stages: computeStages(checkpoints),
    documents,
  };
}

/**
 * `db` = pool or a transaction client. orgId is ALWAYS required.
 * Optional filters: driverId, tripId, statuses, recentDays (hide old completed trips), createdBy (the dispatcher
 * who created it). recentFirst = newest pickup first (admin lists); limit = maximum rows (null = all).
 * includeCancelled = also return cancelled legs (dispatcher ride views). orderIds = only legs of these orders.
 */
async function fetchTrips(
  db,
  {
    orgId, driverId = null, tripId = null, statuses = null, recentDays = null, createdBy = null,
    recentFirst = false, limit = null, includeCancelled = false, orderIds = null,
  }
) {
  const { rows } = await db.query(TRIP_SQL, [
    orgId, driverId, tripId, statuses, recentDays, createdBy, recentFirst, limit, includeCancelled, orderIds,
  ]);
  return rows.map(toTrip);
}

const equipmentLabel = (ownTruck, ownTrailer) =>
  ownTruck && ownTrailer
    ? 'their own truck and trailer'
    : ownTruck
      ? 'their own truck (trailer not theirs)'
      : ownTrailer
        ? 'their own trailer (truck not theirs)'
        : 'equipment they do not own';


/**
 * Adds ONE leg to an order: finds the pay rate in force for the pickup date, copies it onto the leg, and creates the
 * organization's steps. Optional leg fields (email rides): probill, externalTripNumber, deliveryAppointmentAt,
 * itinerary (object), source ('manual' | 'email'), inboundEmailId. The leg starts as "pending" (waiting for the driver).
 */
async function insertLeg(client, { orgId, userId, orderId, driverId, truckId, trailerId, ownsTruck, ownsTrailer, leg }) {
  // Latest rate whose effective date is on/before the pickup date (in the org's timezone).
  const rate = (
    await client.query(
      `SELECT r.id, r.pay_type, r.pay_rate
         FROM driver_pay_rates r
        WHERE r.driver_id = $1 AND r.org_id = $2 AND r.own_truck = $3 AND r.own_trailer = $4
          AND r.effective_from <= ($5::timestamptz AT TIME ZONE
                (SELECT COALESCE(timezone, 'UTC') FROM organizations WHERE id = $2))::date
        ORDER BY r.effective_from DESC
        LIMIT 1`,
      [driverId, orgId, ownsTruck, ownsTrailer, leg.scheduledPickup]
    )
  ).rows[0];
  if (!rate) {
    throw new AppError(
      `No pay rate is set for this driver on ${equipmentLabel(ownsTruck, ownsTrailer)}. ` +
        `Add one under the driver's pay rates first.`,
      409,
      'NO_PAY_RATE'
    );
  }

  const inserted = await client.query(
    `INSERT INTO trips (org_id, order_id, direction, driver_id, truck_id, trailer_id, origin, destination, cross_border,
                        scheduled_pickup_at, driver_owns_truck, driver_owns_trailer,
                        pay_rate_id, pay_type, pay_rate, created_by,
                        source, probill, external_trip_number, delivery_appointment_at, itinerary, inbound_email_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22)
     RETURNING id`,
    [orgId, orderId, leg.direction, driverId, truckId, trailerId, leg.origin, leg.destination, leg.crossBorder,
     leg.scheduledPickup, ownsTruck, ownsTrailer, rate.id, rate.pay_type, rate.pay_rate, userId,
     leg.source || 'manual', leg.probill || null, leg.externalTripNumber || null, leg.deliveryAppointmentAt || null,
     leg.itinerary ? JSON.stringify(leg.itinerary) : null, leg.inboundEmailId || null]
  );
  const tripId = inserted.rows[0].id;

  const list = await stepsForTrip(client, orgId, leg.crossBorder); // the organization's own steps, in its order
  await client.query(
    `INSERT INTO trip_checkpoints (org_id, trip_id, seq, key, label)
     SELECT $1, $2, s, k, l FROM unnest($3::int[], $4::text[], $5::text[]) AS x(s, k, l)`,
    [orgId, tripId, list.map((_, i) => i + 1), list.map((c) => c.key), list.map((c) => c.label)]
  );
  return Number(tripId);
}

/** Checks the driver/truck/trailer belong to the org and are active; returns who owns the equipment. */
async function loadEquipment(client, { orgId, driverId, truckId, trailerId }) {
  const driver = (
    await client.query(`SELECT id FROM drivers WHERE id = $1 AND org_id = $2 AND employment_status = 'active'`, [driverId, orgId])
  ).rows[0];
  if (!driver) throw new AppError('Choose an active driver from your organization.', 400, 'INVALID_DRIVER');
  const truck = (
    await client.query(`SELECT id, owner_driver_id FROM trucks WHERE id = $1 AND org_id = $2 AND status = 'active'`, [truckId, orgId])
  ).rows[0];
  if (!truck) throw new AppError('Choose an active truck from your organization.', 400, 'INVALID_TRUCK');
  const trailer = (
    await client.query(`SELECT id, owner_driver_id FROM trailers WHERE id = $1 AND org_id = $2 AND status = 'active'`, [trailerId, orgId])
  ).rows[0];
  if (!trailer) throw new AppError('Choose an active trailer from your organization.', 400, 'INVALID_TRAILER');
  return {
    ownsTruck: truck.owner_driver_id != null && Number(truck.owner_driver_id) === driverId,
    ownsTrailer: trailer.owner_driver_id != null && Number(trailer.owner_driver_id) === driverId,
  };
}

/**
 * Dispatcher creates an ORDER: one driver + truck + trailer and one or two legs.
 * Validates that driver/truck/trailer belong to the org and are active, works out WHOSE equipment is being used,
 * finds the pay rate in force for that combination on each leg's pickup date, and COPIES it onto the leg
 * (so later rate/ownership changes never rewrite it). The driver must accept before any step is visible.
 *
 * input = { driverId, truckId, trailerId, legs: [{ direction, origin, destination, scheduledPickup, crossBorder, ...email fields }] }
 */
async function createOrder({ orgId, userId, input, client: outer = null }) {
  const { driverId, truckId, trailerId, legs } = input;

  // `client` = run inside the caller's transaction (the email service saves the order and its log row together).
  return (outer ? (fn) => fn(outer) : withTransaction)(async (client) => {
    const { ownsTruck, ownsTrailer } = await loadEquipment(client, { orgId, driverId, truckId, trailerId });

    const order = (
      await client.query(
        `INSERT INTO trip_orders (org_id, driver_id, truck_id, trailer_id, created_by) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
        [orgId, driverId, truckId, trailerId, userId]
      )
    ).rows[0];

    for (const leg of legs) {
      await insertLeg(client, { orgId, userId, orderId: order.id, driverId, truckId, trailerId, ownsTruck, ownsTrailer, leg });
    }

    return fetchTrips(client, { orgId, orderIds: [Number(order.id)], recentFirst: false });
  });
}


/**
 * Adds one more leg (a return ride, or the replacement of a cancelled one) to an EXISTING order of the same driver,
 * truck and trailer. The new leg waits for the driver's own Accept/Deny. Runs inside the caller's transaction.
 */
async function addLegToOrder({ client, orgId, userId, orderId, leg }) {
  const order = (
    await client.query(
      `SELECT id, driver_id, truck_id, trailer_id FROM trip_orders WHERE id = $1 AND org_id = $2 FOR UPDATE`,
      [orderId, orgId]
    )
  ).rows[0];
  if (!order) throw new AppError('Order not found.', 404, 'ORDER_NOT_FOUND');
  const driverId = Number(order.driver_id);
  const { ownsTruck, ownsTrailer } = await loadEquipment(client, {
    orgId, driverId, truckId: Number(order.truck_id), trailerId: Number(order.trailer_id),
  });
  const tripId = await insertLeg(client, {
    orgId, userId, orderId, driverId, truckId: Number(order.truck_id), trailerId: Number(order.trailer_id), ownsTruck, ownsTrailer, leg,
  });
  return (await fetchTrips(client, { orgId, tripId, includeCancelled: true }))[0];
}

module.exports = { addLegToOrder, fetchTrips, createOrder, insertLeg, loadEquipment };
