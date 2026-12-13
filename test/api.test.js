import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { after, before, describe, it } from "node:test";
import {
  ADMIN_EMAIL,
  createDevice,
  createUser,
  decrypt,
  freshDatabase,
  openApns,
  openFcm,
  startApnsService,
  startApp,
  startFcmService,
  startGoogleService,
  startPushService,
  stopDatabase,
  waitFor,
} from "./harness.js";
import { adoptAnonymous } from "../src/accounts.js";
import { dropExpiredPartitions, ensurePartitions } from "../src/migrate.js";
import { sweep } from "../src/maintenance.js";

const APP_ORIGIN = "https://app.example.test";
const APP_HANDOFF = "ai.example.app://auth";
const GOOGLE_CLIENT = "test-client.apps.googleusercontent.com";

let pool;
let push;
let fcm;
let apns;
let apnsSandbox;
let google;
let app;
let admin;

const ELIEZER = {
  id: "eliezer",
  name: "Eliezer",
  name_he: "אליעזר",
  description: "Voice note transcripts",
  accent: "#1f6feb",
  link_methods: [
    {
      label: "WhatsApp",
      label_he: "וואטסאפ",
      url_template: "https://wa.me/972500000000?text=link%20{code}",
      text_template: "link {code}",
    },
    { label: "Telegram", url_template: "https://t.me/BenYehudaBot?start=link-{code}", text_template: "/link {code}" },
  ],
};

before(async () => {
  pool = await freshDatabase();
  push = await startPushService();
  fcm = await startFcmService();
  apns = await startApnsService();
  apnsSandbox = await startApnsService();
  google = await startGoogleService();
  app = await startApp({
    APP_GOOGLE_CLIENT_IDS: GOOGLE_CLIENT,
    GOOGLE_JWKS_URL: google.jwksUrl,
    APP_TOKEN_ISSUER: APP_ORIGIN,
    APP_TOKEN_JWKS_URL: google.jwksUrl,
    APP_ORIGINS: APP_ORIGIN,
    APP_HANDOFF_URLS: APP_HANDOFF,
    FCM_SERVICE_ACCOUNT: JSON.stringify(fcm.account),
    FCM_API_BASE: fcm.origin,
    APNS_KEY: apns.key,
    APNS_KEY_ID: apns.keyId,
    APNS_TEAM_ID: apns.teamId,
    APNS_HOST: apns.origin,
    APNS_SANDBOX_HOST: apnsSandbox.origin,
  });
  admin = await createUser(pool, { email: ADMIN_EMAIL });
});

after(async () => {
  await app?.stop();
  await push?.close();
  await fcm?.close();
  await apns?.close();
  await apnsSandbox?.close();
  await google?.close();
  await pool?.end();
  stopDatabase();
});

async function createSource(source = ELIEZER) {
  const res = await app.call("POST", "/api/admin/sources", { cookie: admin.cookie, body: source });
  assert.equal(res.status, 201, res.text);
  return res.json.key;
}

async function link(user, key, { subject = "972501234567", label = "WhatsApp +972…567" } = {}) {
  const minted = await app.call("POST", "/api/links", { cookie: user.cookie, body: { source_id: "eliezer" } });
  assert.equal(minted.status, 201, minted.text);
  const redeemed = await app.call("POST", "/api/source/v1/links", {
    bearer: key,
    origin: null,
    body: { code: minted.json.code, subject, label },
  });
  return { minted: minted.json, redeemed };
}

describe("accounts", () => {
  it("creates an anonymous account with a session cookie", async () => {
    const res = await app.call("POST", "/auth/anonymous", { body: { locale: "he" } });
    assert.equal(res.status, 201);
    const cookie = /__Host-notifier_sess=([^;]+)/.exec(res.headers.get("set-cookie"))[1];
    const me = await app.call("GET", "/api/me", { cookie });
    assert.equal(me.json.kind, "anonymous");
    assert.equal(me.json.locale, "he");
    assert.equal(me.json.email, null);
    assert.equal(me.json.is_admin, false);
  });

  it("refuses anonymous sign-up without a same-origin Origin", async () => {
    const res = await app.call("POST", "/auth/anonymous", { origin: "https://evil.example" });
    assert.equal(res.status, 403);
  });

  it("updates the locale and rejects unknown ones", async () => {
    const user = await createUser(pool);
    assert.equal((await app.call("PATCH", "/api/me", { cookie: user.cookie, body: { locale: "he" } })).status, 200);
    assert.equal((await app.call("PATCH", "/api/me", { cookie: user.cookie, body: { locale: "fr" } })).status, 400);
    assert.equal((await app.call("GET", "/api/me", { cookie: user.cookie })).json.locale, "he");
  });

  it("moves everything an anonymous account owns into the Google account", async () => {
    const anon = await createUser(pool, { kind: "anonymous", locale: "he" });
    const google = await createUser(pool, { email: "someone@example.com" });
    const device = await createDevice(pool, anon.sub, push);
    await pool.query(
      `INSERT INTO ingest_tokens (token_id, secret_hash, user_sub, name) VALUES ('tok123456789', '\\x00', $1, 'ci')`,
      [anon.sub]
    );
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await adoptAnonymous(client, anon.sub, google.sub);
      await client.query("COMMIT");
    } finally {
      client.release();
    }
    const { rows: devices } = await pool.query("SELECT user_sub FROM devices WHERE id = $1", [device.id]);
    assert.equal(devices[0].user_sub, google.sub);
    const { rows: tokens } = await pool.query("SELECT user_sub FROM ingest_tokens WHERE token_id = 'tok123456789'");
    assert.equal(tokens[0].user_sub, google.sub);
    const { rows: users } = await pool.query("SELECT sub, locale FROM users WHERE sub = ANY($1)", [[anon.sub, google.sub]]);
    assert.deepEqual(users, [{ sub: google.sub, locale: "he" }]);
  });

  it("deletes an account and everything in it", async () => {
    const user = await createUser(pool);
    await createDevice(pool, user.sub, push);
    const res = await app.call("DELETE", "/api/me", { cookie: user.cookie });
    assert.equal(res.status, 200);
    const { rowCount } = await pool.query("SELECT 1 FROM users WHERE sub = $1", [user.sub]);
    assert.equal(rowCount, 0);
    assert.equal((await app.call("GET", "/api/me", { cookie: user.cookie })).status, 401);
  });
});

describe("admin", () => {
  it("is closed to non-admins, including anonymous ones", async () => {
    const user = await createUser(pool, { email: "user@example.com" });
    const anon = await createUser(pool, { kind: "anonymous", email: ADMIN_EMAIL });
    assert.equal((await app.call("GET", "/api/admin/sources", { cookie: user.cookie })).status, 403);
    assert.equal((await app.call("GET", "/api/admin/sources", { cookie: anon.cookie })).status, 403);
    assert.equal((await app.call("GET", "/api/admin/sources")).status, 401);
  });

  it("creates a source, shows its key once, and rejects bad link methods", async () => {
    const key = await createSource();
    assert.match(key, /^nsrc_eliezer_[A-Za-z0-9_-]{43}$/);
    const list = await app.call("GET", "/api/admin/sources", { cookie: admin.cookie });
    assert.equal(list.json.sources[0].id, "eliezer");
    assert.equal(list.json.sources[0].key_hash, undefined);
    assert.ok(key.startsWith(list.json.sources[0].key_prefix));

    const bad = await app.call("POST", "/api/admin/sources", {
      cookie: admin.cookie,
      body: { id: "other", name: "Other", link_methods: [{ label: "X", text_template: "no code here" }] },
    });
    assert.equal(bad.status, 400);
    const dup = await app.call("POST", "/api/admin/sources", { cookie: admin.cookie, body: { id: "eliezer", name: "x" } });
    assert.equal(dup.status, 409);
  });

  it("accepts a PNG icon and serves it publicly with an ETag", async () => {
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32)]);
    const up = await app.call("PUT", "/api/admin/sources/eliezer/icon", {
      cookie: admin.cookie,
      raw: png,
      type: "image/png",
    });
    assert.equal(up.status, 200, up.text);
    const notPng = await app.call("PUT", "/api/admin/sources/eliezer/icon", {
      cookie: admin.cookie,
      raw: Buffer.from("<svg/>"),
      type: "image/png",
    });
    assert.equal(notPng.status, 400);
    const icon = await app.call("GET", "/api/sources/eliezer/icon.png", { origin: null });
    assert.equal(icon.status, 200);
    assert.equal(icon.headers.get("content-type"), "image/png");
    assert.ok(icon.headers.get("etag"));
  });

  it("rotating the key stops the old one immediately", async () => {
    const oldKey = await createSource({ id: "rotor", name: "Rotor" });
    const message = { subscription_id: "nope", body: "x" };
    // 410: authenticated, but there is no such subscription.
    assert.equal((await app.call("POST", "/api/source/v1/messages", { bearer: oldKey, origin: null, body: message })).status, 410);
    const rotated = await app.call("POST", "/api/admin/sources/rotor/key", { cookie: admin.cookie });
    assert.equal(rotated.status, 200);
    assert.equal((await app.call("POST", "/api/source/v1/messages", { bearer: oldKey, origin: null, body: message })).status, 401);
    assert.equal((await app.call("POST", "/api/source/v1/messages", { bearer: rotated.json.key, origin: null, body: message })).status, 410);
  });
});

