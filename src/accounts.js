import { createHash } from "node:crypto";
import { ulid } from "ulid";

// Everything a user owns, by table. Notifications have no foreign key (they
// live in partitions that are dropped wholesale), so they are listed here
// rather than left to a cascade.
const OWNED = ["devices", "ingest_tokens", "subscriptions", "link_codes", "notifications"];

export async function createAnonymousUser(client, locale) {
  const sub = `anon:${ulid()}`;
  await client.query(
    "INSERT INTO users (sub, email, name, kind, locale) VALUES ($1, NULL, NULL, 'anonymous', $2)",
    [sub, locale]
  );
  return sub;
}

// Signing in with Google from an anonymous session keeps everything the
// anonymous account had: its links keep delivering, its devices stay
// registered, and nothing has to be set up twice. Runs inside the caller's
// transaction.
export async function adoptAnonymous(client, anonSub, googleSub) {
  for (const table of OWNED) {
    await client.query(`UPDATE ${table} SET user_sub = $2 WHERE user_sub = $1`, [anonSub, googleSub]);
  }
  // Two accounts may each hold a live subscription for the same subject at the
  // same source. Keep the older one; the source would otherwise deliver twice.
  await client.query(
    `UPDATE subscriptions s SET revoked_at = now()
      WHERE s.user_sub = $1 AND s.revoked_at IS NULL
        AND EXISTS (SELECT 1 FROM subscriptions o
                     WHERE o.user_sub = s.user_sub AND o.source_id = s.source_id
                       AND o.subject_hash = s.subject_hash AND o.revoked_at IS NULL
                       AND (o.created_at, o.id) < (s.created_at, s.id))`,
    [googleSub]
  );
  // Dedupe keys are per user and short-lived; merging them could collide on
  // the primary key for no benefit.
  await client.query("DELETE FROM dedupe WHERE user_sub = $1", [anonSub]);
  // A broadcast waiting for the anonymous account waits for the Google one,
  // unless that one has it already (the rest go with the anonymous account).
  await client.query(
    `UPDATE broadcast_recipients r SET user_sub = $2
      WHERE r.user_sub = $1
        AND NOT EXISTS (SELECT 1 FROM broadcast_recipients o WHERE o.broadcast_id = r.broadcast_id AND o.user_sub = $2)`,
    [anonSub, googleSub]
  );
  await client.query(
    "UPDATE users SET locale = COALESCE(users.locale, a.locale) FROM users a WHERE users.sub = $2 AND a.sub = $1",
    [anonSub, googleSub]
  );
  await client.query("DELETE FROM users WHERE sub = $1", [anonSub]);
}

export async function deleteAccount(client, sub) {
  // Pending deliveries would otherwise be leased and re-leased until their
  // partition is dropped, since their notification and device are gone.
  await client.query(
    `DELETE FROM deliveries WHERE state = 'pending'
        AND device_id IN (SELECT id FROM devices WHERE user_sub = $1)`,
    [sub]
  );
  await client.query("DELETE FROM notifications WHERE user_sub = $1", [sub]);
  await client.query("DELETE FROM dedupe WHERE user_sub = $1", [sub]);
  // The app's sessions outlive the account (they are the app's, signed and
  // lasting months): whatever Google ids they could name it by are remembered,
  // so they are refused rather than making it again (auth-session.js).
  const { rows } = await client.query("SELECT sub, google_sub, kind FROM users WHERE sub = $1", [sub]);
  const ids = rows[0]?.kind === "google" ? [rows[0].sub, rows[0].google_sub].filter(Boolean) : [];
  for (const id of new Set(ids)) {
    await client.query(
      `INSERT INTO deleted_accounts (google_sub_hash) VALUES ($1)
       ON CONFLICT (google_sub_hash) DO UPDATE SET deleted_at = now()`,
      [googleSubHash(id)]
    );
  }
  // Cascades to sessions, devices, tokens, subscriptions and link codes.
  await client.query("DELETE FROM users WHERE sub = $1", [sub]);
}

// Only to recognise an id seen again; nothing needs it back.
export function googleSubHash(googleSub) {
  return createHash("sha256").update(`google-sub:${googleSub}`).digest();
}
