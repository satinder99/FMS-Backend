// [BACKEND · Express] src/Router/presenceRoutes.js
// Dispatchers and drivers only (admins belong to no organization, so they have no "online now" row).
const express = require('express');
const { requireAuth } = require('../Middlewares/authMiddleware');
const { loadContext, requireCtxRole } = require('../Middlewares/fleetContext');
const c = require('../Conntrollers/presenceController');

const router = express.Router();
router.use(requireAuth, loadContext, requireCtxRole('dispatcher', 'driver'));

router.get('/', c.heartbeatController);        // heartbeat + { organization, onlineDispatchers }
router.delete('/', c.leaveController);          // sign-out: go offline now

module.exports = router;
