// [BACKEND · Express] src/Conntrollers/emailController.js
// HTTP layer for the Inbox and the email set-up. The same handlers serve two routers:
//   dispatcher  -> organization = the signed-in user's (req.ctx.orgId)
//   admin       -> organization = the one in the URL (/organizations/:orgId/...)
const { pipeline } = require('stream');
const inbox = require('../Services/inboxService');
const settings = require('../Services/emailSettingsService');
const { parseId } = require('../Utils/validate');
const { attachment } = require('./documentController');

const handler = (fn) => async (req, res, next) => {
  try {
    await fn(req, res);
  } catch (err) {
    next(err);
  }
};

/** `orgOf(req)` says which organization this request is about. */
function build(orgOf) {
  const id = (req) => parseId(req.params.emailId, 'email id');
  const actor = (req) => req.ctx.userId;
  return {
    list: handler(async (req, res) => {
      res.json(await inbox.listEmails({ orgId: orgOf(req), status: req.query.status ? String(req.query.status) : undefined, page: req.query.page }));
    }),
    count: handler(async (req, res) => {
      res.json({ attention: await inbox.countAttention({ orgId: orgOf(req) }) });
    }),
    get: handler(async (req, res) => {
      res.json({ email: await inbox.getEmail({ orgId: orgOf(req), id: id(req) }) });
    }),
    retry: handler(async (req, res) => {
      const b = req.body || {};
      res.json({ email: await inbox.retryEmail({ orgId: orgOf(req), id: id(req), userId: actor(req), standalone: b.standalone === true }) });
    }),
    approve: handler(async (req, res) => {
      res.json({ email: await inbox.retryEmail({ orgId: orgOf(req), id: id(req), userId: actor(req), approve: true }) });
    }),
    dismiss: handler(async (req, res) => {
      res.json({ email: await inbox.dismissEmail({ orgId: orgOf(req), id: id(req), userId: actor(req) }) });
    }),
    file: (kind) => async (req, res, next) => {
      try {
        const f = await inbox.openFile({ orgId: orgOf(req), id: id(req), kind });
        res.setHeader('Content-Type', f.contentType);
        res.setHeader('Content-Disposition', attachment(f.filename));
        res.setHeader('Cache-Control', 'private, no-store');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        pipeline(f.stream, res, (err) => { if (err && !res.headersSent) next(err); });
      } catch (err) {
        next(err);
      }
    },
    settings: handler(async (req, res) => { res.json(await settings.getSettings({ orgId: orgOf(req) })); }),
    updateAddress: handler(async (req, res) => { res.json(await settings.updateAddress({ orgId: orgOf(req), body: req.body })); }),
    addSender: handler(async (req, res) => { res.status(201).json(await settings.addSender({ orgId: orgOf(req), body: req.body })); }),
    removeSender: handler(async (req, res) => { res.json(await settings.removeSender({ orgId: orgOf(req), id: parseId(req.params.rowId, 'id') })); }),
    addDriverEmail: handler(async (req, res) => { res.status(201).json(await settings.addDriverEmail({ orgId: orgOf(req), body: req.body })); }),
    removeDriverEmail: handler(async (req, res) => { res.json(await settings.removeDriverEmail({ orgId: orgOf(req), id: parseId(req.params.rowId, 'id') })); }),
  };
}

const forDispatcher = build((req) => req.ctx.orgId);
const forAdmin = build((req) => parseId(req.params.orgId, 'organization id'));
const unmatchedController = handler(async (req, res) => { res.json({ items: await inbox.listUnmatched() }); });

module.exports = { forDispatcher, forAdmin, unmatchedController };
