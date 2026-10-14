// [BACKEND · Express] src/Services/orderService.js
// Orders and their legs:
//   driver  -> accept or deny an order (denying cancels every leg and tells the dispatcher)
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

async function lockOwnOrder(client, { orderId, orgId, driverId }) {
  const order = (
    await client.query(
      `SELECT id, response FROM trip_orders WHERE id = $1 AND org_id = $2 AND driver_id = $3 FOR UPDATE`,
      [orderId, orgId, driverId]
    )
  ).rows[0];
  if (!order) throw new AppError('Ride not found.', 404, 'ORDER_NOT_FOUND');
  return order;
}

async function hasLiveLeg(client, orderId) {
  const r = await client.query(`SELECT 1 FROM trips WHERE order_id = $1 AND status IN ('assigned', 'in_progress') LIMIT 1`, [orderId]);
  return !!r.rows[0];
}

async function acceptOrder({ orderId, orgId, driverId }) {
  return withTransaction(async (client) => {
    const order = await lockOwnOrder(client, { orderId, orgId, driverId });
    if (order.response === 'accepted') return { response: 'accepted' }; // tapped twice: same result
    if (order.response === 'denied') throw new AppError('You already declined this ride.', 409, 'ALREADY_DENIED');
    if (!(await hasLiveLeg(client, orderId))) throw new AppError('This ride was cancelled by your dispatcher.', 409, 'ORDER_CANCELLED');
    await client.query(`UPDATE trip_orders SET response = 'accepted', responded_at = now() WHERE id = $1`, [orderId]);
    return { response: 'accepted' };
  });
}

async function denyOrder({ orderId, orgId, driverId, userId, reason }) {
  const why = cleanReason(reason);
  return withTransaction(async (client) => {
    const order = await lockOwnOrder(client, { orderId, orgId, driverId });
    if (order.response === 'denied') return { response: 'denied' };
    if (order.response === 'accepted') {
      throw new AppError('You already accepted this ride. Ask your dispatcher to cancel it.', 409, 'ALREADY_ACCEPTED');
    }
    await client.query(
      `UPDATE trip_orders SET response = 'denied', responded_at = now(), deny_reason = $2 WHERE id = $1`,
      [orderId, why]
    );
    // Every leg that has not run is cancelled, so it leaves the driver's dashboard and the dispatcher sees why.
    await client.query(
      `UPDATE trips
          SET status = 'cancelled', cancelled_at = now(), cancelled_by = $2, cancelled_by_role = 'driver',
              cancel_reason = COALESCE($3, 'Driver declined the ride')
        WHERE order_id = $1 AND status = 'assigned'`,
      [orderId, userId, why]
    );
    return { response: 'denied' };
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
       OR (o.response = 'denied' AND o.responded_at > now() - interval '7 days')
       OR EXISTS (SELECT 1 FROM trips t WHERE t.order_id = o.id AND t.updated_at > now() - interval '2 days')
     )
   ORDER BY o.id DESC
   LIMIT 100`;

/** green dot = moving, amber = waiting to start (or for the driver's answer), grey = nothing live */
function truckState(legs, response) {
  if (legs.some((t) => t.status === 'in_progress')) return 'moving';
  if (legs.some((t) => t.status === 'assigned')) return response === 'accepted' ? 'waiting' : 'awaiting_driver';
  return 'idle';
}

function toBoardOrder(legs) {
  const first = legs[0];
  const byDirection = (d) => legs.find((t) => t.direction === d) || null;
  return {
    orderId: first.orderId,
    reference: first.orderReference,
    response: first.acceptance,
    denyReason: first.denyReason,
    respondedAt: first.respondedAt,
    driver: { id: first.driverId, name: first.driverName, photoUrl: first.driverPhotoUrl },
    truckNumber: first.truckNumber,
    trailerNumber: first.trailerNumber,
    truckState: truckState(legs, first.acceptance),
    outbound: byDirection('outbound'),
    inbound: byDirection('inbound'),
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
