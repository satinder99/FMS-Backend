// [BACKEND · Express] src/Services/orderService.js
// Orders and their legs:
//   driver  -> accept or deny what is waiting (each leg has its own answer; denying cancels only the waiting leg(s))
//   dispatcher -> the "Active rides" board, one ride's detail, cancelling ONE leg (outbound or inbound) on its own
// orgId always comes from the signed-in user (req.ctx), never from the request body.
const pool = require('../config/dbConfig');
const { AppError } = require('../Errors/errors');
const { withTransaction } = require('../Utils/dbHelpers');
const { fetchTrips } = require('./tripService');
const { getAccessState } = require('./editRequestService');

const REASON_MAX = 300;

function cleanReason(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || value.trim().length > REASON_MAX) {
    throw new AppError(`The reason can be at most ${REASON_MAX} characters.`, 400, 'INVALID_INPUT');
  }
  return value.trim() || null;
}

// ------------------------------------------------------------------ driver: accept / deny
// The answer belongs to each LEG. A brand-new order has its waiting legs answered together with one tap
// (no tripId); a return ride that is added or replaced later on an order is answered on its own (tripId).

/** Locks the order and the legs the driver may still answer (waiting, not cancelled). */
async function lockWaitingLegs(client, { orderId, orgId, driverId, tripId }) {
  const order = (
    await client.query(`SELECT id FROM trip_orders WHERE id = $1 AND org_id = $2 AND driver_id = $3 FOR UPDATE`, [orderId, orgId, driverId])
  ).rows[0];
  if (!order) throw new AppError('Ride not found.', 404, 'ORDER_NOT_FOUND');

  const legs = (
    await client.query(`SELECT id, status, response FROM trips WHERE order_id = $1 AND org_id = $2 ORDER BY id FOR UPDATE`, [orderId, orgId])
  ).rows;
  if (tripId != null && !legs.some((l) => Number(l.id) === tripId)) throw new AppError('Ride not found.', 404, 'TRIP_NOT_FOUND');

  const scope = tripId == null ? legs : legs.filter((l) => Number(l.id) === tripId);
  return {
    scope,
    waiting: scope.filter((l) => l.status === 'assigned' && l.response === 'pending'),
  };
}

async function acceptOrder({ orderId, orgId, driverId, tripId = null }) {
  return withTransaction(async (client) => {
    const { scope, waiting } = await lockWaitingLegs(client, { orderId, orgId, driverId, tripId });
    if (waiting.length === 0) {
      if (scope.some((l) => l.response === 'accepted' && l.status !== 'cancelled')) return { response: 'accepted', tripIds: [] }; // tapped twice
      if (scope.some((l) => l.response === 'denied')) throw new AppError('You already declined this ride.', 409, 'ALREADY_DENIED');
      throw new AppError('This ride was cancelled by your dispatcher.', 409, 'ORDER_CANCELLED');
    }
    const ids = waiting.map((l) => Number(l.id));
    await client.query(`UPDATE trips SET response = 'accepted', responded_at = now() WHERE id = ANY($1::bigint[])`, [ids]);
    return { response: 'accepted', tripIds: ids };
  });
}

async function denyOrder({ orderId, orgId, driverId, userId, reason, tripId = null }) {
  const why = cleanReason(reason);
  return withTransaction(async (client) => {
    const { scope, waiting } = await lockWaitingLegs(client, { orderId, orgId, driverId, tripId });
    if (waiting.length === 0) {
      if (scope.some((l) => l.response === 'denied')) return { response: 'denied', tripIds: [] }; // tapped twice
      if (scope.some((l) => l.response === 'accepted' && l.status !== 'cancelled')) {
        throw new AppError('You already accepted this ride. Ask your dispatcher to cancel it.', 409, 'ALREADY_ACCEPTED');
      }
      throw new AppError('This ride was cancelled by your dispatcher.', 409, 'ORDER_CANCELLED');
    }
    // Only the waiting leg(s) are cancelled: an accepted outbound stays when a return ride is declined.
    const ids = waiting.map((l) => Number(l.id));
    await client.query(
      `UPDATE trips
          SET response = 'denied', responded_at = now(), deny_reason = $3,
              status = 'cancelled', cancelled_at = now(), cancelled_by = $2, cancelled_by_role = 'driver',
              cancel_reason = COALESCE($3, 'Driver declined the ride')
        WHERE id = ANY($1::bigint[])`,
      [ids, userId, why]
    );
    return { response: 'denied', tripIds: ids };
  });
}

// ------------------------------------------------------------------ dispatcher: cancel one leg

