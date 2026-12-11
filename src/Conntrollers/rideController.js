// [BACKEND · Express] src/Conntrollers/rideController.js
// Orders and legs. Dispatcher: create an order, the active-rides board, one ride, cancel a leg.
// Driver: accept or deny an order. orgId / driverId always come from req.ctx / req.driver.
const dispatcherService = require('../Services/dispatcherService');
const orders = require('../Services/orderService');
const { parseId } = require('../Utils/validate');

const handler = (fn) => async (req, res, next) => {
  try {
    await fn(req, res);
  } catch (err) {
    next(err);
  }
};

// ---- dispatcher
const createOrderController = handler(async (req, res) => {
  const trips = await dispatcherService.createNewOrder({ orgId: req.ctx.orgId, userId: req.ctx.userId, body: req.body });
  res.status(201).json({ trips });
});

const listRidesController = handler(async (req, res) => {
  res.json({ orders: await orders.listActiveRides({ orgId: req.ctx.orgId }) });
});

const getRideController = handler(async (req, res) => {
  res.json(await orders.getRideDetail({ orgId: req.ctx.orgId, tripId: parseId(req.params.tripId, 'ride id') }));
});

const cancelLegController = handler(async (req, res) => {
  const trip = await orders.cancelLeg({
    orgId: req.ctx.orgId,
    userId: req.ctx.userId,
    tripId: parseId(req.params.tripId, 'ride id'),
    reason: req.body && req.body.reason,
  });
  res.json({ trip });
});

// ---- driver. Body { tripId } (optional) answers ONE leg, e.g. a return ride added later; without it every waiting leg is answered.
const optionalId = (body) => (body && body.tripId != null ? parseId(body.tripId, 'ride id') : null);
const acceptOrderController = handler(async (req, res) => {
  res.json(await orders.acceptOrder({ orgId: req.ctx.orgId, driverId: req.driver.id, orderId: parseId(req.params.orderId, 'order id'), tripId: optionalId(req.body) }));
});

const denyOrderController = handler(async (req, res) => {
  res.json(
    await orders.denyOrder({
      orgId: req.ctx.orgId,
      driverId: req.driver.id,
      userId: req.ctx.userId,
      orderId: parseId(req.params.orderId, 'order id'),
      reason: req.body && req.body.reason,
      tripId: optionalId(req.body),
    })
  );
});

module.exports = {
  createOrderController, listRidesController, getRideController, cancelLegController,
  acceptOrderController, denyOrderController,
};