describe("linking", () => {
  let key;
  before(async () => {
    const res = await app.call("POST", "/api/admin/sources/eliezer/key", { cookie: admin.cookie });
    key = res.json.key;
  });

  it("mints a code with filled-in link methods, and lists the catalogue", async () => {
    const user = await createUser(pool);
    const res = await app.call("POST", "/api/links", { cookie: user.cookie, body: { source_id: "eliezer" } });
    assert.equal(res.status, 201);
    assert.match(res.json.code, /^[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{5}$/);
    assert.equal(res.json.methods[0].url, `https://wa.me/972500000000?text=link%20${res.json.code}`);
    assert.equal(res.json.methods[0].text, `link ${res.json.code}`);
    const catalogue = await app.call("GET", "/api/sources", { cookie: user.cookie });
    assert.equal(catalogue.json.sources[0].name_he, "אליעזר");
    assert.ok(catalogue.json.sources[0].icon.startsWith("/api/sources/eliezer/icon.png"));
    assert.equal(catalogue.json.sources[0].methods[0].url_template, undefined);
  });

  it("redeems once, reports linked to the polling page, and is idempotent for the same subject", async () => {
    const user = await createUser(pool);
    const { minted, redeemed } = await link(user, key);
    assert.equal(redeemed.status, 201, redeemed.text);
    const poll = await app.call("GET", `/api/links/${minted.link_id}`, { cookie: user.cookie });
    assert.equal(poll.json.state, "linked");
    assert.equal(poll.json.subscription.label, "WhatsApp +972…567");

    const again = await app.call("POST", "/api/source/v1/links", {
      bearer: key,
      origin: null,
      body: { code: minted.code.toLowerCase().replace("-", " "), subject: "972501234567" },
    });
    assert.equal(again.status, 200);
    assert.equal(again.json.subscription_id, redeemed.json.subscription_id);

    const stolen = await app.call("POST", "/api/source/v1/links", {
      bearer: key,
      origin: null,
      body: { code: minted.code, subject: "someone-else" },
    });
    assert.equal(stolen.status, 409);
  });

  it("relinking the same subject reuses the live subscription", async () => {
    const user = await createUser(pool);
    const first = await link(user, key, { subject: "same" });
    const second = await link(user, key, { subject: "same" });
    assert.equal(second.redeemed.json.subscription_id, first.redeemed.json.subscription_id);
  });

  it("tells the page when an expired code was tried", async () => {
    const user = await createUser(pool);
    const minted = await app.call("POST", "/api/links", { cookie: user.cookie, body: { source_id: "eliezer" } });
    await pool.query("UPDATE link_codes SET expires_at = now() - interval '1 minute' WHERE id = $1", [
      minted.json.link_id,
    ]);
    const polledBefore = await app.call("GET", `/api/links/${minted.json.link_id}`, { cookie: user.cookie });
    assert.equal(polledBefore.json.state, "expired");
    const redeemed = await app.call("POST", "/api/source/v1/links", {
      bearer: key,
      origin: null,
      body: { code: minted.json.code, subject: "x" },
    });
    assert.equal(redeemed.status, 410);
    const polled = await app.call("GET", `/api/links/${minted.json.link_id}`, { cookie: user.cookie });
    assert.equal(polled.json.state, "expired_attempt");
  });

  it("treats unknown codes, and codes for another source, as unknown", async () => {
    const user = await createUser(pool);
    const other = await app.call("POST", "/api/admin/sources/rotor/key", { cookie: admin.cookie });
    const minted = await app.call("POST", "/api/links", { cookie: user.cookie, body: { source_id: "eliezer" } });
    const wrongSource = await app.call("POST", "/api/source/v1/links", {
      bearer: other.json.key,
      origin: null,
      body: { code: minted.json.code, subject: "x" },
    });
    assert.equal(wrongSource.status, 404);
    const unknown = await app.call("POST", "/api/source/v1/links", {
      bearer: key,
      origin: null,
      body: { code: "00000-00000", subject: "x" },
    });
    assert.equal(unknown.status, 404);
  });

  it("a newer code replaces the pending one", async () => {
    const user = await createUser(pool);
    const first = await app.call("POST", "/api/links", { cookie: user.cookie, body: { source_id: "eliezer" } });
    await app.call("POST", "/api/links", { cookie: user.cookie, body: { source_id: "eliezer" } });
    const redeemed = await app.call("POST", "/api/source/v1/links", {
      bearer: key,
      origin: null,
      body: { code: first.json.code, subject: "x" },
    });
    assert.equal(redeemed.status, 404);
  });
});

describe("source messages", () => {
  let key;
  before(async () => {
    const res = await app.call("POST", "/api/admin/sources/eliezer/key", { cookie: admin.cookie });
    key = res.json.key;
  });

  it("fans out to every device, with a preview in the push and the full text on ack", async () => {
    const user = await createUser(pool);
    const phone = await createDevice(pool, user.sub, push);
    const laptop = await createDevice(pool, user.sub, push);
    const { redeemed } = await link(user, key);
    const transcript = "שלום עולם. ".repeat(1200); // ~13 KB of UTF-8, far past one push

    const sent = await app.call("POST", "/api/source/v1/messages", {
      bearer: key,
      origin: null,
      body: {
        subscription_id: redeemed.json.subscription_id,
        body: transcript,
        subtitle: "תמלול הקלטה · 0:42",
        kind: "transcript",
        lang: "he",
        dedupe_key: "outbox:1:0",
      },
    });
    assert.equal(sent.status, 202, sent.text);
    assert.equal(sent.json.devices, 2);

    const pushes = await waitFor(
      () => {
        const mine = push.received.filter((p) => [phone.endpoint, laptop.endpoint].some((e) => e.endsWith(p.path)));
        return mine.length === 2 && mine;
      },
      { what: "two pushes" }
    );
    const forPhone = pushes.find((p) => phone.endpoint.endsWith(p.path));
    const payload = decrypt(forPhone, phone);
    assert.equal(payload.sid, "eliezer");
    assert.equal(payload.s, "Eliezer");
    assert.equal(payload.st, "תמלול הקלטה · 0:42");
    assert.equal(payload.l, "he");
    assert.equal(payload.x, 1);
    assert.ok(payload.b.endsWith("…"));
    assert.ok(!payload.b.includes("�"), "preview must not split a character");
    assert.ok(Buffer.byteLength(JSON.stringify(payload)) <= 3800);

    const acked = await app.call("POST", "/api/ack", {
      origin: null,
      body: { i: payload.i, d: payload.d, k: payload.k },
    });
    assert.equal(acked.status, 200);
    assert.equal(acked.json.first, true);
    assert.equal(acked.json.notification.body, transcript);
    assert.equal(acked.json.notification.source_id, "eliezer");

    const forged = await app.call("POST", "/api/ack", {
      origin: null,
      body: { i: payload.i, d: laptop.id, k: payload.k },
    });
    assert.equal(forged.status, 403);
  });

  it("deduplicates retries by dedupe_key", async () => {
    const user = await createUser(pool);
    const { redeemed } = await link(user, key);
    const body = { subscription_id: redeemed.json.subscription_id, body: "once", dedupe_key: "outbox:7:0" };
    const first = await app.call("POST", "/api/source/v1/messages", { bearer: key, origin: null, body });
    const second = await app.call("POST", "/api/source/v1/messages", { bearer: key, origin: null, body });
    assert.equal(second.json.duplicate, true);
    assert.equal(second.json.id, first.json.id);
  });

  it("answers 410 once the user unlinks, so the source can unbind", async () => {
    const user = await createUser(pool);
    const { redeemed } = await link(user, key);
    const id = redeemed.json.subscription_id;
    const sources = await app.call("GET", "/api/sources", { cookie: user.cookie });
    assert.equal(sources.json.subscriptions[0].id, id);
    assert.equal((await app.call("DELETE", `/api/subscriptions/${id}`, { cookie: user.cookie })).status, 200);
    const res = await app.call("POST", "/api/source/v1/messages", {
      bearer: key,
      origin: null,
      body: { subscription_id: id, body: "hello?" },
    });
    assert.equal(res.status, 410);
  });

  it("lets the source unlink", async () => {
    const user = await createUser(pool);
    const { redeemed } = await link(user, key, { subject: "leaver" });
    const id = redeemed.json.subscription_id;
    assert.equal((await app.call("DELETE", `/api/source/v1/subscriptions/${id}`, { bearer: key, origin: null })).status, 200);
    const sources = await app.call("GET", "/api/sources", { cookie: user.cookie });
    assert.equal(sources.json.subscriptions.length, 0);
  });

  it("limits each subscription to 30 a minute", async () => {
    const user = await createUser(pool);
    const { redeemed } = await link(user, key, { subject: "chatty" });
    const statuses = [];
    for (let i = 0; i < 31; i++) {
      const res = await app.call("POST", "/api/source/v1/messages", {
        bearer: key,
        origin: null,
        body: { subscription_id: redeemed.json.subscription_id, body: `n${i}` },
      });
      statuses.push(res.status);
      if (res.status === 429) assert.ok(Number(res.headers.get("retry-after")) > 0);
    }
    assert.equal(statuses.filter((s) => s === 202).length, 30);
    assert.equal(statuses.at(-1), 429);
  });

  it("syncs newer messages oldest first with ?after=", async () => {
    const user = await createUser(pool);
    const { redeemed } = await link(user, key, { subject: "sync" });
    const ids = [];
    for (const text of ["one", "two", "three"]) {
      const res = await app.call("POST", "/api/source/v1/messages", {
        bearer: key,
        origin: null,
        body: { subscription_id: redeemed.json.subscription_id, body: text },
      });
      ids.push(res.json.id);
    }
    const page = await app.call("GET", `/api/notifications?after=${ids[0]}`, { cookie: user.cookie });
    assert.deepEqual(
      page.json.notifications.map((n) => n.body),
      ["two", "three"]
    );
    assert.equal(page.json.notifications[0].source_id, "eliezer");
    const latest = await app.call("GET", "/api/notifications", { cookie: user.cookie });
    assert.equal(latest.json.notifications[0].body, "three");
  });
});

describe("the API as a service for other ivrit.ai apps", () => {
  it("answers preflights and credentialed requests from an allowed app origin only", async () => {
    const user = await createUser(pool);
    const pre = await fetch(`${app.origin}/api/devices`, {
      method: "OPTIONS",
      headers: { origin: APP_ORIGIN, "access-control-request-method": "POST", "access-control-request-headers": "content-type" },
    });
    assert.equal(pre.status, 204);
    assert.equal(pre.headers.get("access-control-allow-origin"), APP_ORIGIN);
    assert.equal(pre.headers.get("access-control-allow-credentials"), "true");

    const me = await app.call("GET", "/api/me", { cookie: user.cookie, origin: APP_ORIGIN });
    assert.equal(me.status, 200);
    assert.equal(me.headers.get("access-control-allow-origin"), APP_ORIGIN);
    const other = await app.call("GET", "/api/me", { cookie: user.cookie, origin: "https://evil.example" });
    assert.equal(other.headers.get("access-control-allow-origin"), null);
  });

  it("lets the app act for the signed-in user, and nobody else", async () => {
    const user = await createUser(pool);
    const fromApp = await app.call("POST", "/api/tokens", { cookie: user.cookie, origin: APP_ORIGIN, body: { name: "from-app" } });
    assert.equal(fromApp.status, 201);
    const fromElsewhere = await app.call("POST", "/api/tokens", {
      cookie: user.cookie,
      origin: "https://evil.example",
      body: { name: "nope" },
    });
    assert.equal(fromElsewhere.status, 403);
  });

  it("records which app a device belongs to", async () => {
    const user = await createUser(pool);
    const subscription = {
      endpoint: "https://fcm.googleapis.com/fcm/send/app-device-1",
      keys: { p256dh: "BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U", auth: "tBHItJI5svbpez7KI4CCXg" },
      label: "Chrome · Android",
    };
    const res = await app.call("POST", "/api/devices", { cookie: user.cookie, origin: APP_ORIGIN, body: { ...subscription, client: "app" } });
    assert.equal(res.status, 201, res.text);
    const list = await app.call("GET", "/api/devices", { cookie: user.cookie });
    assert.equal(list.json.devices[0].client, "app");
    const web = await app.call("POST", "/api/devices", {
      cookie: user.cookie,
      body: { ...subscription, endpoint: "https://fcm.googleapis.com/fcm/send/web-device-1", client: "anything-else" },
    });
    assert.equal(web.status, 201);
    const both = await app.call("GET", "/api/devices", { cookie: user.cookie });
    assert.deepEqual(both.json.devices.map((d) => d.client).sort(), ["app", "web"]);
  });

  it("sends sign-ins back only to this site or an allowed app", async () => {
    process.env.APP_ORIGINS = APP_ORIGIN;
    const { safeNext } = await import("../src/routes/auth.js");
    assert.equal(safeNext("/settings"), "/settings");
    assert.equal(safeNext(`${APP_ORIGIN}/inbox?x=1#m/2`), `${APP_ORIGIN}/inbox?x=1#m/2`);
    for (const bad of ["//evil.example/x", "/\\evil.example", "https://evil.example/", "javascript:alert(1)", "", null]) {
      assert.equal(safeNext(bad), null, String(bad));
    }
    const res = await app.call("GET", `/auth/complete?next=${encodeURIComponent(`${APP_ORIGIN}/`)}`);
    // No platform identity here, so it bounces to login, keeping the destination.
    assert.equal(res.status, 302);
    assert.ok(decodeURIComponent(res.headers.get("location")).includes(`next=${encodeURIComponent(`${APP_ORIGIN}/`)}`));
  });
});

describe("ivrit.ai's own source, messaging an account by email", () => {
  const IVRIT_APP = { id: "ivrit-app-server", name: "ivrit.ai", name_he: "ivrit.ai", link_methods: [] };
  let key;
  const send = (body, bearer = key) => app.call("POST", "/api/source/v1/accounts/messages", { bearer, origin: null, body });

  before(async () => {
    key = await createSource(IVRIT_APP);
  });

  it("is refused until an admin lets the source address accounts", async () => {
    await createUser(pool, { email: "first@example.com" });
    const refused = await send({ email: "first@example.com", title: "Transcript ready" });
    assert.equal(refused.status, 403, refused.text);
    assert.equal(refused.json.error, "source_cannot_address_accounts");
    const allowed = await app.call("PATCH", `/api/admin/sources/${IVRIT_APP.id}`, {
      cookie: admin.cookie,
      body: { addresses_accounts: true },
    });
    assert.equal(allowed.status, 200, allowed.text);
    assert.equal(allowed.json.source.addresses_accounts, true);
  });

  it("reaches the account's devices with no link, and is listed but not linkable", async () => {
    const user = await createUser(pool, { email: "Dana@Example.com" });
    const deviceKey = randomBytes(32);
    const token = `fcm-${randomBytes(24).toString("base64url")}`;
    await app.call("POST", "/api/devices", {
      cookie: user.cookie,
      origin: APP_ORIGIN,
      body: { transport: "fcm", token, key: deviceKey.toString("base64url") },
    });
    const before = fcm.received.length;
    const sent = await send({
      email: "dana@example.com",
      title: "Transcript ready",
      body: "meeting.m4a",
      url: `${APP_ORIGIN}/#t/abc`,
      kind: "transcript-ready",
      lang: "en",
    });
    assert.equal(sent.status, 202, sent.text);
    assert.equal(sent.json.devices, 1);
    const message = await waitFor(() => fcm.received.slice(before).find((m) => m.token === token), { what: "fcm send" });
    const payload = openFcm(message, deviceKey);
    assert.equal(payload.sid, IVRIT_APP.id);
    assert.equal(payload.s, "ivrit.ai");

    const catalog = await app.call("GET", "/api/sources", { cookie: user.cookie });
    const listed = catalog.json.sources.find((s) => s.id === IVRIT_APP.id);
    assert.equal(listed.linkable, false);
    assert.equal(catalog.json.sources.find((s) => s.id === "eliezer").linkable, true);
  });

  it("answers 404 for an address with no account, and keeps nothing", async () => {
    const res = await send({ email: "nobody@example.com", title: "Transcript ready" });
    assert.equal(res.status, 404);
    assert.equal(res.json.error, "no_such_account");
    assert.equal((await send({ title: "no address" })).json.field, "email");
  });

  it("deduplicates retries by dedupe_key", async () => {
    await createUser(pool, { email: "retry@example.com" });
    const body = { email: "retry@example.com", title: "Transcript ready", dedupe_key: "job-1" };
    const first = await send(body);
    const second = await send(body);
    assert.equal(first.status, 202);
    assert.equal(second.json.duplicate, true);
    assert.equal(second.json.id, first.json.id);
  });

  it("is not open to a linked source", async () => {
    const linkedKey = await createSource({ ...ELIEZER, id: "linked-only", name: "Linked only" });
    await createUser(pool, { email: "linked@example.com" });
    assert.equal((await send({ email: "linked@example.com", title: "hi" }, linkedKey)).status, 403);
  });
});

describe("the app on Android, through Firebase", () => {
  const register = (user, body) =>
    app.call("POST", "/api/devices", { cookie: user.cookie, origin: APP_ORIGIN, body: { transport: "fcm", ...body } });
  const fcmToken = () => `fcm-${randomBytes(24).toString("base64url")}`;

  it("sends sealed messages that only the device's own key opens", async () => {
    const user = await createUser(pool);
    const key = randomBytes(32);
    const token = fcmToken();
    const res = await register(user, { token, key: key.toString("base64url"), label: "ivrit.ai · Android" });
    assert.equal(res.status, 201, res.text);
    const list = await app.call("GET", "/api/devices", { cookie: user.cookie });
    assert.deepEqual(
      list.json.devices.map((d) => [d.client, d.transport]),
      [["app", "fcm"]]
    );

    const before = fcm.received.length;
    await app.call("POST", "/api/test", { cookie: user.cookie });
    const message = await waitFor(() => fcm.received.slice(before).find((m) => m.token === token), { what: "fcm send" });
    assert.equal(message.authorization, "Bearer test-access-token");
    assert.equal(message.android.priority, "HIGH");
    assert.deepEqual(Object.keys(message.data), ["p"]);
    const payload = openFcm(message, key);
    assert.ok(payload.t && !JSON.stringify(message).includes(payload.t), "nothing readable on the way");
    assert.equal(payload.d, res.json.id);

    // The ack works exactly as from a browser, and returns the full message.
    const ack = await app.call("POST", "/api/ack", { origin: null, body: { i: payload.i, d: payload.d, k: payload.k } });
    assert.equal(ack.json.first, true);
    assert.equal(ack.json.notification.id, payload.i);
  });

  it("keeps long messages within Firebase's limit, and forgets unregistered tokens", async () => {
    const user = await createUser(pool);
    const key = randomBytes(32);
    const token = fcmToken();
    await register(user, { token, key: key.toString("base64url") });
    const source = await createSource({ ...ELIEZER, id: "long", name: "Long" });
    const minted = await app.call("POST", "/api/links", { cookie: user.cookie, body: { source_id: "long" } });
    const linked = await app.call("POST", "/api/source/v1/links", {
      bearer: source, origin: null, body: { code: minted.json.code, subject: "long-subject" },
    });
    const before = fcm.received.length;
    await app.call("POST", "/api/source/v1/messages", {
      bearer: source, origin: null, body: { subscription_id: linked.json.subscription_id, body: "תמלול ארוך. ".repeat(800) },
    });
    const message = await waitFor(() => fcm.received.slice(before).find((m) => m.token === token), { what: "long send" });
    assert.ok(Buffer.byteLength(JSON.stringify(message.data)) <= 4096);
    assert.equal(openFcm(message, key).x, 1);

    fcm.respondWith((m) =>
      m.token === token
        ? { status: 404, body: { error: { status: "NOT_FOUND", details: [{ errorCode: "UNREGISTERED" }] } } }
        : { status: 200, body: {} }
    );
    try {
      await app.call("POST", "/api/test", { cookie: user.cookie });
      await waitFor(async () => !(await pool.query("SELECT 1 FROM devices WHERE user_sub = $1", [user.sub])).rowCount, {
        what: "device pruned",
      });
    } finally {
      fcm.respondWith(() => ({ status: 200, body: {} }));
    }
  });

  it("replaces a refreshed token, and refuses malformed registrations", async () => {
    const user = await createUser(pool);
    const key = randomBytes(32).toString("base64url");
    const first = fcmToken();
    await register(user, { token: first, key });
    const second = fcmToken();
    assert.equal((await register(user, { token: second, key, old_token: first })).status, 201);
    const { rows } = await pool.query("SELECT endpoint FROM devices WHERE user_sub = $1", [user.sub]);
    assert.deepEqual(rows.map((r) => r.endpoint), [second]);

    assert.equal((await register(user, { token: fcmToken(), key: "short" })).json.error, "bad_key");
    assert.equal((await register(user, { token: "x", key })).json.error, "bad_token");
    // Web push rotation cannot touch a Firebase device.
    const rotate = await app.call("POST", "/api/devices/rotate", {
      origin: null,
      body: { old_endpoint: second, subscription: { endpoint: `https://localhost:${push.port}/push/hijack`, keys: { p256dh: "x", auth: "y" } } },
    });
    assert.notEqual(rotate.json?.rotated, true);
  });
});

describe("the app on iPhone, through Apple", () => {
  const register = (user, body) =>
    app.call("POST", "/api/devices", { cookie: user.cookie, origin: APP_ORIGIN, body: { transport: "apns", ...body } });
  const apnsToken = () => randomBytes(32).toString("hex");
  const sendTo = async (service, user, token, what) => {
    const before = service.received.length;
    await app.call("POST", "/api/test", { cookie: user.cookie });
    return waitFor(() => service.received.slice(before).find((m) => m.token === token), { what });
  };

  it("sends alerts Apple cannot read, which only the device's own key opens", async () => {
    const user = await createUser(pool);
    const key = randomBytes(32);
    const token = apnsToken();
    const res = await register(user, { token, key: key.toString("base64url"), label: "ivrit.ai · iPhone" });
    assert.equal(res.status, 201, res.text);
    const list = await app.call("GET", "/api/devices", { cookie: user.cookie });
    assert.deepEqual(
      list.json.devices.map((d) => [d.client, d.transport]),
      [["app", "apns"]]
    );

    const message = await sendTo(apns, user, token, "apns send");
    assert.equal(message.path, `/3/device/${token}`);
    assert.equal(message.headers[":method"], "POST");
    assert.equal(message.headers["apns-topic"], "ai.ivrit");
    assert.equal(message.headers["apns-push-type"], "alert");
    assert.equal(message.headers["apns-priority"], "10");
    assert.ok(Number(message.headers["apns-expiration"]) > Date.now() / 1000 + 86400);
    const jwt = apns.verify(message.headers.authorization);
    assert.ok(jwt, "the provider token is signed with the key");
    assert.deepEqual(jwt.header, { alg: "ES256", kid: apns.keyId });
    assert.equal(jwt.claims.iss, apns.teamId);
    assert.ok(Math.abs(jwt.claims.iat - Date.now() / 1000) < 60);

    assert.deepEqual(Object.keys(message.body).sort(), ["aps", "p"]);
    assert.deepEqual(message.body.aps, {
      alert: { "title-loc-key": "PUSH_TITLE", "loc-key": "PUSH_BODY" },
      "mutable-content": 1,
      sound: "default",
    });
    const payload = openApns(message, key);
    assert.ok(payload.t && !JSON.stringify(message.body).includes(payload.t), "nothing readable on the way");
    assert.equal(payload.d, res.json.id);
    const ack = await app.call("POST", "/api/ack", { origin: null, body: { i: payload.i, d: payload.d, k: payload.k } });
    assert.equal(ack.json.first, true);

    // The provider token is reused, not made for every message.
    const again = await sendTo(apns, user, token, "second apns send");
    assert.equal(again.headers.authorization, message.headers.authorization);
  });

  it("reaches a development build through the sandbox", async () => {
    const user = await createUser(pool);
    const key = randomBytes(32);
    const token = apnsToken();
    const res = await register(user, { token, key: key.toString("base64url"), environment: "sandbox" });
    assert.equal(res.status, 201, res.text);
    const { rows } = await pool.query("SELECT endpoint FROM devices WHERE user_sub = $1", [user.sub]);
    assert.deepEqual(rows.map((r) => r.endpoint), [`sandbox:${token}`]);
    const message = await sendTo(apnsSandbox, user, token, "sandbox send");
    assert.equal(openApns(message, key).d, res.json.id);
    assert.ok(!apns.received.some((m) => m.token === token), "not through production");
  });

  it("keeps long messages within Apple's limit, and resends one too large as a stub", async () => {
    const user = await createUser(pool);
    const key = randomBytes(32);
    const token = apnsToken();
    await register(user, { token, key: key.toString("base64url") });
    const source = await createSource({ ...ELIEZER, id: "long-ios", name: "Long" });
    const minted = await app.call("POST", "/api/links", { cookie: user.cookie, body: { source_id: "long-ios" } });
    const linked = await app.call("POST", "/api/source/v1/links", {
      bearer: source, origin: null, body: { code: minted.json.code, subject: "long-ios-subject" },
    });
    const sendLong = () =>
      app.call("POST", "/api/source/v1/messages", {
        bearer: source, origin: null, body: { subscription_id: linked.json.subscription_id, body: "תמלול ארוך. ".repeat(800) },
      });
    let before = apns.received.length;
    await sendLong();
    const message = await waitFor(() => apns.received.slice(before).find((m) => m.token === token), { what: "long send" });
    assert.ok(Buffer.byteLength(JSON.stringify(message.body)) <= 4096);
    const long = openApns(message, key);
    assert.equal(long.x, 1);
    assert.ok(long.b);

    let refused = 0;
    apns.respondWith((m) => (m.token === token && !refused++ ? { status: 413, body: { reason: "PayloadTooLarge" } } : { status: 200 }));
    try {
      before = apns.received.length;
      await sendLong();
      const stub = await waitFor(() => apns.received.slice(before).filter((m) => m.token === token)[1], { what: "stub resend" });
      const opened = openApns(stub, key);
      assert.equal(opened.x, 1);
      assert.equal(opened.b, undefined);
    } finally {
      apns.respondWith(() => ({ status: 200 }));
    }
  });

  it("forgets a token Apple says is gone", async () => {
    const user = await createUser(pool);
    const token = apnsToken();
    await register(user, { token, key: randomBytes(32).toString("base64url") });
    apns.respondWith((m) => (m.token === token ? { status: 410, body: { reason: "Unregistered", timestamp: Date.now() } } : { status: 200 }));
    try {
      await app.call("POST", "/api/test", { cookie: user.cookie });
      await waitFor(async () => !(await pool.query("SELECT 1 FROM devices WHERE user_sub = $1", [user.sub])).rowCount, {
        what: "device pruned",
      });
    } finally {
      apns.respondWith(() => ({ status: 200 }));
    }
  });

  it("replaces a refreshed token, and refuses malformed registrations", async () => {
    const user = await createUser(pool);
    const key = randomBytes(32).toString("base64url");
    const first = apnsToken();
    await register(user, { token: first, key, environment: "sandbox" });
    const second = apnsToken();
    assert.equal((await register(user, { token: second, key, old_token: first, environment: "sandbox" })).status, 201);
    const { rows } = await pool.query("SELECT endpoint FROM devices WHERE user_sub = $1", [user.sub]);
    assert.deepEqual(rows.map((r) => r.endpoint), [`sandbox:${second}`]);

    assert.equal((await register(user, { token: apnsToken(), key: "short" })).json.error, "bad_key");
    assert.equal((await register(user, { token: "x", key })).json.error, "bad_token");
    assert.equal((await register(user, { token: apnsToken().toUpperCase(), key })).json.error, "bad_token");
    assert.equal((await register(user, { token: apnsToken(), key, environment: "staging" })).json.error, "bad_environment");
  });

  it("refuses iPhones where Apple is not configured", async () => {
    const bare = await startApp();
    try {
      const user = await createUser(pool);
      const res = await bare.call("POST", "/api/devices", {
        cookie: user.cookie, body: { transport: "apns", token: apnsToken(), key: randomBytes(32).toString("base64url") },
      });
      assert.equal(res.status, 503);
      assert.equal(res.json.error, "apns_unavailable");
      assert.equal((await bare.call("GET", "/api/config")).json.apns, false);
      assert.equal((await app.call("GET", "/api/config")).json.apns, true);
    } finally {
      await bare.stop();
    }
  });
});

describe("signing in to the app through the browser", () => {
  const challengeOf = (verifier) => createHash("sha256").update(verifier).digest("base64url");
  async function issue(user, verifier) {
    const code = randomBytes(32).toString("base64url");
    await pool.query(
      "INSERT INTO handoff_codes (code_hash, user_sub, challenge, expires_at) VALUES ($1, $2, $3, now() + interval '2 minutes')",
      [createHash("sha256").update(code).digest(), user.sub, challengeOf(verifier)]
    );
    return code;
  }
  const redeem = (body, cookie) => app.call("POST", "/auth/handoff", { origin: APP_ORIGIN, cookie, body });

  it("keeps the hand-off through the login bounce, for allowed apps only", async () => {
    const challenge = challengeOf(randomBytes(32).toString("base64url"));
    const ok = await app.call("GET", `/auth/complete?handoff=${encodeURIComponent(APP_HANDOFF)}&challenge=${challenge}`);
    const back = decodeURIComponent(new URL(ok.headers.get("location"), app.origin).searchParams.get("return_to"));
    assert.equal(new URL(back, app.origin).searchParams.get("handoff"), APP_HANDOFF);
    assert.equal(new URL(back, app.origin).searchParams.get("challenge"), challenge);

    const evil = await app.call("GET", `/auth/complete?handoff=${encodeURIComponent("evil.app://auth")}&challenge=${challenge}`);
    assert.ok(!decodeURIComponent(evil.headers.get("location")).includes("evil.app"));
  });

  it("signs the app in with the code and the right secret, once", async () => {
    const user = await createUser(pool, { email: "handoff@example.com" });
    const verifier = randomBytes(32).toString("base64url");

    const wrong = await issue(user, verifier);
    assert.equal((await redeem({ code: wrong, verifier: randomBytes(32).toString("base64url") })).status, 400);
    // A wrong secret spends the code.
    assert.equal((await redeem({ code: wrong, verifier })).status, 400);

    const code = await issue(user, verifier);
    const res = await redeem({ code, verifier });
    assert.equal(res.status, 200, res.text);
    assert.equal(res.headers.get("access-control-allow-origin"), APP_ORIGIN);
    const session = /__Host-notifier_sess=([^;]+)/.exec(res.headers.get("set-cookie"))[1];
    const me = await app.call("GET", "/api/me", { cookie: session });
    assert.equal(me.json.sub, user.sub);
    assert.equal((await redeem({ code, verifier })).status, 400);
  });

  it("turns the app's anonymous account into the signed-in one", async () => {
    const user = await createUser(pool, { email: "upgrade@example.com" });
    const anon = await createUser(pool, { kind: "anonymous" });
    const device = await createDevice(pool, anon.sub, push);
    const verifier = randomBytes(32).toString("base64url");
    const res = await redeem({ code: await issue(user, verifier), verifier }, anon.cookie);
    assert.equal(res.json.upgraded, true);
    const { rows } = await pool.query("SELECT user_sub FROM devices WHERE id = $1", [device.id]);
    assert.equal(rows[0].user_sub, user.sub);
  });

  it("refuses redemption from other sites", async () => {
    const res = await app.call("POST", "/auth/handoff", { origin: "https://evil.example", body: { code: "x", verifier: "y".repeat(43) } });
    assert.equal(res.status, 403);
  });
});

describe("the app signed in with Google itself", () => {
  const googleStandIn = { token: (opts) => google.token(opts) };
  const bearer = (opts) => ({ authorization: `Bearer ${google.token({ aud: GOOGLE_CLIENT, ...opts })}` });
  const as = (method, path, headers, body) =>
    fetch(app.origin + path, {
      method,
      headers: { ...headers, ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    }).then(async (r) => ({ status: r.status, json: await r.json().catch(() => null), headers: r.headers }));

  it("signs in a new Google account with its token alone, no cookie and no origin", async () => {
    const res = await as("GET", "/api/me", bearer({ sub: "google-new-1", email: "new1@example.com", name: "New One" }));
    assert.equal(res.status, 200);
    assert.equal(res.json.kind, "google");
    assert.equal(res.json.email, "new1@example.com");
    const device = await as("POST", "/api/devices", bearer({ sub: "google-new-1", email: "new1@example.com" }), {
      transport: "fcm", token: `fcm-${randomBytes(24).toString("base64url")}`, key: randomBytes(32).toString("base64url"),
    });
    assert.equal(device.status, 201, JSON.stringify(device.json));
  });

  it("finds the account this site's login made, by its verified email", async () => {
    const existing = await createUser(pool, { email: "Mixed.Case@example.com" });
    const res = await as("GET", "/api/me", bearer({ sub: "google-other-id", email: "mixed.case@example.com" }));
    assert.equal(res.json.sub, existing.sub);
    const { rows } = await pool.query("SELECT google_sub FROM users WHERE sub = $1", [existing.sub]);
    assert.equal(rows[0].google_sub, "google-other-id");
    // From then on by its Google id, whatever the address.
    const again = await as("GET", "/api/me", bearer({ sub: "google-other-id", email: "renamed@example.com" }));
    assert.equal(again.json.sub, existing.sub);
  });

  it("refuses tokens it should not trust", async () => {
    const forged = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
    for (const [what, opts] of [
      ["another app's", { aud: "someone-else" }],
      ["another issuer's", { iss: "https://evil.example" }],
      ["an expired", { ttl: -600 }],
      ["an unverified email's", { verified: false }],
      ["a forged", { key: forged }],
    ]) {
      const res = await as("GET", "/api/me", bearer({ sub: "google-x", email: "x@example.com", ...opts }));
      assert.equal(res.status, 401, what);
    }
  });

  it("lets the app link a source and run a test, from its own origin", async () => {
    const headers = { ...bearer({ sub: "google-linker", email: "linker@example.com" }), origin: APP_ORIGIN };
    await createSource({ ...ELIEZER, id: "bearer-src", name: "Bearer" });
    const minted = await as("POST", "/api/links", headers, { source_id: "bearer-src" });
    assert.equal(minted.status, 201, JSON.stringify(minted.json));
    assert.equal(minted.headers.get("access-control-allow-origin"), APP_ORIGIN);
    const pre = await fetch(`${app.origin}/api/links`, {
      method: "OPTIONS",
      headers: { origin: APP_ORIGIN, "access-control-request-method": "POST", "access-control-request-headers": "authorization,content-type" },
    });
    assert.match(pre.headers.get("access-control-allow-headers"), /authorization/);
  });

  it("accepts the app's own session for the same account, and not one meant for others", async () => {
    const google = await as("GET", "/api/me", bearer({ sub: "google-session", email: "session@example.com" }));
    const session = (opts) => ({ authorization: `Bearer ${googleStandIn.token({ iss: APP_ORIGIN, aud: "ivrit-app", sub: "google-session", email: "session@example.com", ...opts })}` });
    const viaSession = await as("GET", "/api/me", session({}));
    assert.equal(viaSession.status, 200);
    assert.equal(viaSession.json.sub, google.json.sub);
    assert.equal((await as("GET", "/api/me", session({ aud: "someone-else" }))).status, 401);
    assert.equal((await as("GET", "/api/me", session({ ttl: -600 }))).status, 401);
    assert.equal((await as("GET", "/api/me", session({ iss: "https://evil.example" }))).status, 401);
  });

  it("deletes the account, and the token no longer finds it", async () => {
    const headers = bearer({ sub: "google-leaver", email: "leaver@example.com" });
    const me = await as("GET", "/api/me", headers);
    assert.equal((await as("DELETE", "/api/me", headers)).status, 200);
    const { rowCount } = await pool.query("SELECT 1 FROM users WHERE sub = $1", [me.json.sub]);
    assert.equal(rowCount, 0);
  });

  it("does not bring a deleted account back for a session from before, renewed or not", async () => {
    const account = { iss: APP_ORIGIN, aud: "ivrit-app", sub: "google-gone", email: "gone@example.com" };
    const signedIn = Math.floor(Date.now() / 1000) - 3600;
    const session = (claims) => ({ authorization: `Bearer ${googleStandIn.token({ ...account, claims })}` });
    const phone = session({ auth_time: signedIn });
    assert.equal((await as("GET", "/api/me", phone)).status, 200);
    assert.equal((await as("DELETE", "/api/me", phone)).status, 200);

    // The same session on another device; renewed since (a new iat, the same
    // auth_time); and one from before auth_time was kept.
    const laptop = session({ auth_time: signedIn, iat: signedIn + 60 });
    for (const [what, headers] of [["the same", phone], ["another device's", laptop], ["a renewed", session({ auth_time: signedIn })], ["an older", session({})]]) {
      assert.equal((await as("GET", "/api/me", headers)).status, 401, what);
    }
    const { rowCount } = await pool.query("SELECT 1 FROM users WHERE google_sub = 'google-gone' OR sub = 'google-gone'");
    assert.equal(rowCount, 0);

    // Signing in with Google again makes a new account.
    await new Promise((r) => setTimeout(r, 1100));
    const again = await as("GET", "/api/me", session({ auth_time: Math.floor(Date.now() / 1000) }));
    assert.equal(again.status, 200);
    assert.equal(again.json.email, "gone@example.com");
  });
});

describe("test notification", () => {
  it("can be delayed, so the user can leave the app first, and the delay is capped", async () => {
    const user = await createUser(pool);
    await createDevice(pool, user.sub, push);
    const delayed = await app.call("POST", "/api/test", { cookie: user.cookie, body: { delay_seconds: 10 } });
    assert.equal(delayed.status, 202);
    assert.deepEqual(delayed.json, { devices: 1, delay_seconds: 10 });
    const { rows } = await pool.query(
      `SELECT d.next_attempt_at > now() + interval '5 seconds' AS later
         FROM deliveries d JOIN devices v ON v.id = d.device_id
        WHERE v.user_sub = $1`,
      [user.sub]
    );
    assert.equal(rows[0].later, true);
    const capped = await app.call("POST", "/api/test", { cookie: user.cookie, body: { delay_seconds: 999 } });
    assert.equal(capped.json.delay_seconds, 30);
    const now = await app.call("POST", "/api/test", { cookie: user.cookie });
    assert.equal(now.json.delay_seconds, 0);
  });
});

describe("link code stats", () => {
  it("counts how each code ended, for the admin page", async () => {
    const key = await createSource({ ...ELIEZER, id: "counted", name: "Counted" });
    const mint = (user) => app.call("POST", "/api/links", { cookie: user.cookie, body: { source_id: "counted" } });
    const redeem = (code, subject) =>
      app.call("POST", "/api/source/v1/links", { bearer: key, origin: null, body: { code, subject } });

    // Replaced by a newer code, which is then linked.
    const a = await createUser(pool);
    await mint(a);
    const linked = await mint(a);
    assert.equal((await redeem(linked.json.code, "a")).status, 201);
    // Sent after it expired.
    const b = await createUser(pool);
    const late = await mint(b);
    await pool.query("UPDATE link_codes SET expires_at = now() - interval '1 minute' WHERE id = $1", [late.json.link_id]);
    assert.equal((await redeem(late.json.code, "b")).status, 410);
    assert.equal((await redeem(late.json.code, "b")).status, 410); // counted once
    // Never sent at all; counted when the sweep deletes it.
    const c = await createUser(pool);
    const idle = await mint(c);
    await pool.query("UPDATE link_codes SET expires_at = now() - interval '2 hours' WHERE id = $1", [idle.json.link_id]);
    await sweep(pool);

    const res = await app.call("GET", "/api/admin/sources", { cookie: admin.cookie });
    const stats = res.json.sources.find((s) => s.id === "counted").link_stats;
    assert.deepEqual(
      { ...stats, since: undefined },
      { since: undefined, created: 4, linked: 1, tried_expired: 1, unused: 1, replaced: 1 }
    );
    assert.ok(stats.since);
  });

  it("counts linked users by the platform of their devices", async () => {
    const key = await createSource({ ...ELIEZER, id: "platforms", name: "Platforms" });
    const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15";
    const ANDROID = "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 Chrome/130.0 Mobile Safari/537.36";
    const MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15";
    const link = async (subject, ...agents) => {
      const user = await createUser(pool);
      for (const userAgent of agents) await createDevice(pool, user.sub, push, { userAgent });
      const minted = await app.call("POST", "/api/links", { cookie: user.cookie, body: { source_id: "platforms" } });
      const redeemed = await app.call("POST", "/api/source/v1/links", {
        bearer: key, origin: null, body: { code: minted.json.code, subject },
      });
      assert.equal(redeemed.status, 201);
      return redeemed.json.subscription_id;
    };

    await link("phone", IPHONE, IPHONE); // two iPhones, one user
    await link("both", IPHONE, MAC);
    await link("android", ANDROID);
    await link("bare");
    const gone = await link("gone", ANDROID);
    await app.call("DELETE", `/api/source/v1/subscriptions/${gone}`, { bearer: key, origin: null });

    const res = await app.call("GET", "/api/admin/sources", { cookie: admin.cookie });
    assert.deepEqual(res.json.sources.find((s) => s.id === "platforms").platforms, {
      iphone: 2, android: 1, other: 1, none: 1, app: 0,
    });
  });
});

describe("announcements, to Android users not in the app", () => {
  const ANDROID = "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/130.0 Mobile Safari/537.36";
  const WEBVIEW = "Mozilla/5.0 (Linux; Android 14; Pixel 8; wv) AppleWebKit/537.36 Chrome/130.0 Mobile Safari/537.36";
  const MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15";
  const KEY = "android-app-test";
  const text = (title) => ({ title, body: `${title} body` });
  const announcement = (extra = {}) => ({
    key: KEY,
    source_id: "announcer",
    url: "https://play.google.com/store/apps/details?id=ai.ivrit.app",
    he: text("he"),
    en: text("en"),
    anonymous: { he: text("anon he"), en: text("anon en") },
    ...extra,
  });
  const announce = (body, cookie = admin.cookie) => app.call("POST", "/api/admin/announcements", { cookie, body });
  const received = async (sub) =>
    (await pool.query("SELECT title, source_id, kind, lang, url FROM notifications WHERE user_sub = $1 AND kind = 'announcement'", [sub])).rows;
  const users = {};

  before(async () => {
    await createSource({ ...ELIEZER, id: "announcer", name: "ivrit.ai" });
    users.web = await createUser(pool);
    await createDevice(pool, users.web.sub, push, { userAgent: ANDROID });
    // Signed in from an Android browser once, notifications never allowed.
    users.signedIn = await createUser(pool, { locale: "en" });
    await pool.query("UPDATE sessions SET user_agent = $2 WHERE user_sub = $1", [users.signedIn.sub, ANDROID]);
    users.anonymous = await createUser(pool, { kind: "anonymous", locale: "he" });
    await createDevice(pool, users.anonymous.sub, push, { userAgent: ANDROID });
    // Already in the app: its Firebase device, beside the browser it came from.
    users.app = await createUser(pool);
    await createDevice(pool, users.app.sub, push, { userAgent: ANDROID });
    await app.call("POST", "/api/devices", {
      cookie: users.app.cookie,
      origin: APP_ORIGIN,
      body: { transport: "fcm", token: `fcm-${randomBytes(24).toString("base64url")}`, key: randomBytes(32).toString("base64url") },
    });
    users.desktop = await createUser(pool);
    await createDevice(pool, users.desktop.sub, push, { userAgent: MAC });
    users.webview = await createUser(pool);
    await pool.query("UPDATE sessions SET user_agent = $2 WHERE user_sub = $1", [users.webview.sub, WEBVIEW]);
  });

  it("is for admins only", async () => {
    const user = await createUser(pool);
    assert.equal((await app.call("GET", `/api/admin/announcements/audience?key=${KEY}`, { cookie: user.cookie })).status, 403);
    assert.equal((await announce(announcement(), user.cookie)).status, 403);
    assert.equal((await received(user.sub)).length, 0);
  });

  it("a dry run counts the audience and sends nothing", async () => {
    const audience = await app.call("GET", `/api/admin/announcements/audience?key=${KEY}`, { cookie: admin.cookie });
    assert.equal(audience.status, 200, audience.text);
    const dry = await announce(announcement({ dry_run: true }));
    assert.equal(dry.status, 200, dry.text);
    assert.equal(dry.json.dry_run, true);
    assert.equal(dry.json.source.name, "ivrit.ai");
    assert.equal(dry.json.messages.he.title, "he");
    assert.equal(dry.json.audience.total, audience.json.audience.total);
    assert.ok(dry.json.audience.total >= 3);
    assert.ok(dry.json.audience.inbox_only >= 1);
    assert.ok(dry.json.audience.anonymous >= 1);
    for (const user of Object.values(users)) assert.equal((await received(user.sub)).length, 0);
  });

  it("reaches Android users not in the app, each in their language, and no one else", async () => {
    const sent = await announce(announcement());
    assert.equal(sent.status, 200, sent.text);
    const [web] = await received(users.web.sub);
    assert.deepEqual(web, {
      title: "he", source_id: "announcer", kind: "announcement", lang: "he",
      url: "https://play.google.com/store/apps/details?id=ai.ivrit.app",
    });
    assert.equal((await received(users.signedIn.sub))[0].title, "en");
    assert.equal((await received(users.anonymous.sub))[0].title, "anon he");
    for (const who of ["app", "desktop", "webview"]) assert.equal((await received(users[who].sub)).length, 0, who);
    const { rows } = await pool.query(
      `SELECT count(*)::int AS n FROM deliveries d JOIN devices v ON v.id = d.device_id WHERE v.user_sub = $1`,
      [users.web.sub]
    );
    assert.equal(rows[0].n, 1);
  });

  it("sends once: pressed again, it reaches no one twice", async () => {
    const again = await announce(announcement());
    assert.equal(again.status, 200);
    assert.equal(again.json.sent, 0);
    assert.equal(again.json.audience.total, 0);
    assert.ok(again.json.audience.already_sent >= 3);
    assert.equal((await received(users.web.sub)).length, 1);
  });

  it("leaves accounts without Google out when they have no text of their own", async () => {
    const dry = await announce(announcement({ key: "no-anonymous-text", anonymous: undefined, dry_run: true }));
    assert.equal(dry.json.audience.anonymous, 0);
    assert.ok(dry.json.audience.skipped >= 1);
  });

  it("refuses what it cannot send", async () => {
    assert.equal((await announce(announcement({ key: "Bad Key" }))).json.field, "key");
    assert.equal((await announce(announcement({ url: "http://example.com" }))).json.field, "url");
    assert.equal((await announce(announcement({ he: { body: "no title" } }))).json.field, "he.title");
    assert.equal((await announce(announcement({ source_id: "nowhere" }))).json.field, "source_id");
  });
});

describe("retention", () => {
  it("drops partitions older than three days and keeps the rest", async () => {
    const client = await pool.connect();
    try {
      const now = new Date();
      await ensurePartitions(client, new Date(now.getTime() - 6 * 86_400_000));
      const dropped = await dropExpiredPartitions(client, now);
      const day = (n) => new Date(now.getTime() - n * 86_400_000).toISOString().slice(0, 10).replace(/-/g, "_");
      assert.ok(dropped.includes(`notifications_${day(4)}`));
      assert.ok(!dropped.includes(`notifications_${day(3)}`));
      assert.ok(!dropped.some((name) => name.endsWith(day(0))));
    } finally {
      client.release();
    }
  });
});

describe("broadcasts, to everyone with a device", () => {
  const text = (title, body = `${title} body`) => ({ title, body });
  const broadcast = (extra = {}) => ({ source_id: "broadcaster", url: "https://app.ivrit.ai/", he: text("שלום"), en: text("Hello"), ...extra });
  const send = (body, cookie = admin.cookie) => app.call("POST", "/api/admin/broadcasts", { cookie, body });
  const list = async () => (await app.call("GET", "/api/admin/broadcasts", { cookie: admin.cookie })).json;
  const appSession = () =>
    google.token({ iss: APP_ORIGIN, aud: "ivrit-app", sub: "google-broadcast", email: "broadcast@example.com" });
  const users = {};
  let first;

  before(async () => {
    await createSource({ ...ELIEZER, id: "broadcaster", name: "ivrit.ai" });
    users.he = await createUser(pool);
    users.heDevice = await createDevice(pool, users.he.sub, push);
    users.en = await createUser(pool, { locale: "en" });
    await createDevice(pool, users.en.sub, push);
    users.none = await createUser(pool);
    // The ivrit.ai app, signed in with its own session, its phone registered with Firebase.
    assert.equal((await app.call("GET", "/api/me", { bearer: appSession(), origin: null })).status, 200);
    const device = await app.call("POST", "/api/devices", {
      bearer: appSession(),
      origin: null,
      body: { transport: "fcm", token: `fcm-${randomBytes(24).toString("base64url")}`, key: randomBytes(32).toString("base64url") },
    });
    assert.equal(device.status, 201, device.text);
  });

  it("is for admins only", async () => {
    const user = await createUser(pool);
    assert.equal((await send(broadcast(), user.cookie)).status, 403);
    assert.equal((await app.call("GET", "/api/admin/broadcasts", { cookie: user.cookie })).status, 403);
  });

  it("refuses what it cannot send", async () => {
    assert.equal((await send(broadcast({ url: "http://example.com" }))).json.field, "url");
    assert.equal((await send(broadcast({ he: { body: "no title" } }))).json.field, "he.title");
    assert.equal((await send(broadcast({ en: text("Hello", "x".repeat(4001)) }))).json.field, "en.body");
    assert.equal((await send(broadcast({ source_id: "nowhere" }))).json.field, "source_id");
  });

  it("a dry run counts everyone with a device, and sends nothing", async () => {
    const dry = await send(broadcast({ dry_run: true }));
    assert.equal(dry.status, 200, dry.text);
    const { rows } = await pool.query("SELECT count(DISTINCT user_sub)::int AS n, count(*)::int AS d FROM devices");
    assert.deepEqual({ recipients: dry.json.recipients, devices: dry.json.devices }, { recipients: rows[0].n, devices: rows[0].d });
    assert.equal((await list()).length, 0);
  });

  it("reaches everyone with a device, each in their language, as a broadcast", async () => {
    const dry = await send(broadcast({ dry_run: true }));
    const sent = await send(broadcast());
    assert.equal(sent.status, 200, sent.text);
    assert.equal(sent.json.recipients, dry.json.recipients);
    assert.equal(sent.json.devices, dry.json.devices);
    first = sent.json.id;
    const got = async (sub) =>
      (await pool.query("SELECT title, body, kind, lang, url, source_id FROM notifications WHERE user_sub = $1 AND kind = 'broadcast'", [sub])).rows;
    assert.deepEqual(await got(users.he.sub), [
      { title: "שלום", body: "שלום body", kind: "broadcast", lang: "he", url: "https://app.ivrit.ai/", source_id: "broadcaster" },
    ]);
    assert.equal((await got(users.en.sub))[0].title, "Hello");
    assert.equal((await got(users.none.sub)).length, 0);
    const { rows } = await pool.query("SELECT devices FROM broadcast_recipients WHERE broadcast_id = $1 AND user_sub = $2", [first, users.he.sub]);
    assert.equal(rows[0].devices, 1);
    const [listed] = await list();
    assert.equal(listed.id, first);
    assert.equal(listed.created_by, ADMIN_EMAIL);
    assert.deepEqual(listed.he, text("שלום"));
    assert.equal(listed.recipients, sent.json.recipients);
    assert.equal(listed.received, 0);
    assert.equal(listed.read, 0);
    assert.ok(new Date(listed.expires_at) - new Date(listed.created_at) > 13.9 * 86_400_000);
  });

  it("counts as received once a device acks it", async () => {
    const pushed = await waitFor(() => push.received.find((p) => users.heDevice.endpoint.endsWith(p.path)), { what: "the broadcast's push" });
    const payload = decrypt(pushed, users.heDevice);
    assert.equal(payload.t, "שלום");
    const acked = await app.call("POST", "/api/ack", { origin: null, body: { i: payload.i, d: payload.d, k: payload.k } });
    assert.equal(acked.status, 200);
    assert.equal(acked.json.notification.kind, "broadcast");
    assert.equal((await list())[0].received, 1);
  });

  it("waits for the app until read, which it reports, with its own session", async () => {
    const pending = await app.call("GET", "/api/broadcasts/pending", { bearer: appSession(), origin: APP_ORIGIN });
    assert.equal(pending.status, 200, pending.text);
    assert.equal(pending.headers.get("access-control-allow-origin"), APP_ORIGIN);
    assert.deepEqual(
      pending.json.map(({ id, title, body, url, lang }) => ({ id, title, body, url, lang })),
      [{ id: first, title: "שלום", body: "שלום body", url: "https://app.ivrit.ai/", lang: "he" }]
    );
    // Fetched by the app: received, though nothing was acked.
    assert.equal((await list())[0].received, 2);
    assert.equal((await app.call("GET", "/api/broadcasts/pending", { bearer: appSession(), origin: null })).json.length, 1);
    const read = await app.call("POST", `/api/broadcasts/${first}/read`, { bearer: appSession(), origin: APP_ORIGIN });
    assert.equal(read.status, 204);
    assert.equal((await app.call("POST", `/api/broadcasts/${first}/read`, { bearer: appSession(), origin: null })).status, 204);
    assert.deepEqual((await app.call("GET", "/api/broadcasts/pending", { bearer: appSession(), origin: null })).json, []);
    const [listed] = await list();
    assert.deepEqual({ received: listed.received, read: listed.read }, { received: 2, read: 1 });
  });

  it("in English for those who chose it; not for whoever it was not sent to", async () => {
    const pending = await app.call("GET", "/api/broadcasts/pending", { cookie: users.en.cookie });
    assert.deepEqual(pending.json.map((b) => [b.title, b.lang]), [["Hello", "en"]]);
    assert.equal((await app.call("POST", `/api/broadcasts/${first}/read`, { cookie: users.none.cookie })).status, 404);
    assert.deepEqual((await app.call("GET", "/api/broadcasts/pending", { cookie: users.none.cookie })).json, []);
    assert.equal((await app.call("GET", "/api/broadcasts/pending")).status, 401);
  });

  it("stays in the language it was sent in, as its notification did, if the account's changes", async () => {
    await pool.query("UPDATE users SET locale = 'he' WHERE sub = $1", [users.en.sub]);
    try {
      const pending = await app.call("GET", "/api/broadcasts/pending", { cookie: users.en.cookie });
      assert.deepEqual(pending.json.map((b) => [b.title, b.lang]), [["Hello", "en"]]);
      const { rows } = await pool.query(
        "SELECT n.title FROM broadcast_recipients r JOIN notifications n ON n.id = r.notification_id WHERE r.user_sub = $1",
        [users.en.sub]
      );
      assert.deepEqual(rows.map((r) => r.title), ["Hello"]);
    } finally {
      await pool.query("UPDATE users SET locale = 'en' WHERE sub = $1", [users.en.sub]);
    }
  });

  it("follows an anonymous account into the Google account that adopts it", async () => {
    const anonymous = await createUser(pool, { kind: "anonymous" });
    await createDevice(pool, anonymous.sub, push);
    const sent = await send(broadcast({ he: text("לאורח") }));
    const google = await createUser(pool, { email: "adopter@example.com" });
    const client = await pool.connect();
    try {
      await adoptAnonymous(client, anonymous.sub, google.sub);
    } finally {
      client.release();
    }
    const pending = await app.call("GET", "/api/broadcasts/pending", { cookie: google.cookie });
    assert.ok(pending.json.some((b) => b.id === sent.json.id && b.title === "לאורח"));
  });

  it("stops waiting once it expires", async () => {
    const second = await send(broadcast({ he: text("שוב") }));
    const titles = async () => (await app.call("GET", "/api/broadcasts/pending", { cookie: users.he.cookie })).json.map((b) => b.title);
    assert.deepEqual((await titles()).slice(-1), ["שוב"]);
    await pool.query("UPDATE broadcasts SET expires_at = now() - interval '1 second' WHERE id = $1", [second.json.id]);
    assert.ok(!(await titles()).includes("שוב"));
    assert.ok((await titles()).includes("שלום"));
  });

  it("counts a link opened, once, as read too; only from a recipient", async () => {
    const counts = async () => {
      const b = (await list()).find((x) => x.id === first);
      return { received: b.received, read: b.read, clicked: b.clicked };
    };
    const before = await counts();
    const click = () => app.call("POST", `/api/broadcasts/${first}/click`, { cookie: users.en.cookie });
    assert.equal((await click()).status, 204);
    assert.equal((await click()).status, 204);
    assert.deepEqual(await counts(), { received: before.received, read: before.read + 1, clicked: before.clicked + 1 });
    assert.deepEqual((await app.call("GET", "/api/broadcasts/pending", { cookie: users.en.cookie })).json.map((b) => b.id).includes(first), false);
    assert.equal((await app.call("POST", `/api/broadcasts/${first}/click`, { cookie: users.none.cookie })).status, 404);
    const viaApp = await app.call("POST", `/api/broadcasts/${first}/click`, { bearer: appSession(), origin: APP_ORIGIN });
    assert.equal(viaApp.status, 204);
    assert.equal((await counts()).clicked, before.clicked + 2);
  });

  it("keeps who received it 13 months, then only its totals, with the broadcast", async () => {
    const make = async (days) => {
      const id = `old-${days}`;
      await pool.query(
        `INSERT INTO broadcasts (id, created_at, created_by, source_id, he_title, he_body, en_title, en_body, expires_at)
         VALUES ($1, now() - make_interval(days => $2), 'a@example.com', 'broadcaster', 't', '', 't', '', now())`,
        [id, days]
      );
      await pool.query(
        `INSERT INTO broadcast_recipients (broadcast_id, user_sub, notification_id, devices, received_at, read_at)
         VALUES ($1, $2, $3, 2, now() - make_interval(days => $4), NULL), ($1, $5, $6, 1, NULL, NULL)`,
        [id, users.he.sub, `n-${days}-a`, days, users.en.sub, `n-${days}-b`]
      );
      return id;
    };
    const old = await make(396);
    const kept = await make(394);
    await sweep(pool);
    const rows = async (id) => (await pool.query("SELECT 1 FROM broadcast_recipients WHERE broadcast_id = $1", [id])).rowCount;
    assert.equal(await rows(old), 0);
    assert.equal(await rows(kept), 2);
    const { rows: frozen } = await pool.query(
      "SELECT recipients_total, devices_total, received_total, read_total, clicked_total FROM broadcasts WHERE id = $1",
      [old]
    );
    assert.deepEqual(frozen[0], { recipients_total: 2, devices_total: 3, received_total: 1, read_total: 0, clicked_total: 0 });
    const detail = (await app.call("GET", `/api/admin/broadcasts/${old}`, { cookie: admin.cookie })).json;
    assert.deepEqual(
      { recipients: detail.recipients, devices: detail.devices, received: detail.received, read: detail.read, clicked: detail.clicked, days: detail.days },
      { recipients: 2, devices: 3, received: 1, read: 0, clicked: 0, days: [] }
    );
    assert.equal((await list()).find((b) => b.id === old).received, 1);
    const live = (await list()).find((b) => b.id === kept);
    assert.deepEqual({ recipients: live.recipients, devices: live.devices, received: live.received }, { recipients: 2, devices: 3, received: 1 });
    // Swept again: nothing changes.
    await sweep(pool);
    assert.equal((await list()).find((b) => b.id === old).recipients, 2);
  });

  it("tells day by day, in Israel, how many received, read and clicked it", async () => {
    const at = (daysAgo) => `(date_trunc('day', now() AT TIME ZONE 'Asia/Jerusalem') - make_interval(days => ${daysAgo}) + interval '12 hours') AT TIME ZONE 'Asia/Jerusalem'`;
    await pool.query(
      `INSERT INTO broadcasts (id, created_at, created_by, source_id, he_title, he_body, en_title, en_body, expires_at)
       VALUES ('history', ${at(3)}, 'a@example.com', 'broadcaster', 't', '', 't', '', now())`
    );
    await pool.query(
      `INSERT INTO broadcast_recipients (broadcast_id, user_sub, notification_id, received_at, read_at, clicked_at) VALUES
         ('history', $1, 'h-1', ${at(3)}, ${at(2)}, ${at(2)}),
         ('history', $2, 'h-2', ${at(1)}, NULL, NULL),
         ('history', $3, 'h-3', ${at(0)}, NULL, NULL)`,
      [users.he.sub, users.en.sub, users.none.sub]
    );
    const { rows: names } = await pool.query(
      `SELECT to_char((now() AT TIME ZONE 'Asia/Jerusalem')::date - n, 'YYYY-MM-DD') AS day FROM generate_series(3, 0, -1) AS n`
    );
    const detail = await app.call("GET", "/api/admin/broadcasts/history", { cookie: admin.cookie });
    assert.equal(detail.status, 200, detail.text);
    assert.deepEqual(detail.json.days, [
      { day: names[0].day, received: 1, read: 0, clicked: 0 },
      { day: names[1].day, received: 0, read: 1, clicked: 1 },
      { day: names[2].day, received: 1, read: 0, clicked: 0 },
      { day: names[3].day, received: 1, read: 0, clicked: 0 },
    ]);
    assert.deepEqual(
      { recipients: detail.json.recipients, received: detail.json.received, read: detail.json.read, clicked: detail.json.clicked, test: detail.json.test },
      { recipients: 3, received: 3, read: 1, clicked: 1, test: false }
    );
    assert.equal((await app.call("GET", "/api/admin/broadcasts/nothing", { cookie: admin.cookie })).status, 404);
    assert.equal((await app.call("GET", "/api/admin/broadcasts/history", { cookie: users.he.cookie })).status, 403);
  });

  it("finds the broadcast a notification of the account's was, read or not, expired or not", async () => {
    const ids = async (sub) =>
      (await pool.query("SELECT notification_id, received_at FROM broadcast_recipients WHERE broadcast_id = $1 AND user_sub = $2", [first, sub])).rows[0];
    const forUser = (id, auth) => app.call("GET", `/api/broadcasts/for/${encodeURIComponent(id)}`, auth);
    // Read already (the app session read it), and expired now.
    await pool.query("UPDATE broadcasts SET expires_at = now() - interval '1 second' WHERE id = $1", [first]);
    const { rows: mine } = await pool.query(
      "SELECT r.notification_id FROM broadcast_recipients r JOIN users u ON u.sub = r.user_sub WHERE r.broadcast_id = $1 AND u.email = 'broadcast@example.com'",
      [first]
    );
    const viaApp = await forUser(mine[0].notification_id, { bearer: appSession(), origin: APP_ORIGIN });
    assert.equal(viaApp.status, 200, viaApp.text);
    assert.equal(viaApp.headers.get("access-control-allow-origin"), APP_ORIGIN);
    assert.deepEqual(
      { id: viaApp.json.id, title: viaApp.json.title, lang: viaApp.json.lang, read: viaApp.json.read },
      { id: first, title: "שלום", lang: "he", read: true }
    );
    // Unread, and not yet received: received once asked for.
    const unread = await createUser(pool, { locale: "en" });
    await pool.query(
      "INSERT INTO broadcast_recipients (broadcast_id, user_sub, notification_id) VALUES ($1, $2, 'tapped-1')",
      [first, unread.sub]
    );
    const found = await forUser("tapped-1", { cookie: unread.cookie });
    assert.deepEqual(
      { title: found.json.title, body: found.json.body, url: found.json.url, lang: found.json.lang, read: found.json.read },
      { title: "Hello", body: "Hello body", url: "https://app.ivrit.ai/", lang: "en", read: false }
    );
    assert.ok((await ids(unread.sub)).received_at);
    // Another account's notification, or none at all.
    assert.equal((await forUser((await ids(users.he.sub)).notification_id, { cookie: unread.cookie })).status, 404);
    assert.equal((await forUser("no-such-notification", { cookie: unread.cookie })).status, 404);
    assert.equal((await forUser("tapped-1", {})).status, 401);
    await pool.query("UPDATE broadcasts SET expires_at = now() + interval '14 days' WHERE id = $1", [first]);
  });

  it("lists every broadcast, newest first", async () => {
    const all = await list();
    const { rows } = await pool.query("SELECT count(*)::int AS n FROM broadcasts");
    assert.equal(all.length, rows[0].n);
    for (let i = 1; i < all.length; i++) assert.ok(new Date(all[i - 1].created_at) >= new Date(all[i].created_at));
  });

  it("a test goes to the admin who sends it, alone, and is a broadcast in every other way", async () => {
    const dryNone = await send(broadcast({ test: true, dry_run: true }));
    assert.deepEqual(dryNone.json, { dry_run: true, test: true, recipients: 0, devices: 0 });
    await createDevice(pool, admin.sub, push);
    const dry = await send(broadcast({ test: true, dry_run: true }));
    assert.deepEqual(dry.json, { dry_run: true, test: true, recipients: 1, devices: 1 });
    const sent = await send(broadcast({ test: true, he: text("בדיקה") }));
    assert.equal(sent.status, 200, sent.text);
    assert.deepEqual({ test: sent.json.test, recipients: sent.json.recipients, devices: sent.json.devices }, { test: true, recipients: 1, devices: 1 });
    const { rows } = await pool.query("SELECT user_sub FROM broadcast_recipients WHERE broadcast_id = $1", [sent.json.id]);
    assert.deepEqual(rows.map((r) => r.user_sub), [admin.sub]);
    const [newest] = await list();
    assert.deepEqual({ id: newest.id, test: newest.test }, { id: sent.json.id, test: true });
    const pending = await app.call("GET", "/api/broadcasts/pending", { cookie: admin.cookie });
    assert.ok(pending.json.some((b) => b.id === sent.json.id && b.title === "בדיקה"));
    assert.equal((await app.call("POST", `/api/broadcasts/${sent.json.id}/click`, { cookie: admin.cookie })).status, 204);
    const detail = (await app.call("GET", `/api/admin/broadcasts/${sent.json.id}`, { cookie: admin.cookie })).json;
    assert.deepEqual({ received: detail.received, read: detail.read, clicked: detail.clicked }, { received: 1, read: 1, clicked: 1 });
    assert.equal(detail.days.length, 1);
    assert.deepEqual(
      { received: detail.days[0].received, read: detail.days[0].read, clicked: detail.days[0].clicked },
      { received: 1, read: 1, clicked: 1 }
    );
    assert.equal((await list()).find((b) => b.id === first).test, false);
  });
});
