// [BACKEND · Express] src/Services/presenceService.js
// Who is online. Every dispatcher/driver screen sends a heartbeat about every 30 seconds; a person counts as
// online while their last heartbeat is less than ONLINE_WINDOW_SECONDS old (3 missed beats -> offline).
// Signing out removes the row at once. orgId/userId always come from req.ctx.
const pool = require('../config/dbConfig');
const { AppError } = require('../Errors/errors');

const ONLINE_WINDOW_SECONDS = 90;

/** Records "seen now" and returns the organization name + the dispatchers online in it. */
async function heartbeat({ userId, orgId }) {
  if (orgId == null) throw new AppError('This account has no organization.', 403, 'NO_ORG');

  await pool.query(
    `INSERT INTO user_presence (user_id, org_id, last_seen_at) VALUES ($1, $2, now())
     ON CONFLICT (user_id) DO UPDATE SET org_id = EXCLUDED.org_id, last_seen_at = now()`,
    [userId, orgId]
  );

  const [org, online] = await Promise.all([
    pool.query(`SELECT id, name FROM organizations WHERE id = $1`, [orgId]),
    pool.query(
      `SELECT ua.id, ua.first_name, ua.last_name
         FROM user_presence p
         JOIN user_accounts ua ON ua.id = p.user_id AND ua.org_id = p.org_id
         JOIN roles r ON r.id = ua.role_id
        WHERE p.org_id = $1 AND lower(r.name) = 'dispatcher' AND ua.status = 'active'
          AND p.last_seen_at > now() - make_interval(secs => $2::int)
        ORDER BY ua.first_name, ua.last_name, ua.id`,
      [orgId, ONLINE_WINDOW_SECONDS]
    ),
  ]);

  return {
    organization: org.rows[0] ? { id: Number(org.rows[0].id), name: org.rows[0].name } : null,
    onlineDispatchers: online.rows.map((r) => ({
      id: Number(r.id),
      firstName: r.first_name,
      lastName: r.last_name,
      isMe: Number(r.id) === userId,
    })),
  };
}

/** Called on sign-out so the person disappears from the row immediately. */
async function leave({ userId }) {
  await pool.query(`DELETE FROM user_presence WHERE user_id = $1`, [userId]);
}

module.exports = { heartbeat, leave, ONLINE_WINDOW_SECONDS };
