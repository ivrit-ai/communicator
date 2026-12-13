import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { createPool } from "./src/db.js";
import { migrate } from "./src/migrate.js";
import { authRoutes } from "./src/routes/auth.js";
import { tokenRoutes } from "./src/routes/tokens.js";
import { deviceRoutes } from "./src/routes/devices.js";
import { notifyRoutes } from "./src/routes/notify.js";
import { ackRoutes } from "./src/routes/ack.js";
import { notificationRoutes } from "./src/routes/notifications.js";
import { linkRoutes } from "./src/routes/links.js";
import { sourceApiRoutes } from "./src/routes/source-api.js";
import { adminRoutes } from "./src/routes/admin.js";
import { broadcastRoutes } from "./src/routes/broadcasts.js";
import { cors } from "./src/cors.js";
import { fcmConfigured } from "./src/fcm.js";
import { apnsConfigured } from "./src/apns.js";
import { superviseSender } from "./src/supervise.js";
import { startMaintenance } from "./src/maintenance.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, "public");

// --- env validation: fail fast and loud, never fall back to a default ---
function requireEnv(key) {
  const v = process.env[key];
  if (!v) {
    console.error(`FATAL: ${key} is not set`);
    process.exit(1);
  }
  return v;
}

const PORT = Number(requireEnv("XHOST_HTTP_PORT"));

// Container disk does not survive a redeploy, so these can never be generated
// at boot with a fallback: new keys would silently invalidate every existing
// push subscription, with no recovery short of asking every user to
// re-subscribe. Absent config must be a hard failure, not a regenerated key.
const VAPID_PUBLIC_KEY = requireEnv("VAPID_PUBLIC_KEY");
requireEnv("VAPID_PRIVATE_KEY");
requireEnv("VAPID_SUBJECT");
requireEnv("ACK_SECRET");
requireEnv("EXPECTED_HOSTS");

// Flipped once migrations have run. /api/* refuses to serve until then, so a
// slow migration degrades to a clear 503 instead of a failed health check.
let ready = false;
let sender = null;
let maintenance = null;

const pool = createPool("web");
// Migrations and the maintenance sweep hold session advisory locks; see db.js.
const sessionPool = createPool("session");

const app = express();
app.set("trust proxy", 1);
app.disable("x-powered-by");

// The service worker must never be cached, or a stale one keeps running
// indefinitely and users stop receiving pushes after a bad deploy.
app.use((req, res, next) => {
  if (req.path === "/sw.js") res.setHeader("Cache-Control", "no-cache");
  next();
});

app.use(
  express.static(PUBLIC_DIR, {
    etag: true,
    index: ["index.html"],
    maxAge: "1h",
  })
);

// Everything that can touch Postgres sits behind this. GET / deliberately does
// not, so a database blip never fails the health probe.
// Other ivrit.ai apps call the API from their own origin; see src/cors.js.
app.use(["/api", "/auth"], cors);

app.use(["/api", "/auth"], (req, res, next) => {
  if (!ready) return res.status(503).json({ status: "starting" });
  next();
});

app.get("/api/health", (req, res) => {
  res.json({ ok: true, uptime: process.uptime() });
});

app.get("/api/config", (req, res) => {
  res.json({ vapidPublicKey: VAPID_PUBLIC_KEY, fcm: fcmConfigured(), apns: apnsConfigured() });
});

// Before the general parser, which then leaves these bodies alone: sources send
// whole transcripts, and admins upload a rasterised logo.
app.use("/api/source", express.json({ limit: "128kb" }));
app.use("/api/admin", express.raw({ type: "image/png", limit: "256kb" }));
// A broadcast's texts, in two languages, can be longer than a request elsewhere.
app.use("/api/admin/broadcasts", express.json({ limit: "64kb" }));
app.use(express.json({ limit: "16kb" }));
app.use(authRoutes(pool));
app.use(sourceApiRoutes(pool));
app.use(linkRoutes(pool));
app.use(adminRoutes(pool));
app.use(tokenRoutes(pool));
app.use(deviceRoutes(pool));
app.use(notifyRoutes(pool));
app.use(ackRoutes(pool));
app.use(notificationRoutes(pool));
app.use(broadcastRoutes(pool));

app.use((err, req, res, next) => {
  console.error(JSON.stringify({ msg: "unhandled", path: req.path, err: String(err) }));
  res.status(500).json({ error: "internal" });
});

// Bind BEFORE touching Postgres. The platform probes GET / within 120s of
// boot; putting migrations ahead of listen() would put their duration on the
// health-check critical path and risk a restart loop we cannot shell into.
const server = app.listen(PORT, "0.0.0.0", async () => {
  console.log(JSON.stringify({ msg: "listening", port: PORT }));

  try {
    await boot();
    ready = true;
    const readyFile = process.env.XHOST_READY_FILE;
    if (readyFile && !existsSync(readyFile)) writeFileSync(readyFile, "");
    console.log(JSON.stringify({ msg: "ready" }));
  } catch (err) {
    console.error(JSON.stringify({ msg: "boot_failed", err: String(err) }));
    process.exit(1);
  }
});

async function boot() {
  await migrate(sessionPool);
  // Only after migrations, so the sender can never query a half-built schema.
  sender = superviseSender();
  maintenance = startMaintenance(sessionPool);
  probeEgress();
}

// Every delivery depends on reaching the push services, and a network policy
// that blocks them would otherwise only surface as failed sends much later.
// Logged, never awaited: this must not gate readiness.
function probeEgress() {
  const hosts = [
    "https://fcm.googleapis.com",
    "https://updates.push.services.mozilla.com",
    "https://web.push.apple.com",
  ];
  for (const url of hosts) {
    const started = Date.now();
    fetch(url, { method: "HEAD", signal: AbortSignal.timeout(5000) })
      .then((r) =>
        console.log(
          JSON.stringify({
            msg: "egress_ok",
            url,
            status: r.status,
            ms: Date.now() - started,
          })
        )
      )
      .catch((err) =>
        console.error(
          JSON.stringify({ msg: "egress_FAIL", url, err: String(err) })
        )
      );
  }
}

function shutdown(signal) {
  console.log(JSON.stringify({ msg: "shutdown", signal }));
  // Stop accepting, then let the sender drain. Anything it does not finish is
  // durable: the lease expires and the next container reclaims it.
  sender?.stop();
  maintenance?.stop();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 8000).unref();
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