async function cancelLeg({ tripId, orgId, userId, reason }) {
  const why = cleanReason(reason);
  return withTransaction(async (client) => {
    const trip = (
      await client.query(`SELECT id, status FROM trips WHERE id = $1 AND org_id = $2 FOR UPDATE`, [tripId, orgId])
    ).rows[0];
    if (!trip) throw new AppError('Ride not found.', 404, 'TRIP_NOT_FOUND');
    if (trip.status === 'completed') throw new AppError('A completed ride cannot be cancelled.', 409, 'TRIP_COMPLETED');
    if (trip.status === 'cancelled') throw new AppError('This ride is already cancelled.', 409, 'TRIP_CANCELLED');

    await client.query(
      `UPDATE trips
          SET status = 'cancelled', cancelled_at = now(), cancelled_by = $2, cancelled_by_role = 'dispatcher', cancel_reason = $3
        WHERE id = $1`,
      [tripId, userId, why]
    );
    // A leg cancelled mid-way stops the driver's clock now; the hours already worked still count.
    await client.query(`UPDATE work_sessions SET ended_at = now() WHERE trip_id = $1 AND ended_at IS NULL`, [tripId]);

    return (await fetchTrips(client, { orgId, tripId, includeCancelled: true }))[0];
  });
}

// ------------------------------------------------------------------ dispatcher: the board

/** Orders worth showing: any open leg, a decline in the last 7 days, or a leg finished/cancelled in the last 2 days. */
const BOARD_ORDERS_SQL = `
  SELECT o.id
    FROM trip_orders o
   WHERE o.org_id = $1
     AND (
          EXISTS (SELECT 1 FROM trips t WHERE t.order_id = o.id AND t.status IN ('assigned', 'in_progress'))
       OR EXISTS (SELECT 1 FROM trips t WHERE t.order_id = o.id AND t.response = 'denied' AND t.responded_at > now() - interval '7 days')
       OR EXISTS (SELECT 1 FROM trips t WHERE t.order_id = o.id AND t.updated_at > now() - interval '2 days')
     )
   ORDER BY o.id DESC
   LIMIT 100`;

/** green dot = moving, amber = waiting to start (or for the driver's answer), grey = nothing live */
function truckState(legs) {
  if (legs.some((t) => t.status === 'in_progress')) return 'moving';
  const assigned = legs.filter((t) => t.status === 'assigned');
  if (assigned.some((t) => t.acceptance === 'accepted')) return 'waiting';
  if (assigned.length) return 'awaiting_driver';
  return 'idle';
}

/** The leg shown for a direction: the live one, or (when none is live) the most recent one, e.g. a cancelled inbound. */
function legFor(legs, direction) {
  const mine = legs.filter((t) => t.direction === direction);
  return mine.find((t) => t.status !== 'cancelled') || mine.reduce((a, t) => (!a || t.id > a.id ? t : a), null);
}

/** Order-level answer for the board: derived from the legs shown (denied = every shown leg was declined). */
function orderResponse(shown) {
  const live = shown.filter((t) => t.status !== 'cancelled');
  if (live.length === 0) return shown.length && shown.every((t) => t.acceptance === 'denied') ? 'denied' : 'accepted';
  return live.some((t) => t.acceptance === 'pending') ? 'pending' : 'accepted';
}

function toBoardOrder(legs) {
  const first = legs[0];
  const outbound = legFor(legs, 'outbound');
  const inbound = legFor(legs, 'inbound');
  const shown = [outbound, inbound].filter(Boolean);
  const denied = shown.filter((t) => t.acceptance === 'denied').sort((a, b) => b.id - a.id)[0];
  return {
    orderId: first.orderId,
    reference: first.orderReference,
    response: orderResponse(shown),
    denyReason: denied ? denied.denyReason : null,
    respondedAt: denied ? denied.respondedAt : null,
    source: first.source,
    driver: { id: first.driverId, name: first.driverName, photoUrl: first.driverPhotoUrl },
    truckNumber: first.truckNumber,
    trailerNumber: first.trailerNumber,
    truckState: truckState(legs),
    outbound: outbound || null,
    inbound: inbound || null,
  };
}

async function listActiveRides({ orgId }) {
  const ids = (await pool.query(BOARD_ORDERS_SQL, [orgId])).rows.map((r) => Number(r.id));
  if (ids.length === 0) return [];
  const trips = await fetchTrips(pool, { orgId, orderIds: ids, includeCancelled: true });
  const byOrder = new Map();
  for (const t of trips) {
    if (!byOrder.has(t.orderId)) byOrder.set(t.orderId, []);
    byOrder.get(t.orderId).push(t);
  }
  // newest order first, as selected
  return ids.filter((id) => byOrder.has(id)).map((id) => toBoardOrder(byOrder.get(id)));
}

/** One ride (a leg) with every step, plus its sibling leg so the page can link between outbound and inbound. */
async function getRideDetail({ orgId, tripId }) {
  const trip = (await fetchTrips(pool, { orgId, tripId, includeCancelled: true }))[0];
  if (!trip) throw new AppError('Ride not found.', 404, 'TRIP_NOT_FOUND');
  const [legs, editAccess] = await Promise.all([
    fetchTrips(pool, { orgId, orderIds: [trip.orderId], includeCancelled: true }),
    getAccessState(orgId),
  ]);
  return {
    trip,
    legs: legs.map((t) => ({ id: t.id, direction: t.direction, status: t.status, reference: t.reference })),
    editAccess,
  };
}

module.exports = { acceptOrder, denyOrder, cancelLeg, listActiveRides, getRideDetail, truckState, toBoardOrder };
