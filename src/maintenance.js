import { RETENTION_DAYS, dropExpiredPartitions, ensurePartitions } from "./migrate.js";
import { countLinkCodes } from "./link-stats.js";

const INTERVAL_MS = 60 * 60 * 1000;

// A device that has neither received a push nor had the app opened for this
// long is dead in every sense that matters. The common case — an endpoint the
// push service has retired — is already handled sooner by 404/410 pruning.
const DEVICE_IDLE_DAYS = 180;

// Old and new containers overlap during a deploy, and both would otherwise
// race on the same DDL. Whoever loses the lock simply skips this round.
const LOCK_ID = 9138;

// A revoked subscription is kept a while so its source keeps getting a clear
// 410 and unbinds, rather than a 410 that could equally mean "never existed".
const REVOKED_KEEP_DAYS = 30;

// The ivrit.ai app's sessions last 90 days from their last renewal, and the
// app renews none it has seen refused; a little more covers clock skew.
const DELETED_KEEP_DAYS = 100;

// Who received, read and clicked an admin's broadcast: 13 months, so a year can
// be set against the one before. Then only its totals stay, with the broadcast.
export const BROADCAST_KEEP_DAYS = 395;

export async function sweep(pool) {
  const client = await pool.connect();
  try {
    const { rows: lock } = await client.query("SELECT pg_try_advisory_lock($1) AS ok", [LOCK_ID]);
    if (!lock[0].ok) return null;

    try {
      const created = await ensurePartitions(client);
      const dropped = await dropExpiredPartitions(client);
      // Partitions go a whole day at a time, which would let the oldest
      // messages outlive the promise by up to a day. This trims the one
      // partition that straddles the line, so nothing stays past 3 days.
      const expired = await client.query(
        "DELETE FROM notifications WHERE created_at < now() - make_interval(days => $1)",
        [RETENTION_DAYS]
      );
      await client.query(
        "DELETE FROM deliveries WHERE created_at < now() - make_interval(days => $1)",
        [RETENTION_DAYS]
      );
      const dedupe = await client.query("DELETE FROM dedupe WHERE expires_at < now()");
      const sessions = await client.query("DELETE FROM sessions WHERE expires_at < now()");
      await client.query("DELETE FROM handoff_codes WHERE expires_at < now()");
      const devices = await client.query(
        `DELETE FROM devices WHERE last_seen_at < now() - make_interval(days => $1)`,
        [DEVICE_IDLE_DAYS]
      );
      // A code still "pending" here expired without anyone ever sending it; the
      // other outcomes were counted when they happened.
      const links = await client.query(
        "DELETE FROM link_codes WHERE expires_at < now() - interval '1 hour' RETURNING source_id, state"
      );
      const unused = new Map();
      for (const { source_id, state } of links.rows) {
        if (state === "pending") unused.set(source_id, (unused.get(source_id) ?? 0) + 1);
      }
      for (const [sourceId, n] of unused) await countLinkCodes(client, sourceId, "unused", n);
      const revoked = await client.query(
        "DELETE FROM subscriptions WHERE revoked_at < now() - make_interval(days => $1)",
        [REVOKED_KEEP_DAYS]
      );
      const deleted = await client.query(
        "DELETE FROM deleted_accounts WHERE deleted_at < now() - make_interval(days => $1)",
        [DELETED_KEEP_DAYS]
      );
      // Totals frozen and recipients deleted together, or neither: a broadcast
      // never shows counts its recipients no longer back, nor loses them.
      await client.query("BEGIN");
      let broadcasts;
      try {
        broadcasts = await client.query(
          `UPDATE broadcasts b SET
              recipients_total = (SELECT count(*) FROM broadcast_recipients r WHERE r.broadcast_id = b.id),
              devices_total = (SELECT coalesce(sum(r.devices), 0) FROM broadcast_recipients r WHERE r.broadcast_id = b.id),
              received_total = (SELECT count(r.received_at) FROM broadcast_recipients r WHERE r.broadcast_id = b.id),
              read_total = (SELECT count(r.read_at) FROM broadcast_recipients r WHERE r.broadcast_id = b.id),
              clicked_total = (SELECT count(r.clicked_at) FROM broadcast_recipients r WHERE r.broadcast_id = b.id)
            WHERE b.recipients_total IS NULL AND b.created_at < now() - make_interval(days => $1)`,
          [BROADCAST_KEEP_DAYS]
        );
        await client.query(
          `DELETE FROM broadcast_recipients r USING broadcasts b
            WHERE b.id = r.broadcast_id AND b.recipients_total IS NOT NULL`
        );
        await client.query("COMMIT");
      } catch (err) {
        await client.query("ROLLBACK");
        throw err;
      }
      // An anonymous account is its session: once the last one has expired or
      // been signed out, nobody can ever reach it again.
      const anonymous = await client.query(
        `DELETE FROM users u WHERE u.kind = 'anonymous'
            AND u.created_at < now() - interval '1 hour'
            AND NOT EXISTS (SELECT 1 FROM sessions s WHERE s.user_sub = u.sub)`
      );
      return {
        partitions_created: created.length,
        notifications_expired: expired.rowCount,
        link_codes_pruned: links.rowCount,
        subscriptions_pruned: revoked.rowCount,
        anonymous_reaped: anonymous.rowCount,
        deleted_accounts_pruned: deleted.rowCount,
        broadcasts_frozen: broadcasts.rowCount,
        partitions_dropped: dropped.length,
        dedupe_pruned: dedupe.rowCount,
        sessions_pruned: sessions.rowCount,
        devices_reaped: devices.rowCount,
      };
    } finally {
      await client.query("SELECT pg_advisory_unlock($1)", [LOCK_ID]);
    }
  } finally {
    client.release();
  }
}

// Lives in the web process rather than the sender: the sender is the hot path
// and a DROP TABLE taking an ACCESS EXCLUSIVE lock has no business sharing a
// process with the delivery loop.
export function startMaintenance(pool) {
  const run = async () => {
    const started = Date.now();
    try {
      const result = await sweep(pool);
      if (result) console.log(JSON.stringify({ msg: "maintenance", ms: Date.now() - started, ...result }));
    } catch (err) {
      // Never fatal. Partitions are created a week ahead precisely so that a
      // few failed sweeps degrade slowly instead of breaking ingest.
      console.error(JSON.stringify({ msg: "maintenance_failed", err: String(err) }));
    }
  };

  run();
  const timer = setInterval(run, INTERVAL_MS);
  timer.unref();
  return { stop: () => clearInterval(timer) };
}
