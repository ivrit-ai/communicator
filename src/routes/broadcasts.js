import { Router } from "express";
import { requireSameOrigin, requireSession } from "../auth-session.js";
import { broadcastLang } from "./admin.js";

// The app's side of an admin's broadcast (admin.js): the ones waiting for this
// account, which the app shows as a pop-up, and word that it was read, or that a
// link in it was opened. Fetching
// them counts as received too: whichever device asked has them now, push or not.
// What the app shows: the broadcast in the language its notification went in (the
// account's, when it was sent), so the pop-up and the inbox's copy agree.
function shown(b, lang) {
  return { id: b.id, title: b[`${lang}_title`], body: b[`${lang}_body`], url: b.url, lang, created_at: b.created_at };
}

export function broadcastRoutes(pool) {
  const router = Router();
  router.use("/api/broadcasts", requireSession(pool));

  // Not read yet and not expired, oldest first, each in the account's language.
  router.get("/api/broadcasts/pending", async (req, res, next) => {
    try {
      const { rows } = await pool.query(
        `UPDATE broadcast_recipients r SET received_at = coalesce(r.received_at, now())
           FROM broadcasts b
          WHERE b.id = r.broadcast_id AND r.user_sub = $1 AND r.read_at IS NULL AND b.expires_at > now()
          RETURNING b.id, b.created_at, b.url, b.he_title, b.he_body, b.en_title, b.en_body, r.lang`,
        [req.user.sub]
      );
      res.json(
        rows
          .sort((a, b) => a.created_at - b.created_at || (a.id < b.id ? -1 : 1))
          .map((b) => shown(b, b.lang ?? broadcastLang(req.user.locale)))
      );
    } catch (err) {
      next(err);
    }
  });

  // The broadcast a notification of this account's was (its notification
  // tapped), read or not, expired or not.
  router.get("/api/broadcasts/for/:notificationId", async (req, res, next) => {
    try {
      const { rows } = await pool.query(
        `UPDATE broadcast_recipients r SET received_at = coalesce(r.received_at, now())
           FROM broadcasts b
          WHERE b.id = r.broadcast_id AND r.user_sub = $1 AND r.notification_id = $2
          RETURNING b.id, b.created_at, b.url, b.he_title, b.he_body, b.en_title, b.en_body, r.read_at, r.lang`,
        [req.user.sub, req.params.notificationId]
      );
      if (!rows.length) return res.status(404).json({ error: "not_found" });
      res.json({ ...shown(rows[0], rows[0].lang ?? broadcastLang(req.user.locale)), read: rows[0].read_at !== null });
    } catch (err) {
      next(err);
    }
  });

  router.post("/api/broadcasts/:id/read", requireSameOrigin, async (req, res, next) => {
    try {
      const { rowCount } = await pool.query(
        `UPDATE broadcast_recipients
            SET read_at = coalesce(read_at, now()), received_at = coalesce(received_at, now())
          WHERE broadcast_id = $1 AND user_sub = $2`,
        [req.params.id, req.user.sub]
      );
      if (!rowCount) return res.status(404).json({ error: "not_found" });
      res.status(204).end();
    } catch (err) {
      next(err);
    }
  });

  // A link in it was opened: read too, whether or not it was closed first.
  router.post("/api/broadcasts/:id/click", requireSameOrigin, async (req, res, next) => {
    try {
      const { rowCount } = await pool.query(
        `UPDATE broadcast_recipients
            SET clicked_at = coalesce(clicked_at, now()), read_at = coalesce(read_at, now()),
                received_at = coalesce(received_at, now())
          WHERE broadcast_id = $1 AND user_sub = $2`,
        [req.params.id, req.user.sub]
      );
      if (!rowCount) return res.status(404).json({ error: "not_found" });
      res.status(204).end();
    } catch (err) {
      next(err);
    }
  });

  return router;
}
