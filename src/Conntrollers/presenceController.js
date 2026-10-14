// [BACKEND · Express] src/Conntrollers/presenceController.js — thin HTTP layer for the online-now row.
const presence = require('../Services/presenceService.js');

async function heartbeatController(req, res, next) {
  try {
    res.json(await presence.heartbeat({ userId: req.ctx.userId, orgId: req.ctx.orgId }));
  } catch (err) {
    next(err);
  }
}

async function leaveController(req, res, next) {
  try {
    await presence.leave({ userId: req.ctx.userId });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
}

module.exports = { heartbeatController, leaveController };
