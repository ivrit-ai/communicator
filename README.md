# Communicator

Messages from the services you use, as push notifications on your devices. Live at
https://communicator.ivrit.ai. Its first source is
[Eliezer](https://github.com/ivrit-ai/eliezer), ivrit.ai's transcription bot: a user links
their WhatsApp number once, and Eliezer's transcripts arrive here instead of in WhatsApp.

(The code calls itself `notifier` in places: that was its name before Communicator.)

## How it works

- **Accounts.** Sign in with Google (through the xhostd platform), or continue without an
  account; signing in with Google later adopts everything the anonymous account had.
- **Sources.** A service is registered by an admin (the Admin tab, for emails in
  `ADMIN_EMAILS`) and authenticates with its own key. A user links a source by taking a
  10-character code from the app to the source (for Eliezer: a prefilled WhatsApp message);
  the source redeems it for a subscription id and sends messages to that id. See
  `src/routes/source-api.js` for the API. A source of ivrit.ai's own (the app's server,
  flagged by an admin) may instead message an account by its Google email, with no link:
  `POST /api/source/v1/accounts/messages`.
- **Announcements.** The Admin tab also sends one message, as a chosen source, to everyone
  on Android who is not in the ivrit.ai app yet (an Android browser device or sign-in, and
  no device the app registered); a key makes each account get it once, ever
  (`/api/admin/announcements`).
- **Broadcasts.** An admin (from the ivrit.ai app's admin page, with its session) sends one
  message, as a chosen source, to everyone with a device, whatever the push service
  (`POST /api/admin/broadcasts`, Hebrew and English texts, an optional https link). The app
  shows it as a pop-up: it fetches what waits for its account (`GET /api/broadcasts/pending`,
  14 days), or the one whose notification was tapped, read or not
  (`GET /api/broadcasts/for/:notificationId`), and says when it was read (`POST /api/broadcasts/:id/read`) or a link in it was
  opened (`POST /api/broadcasts/:id/click`). Who received it (a device acked it, or the app
  fetched it), read it and clicked it is kept beyond the messages' three days, for 13 months,
  and counted for admins: every broadcast (`GET /api/admin/broadcasts`), and one day by day
  in Israel (`GET /api/admin/broadcasts/:id`). After 13 months only its totals stay, with the
  broadcast. A test broadcast (`test: true`) goes to the sending admin alone, to try it on
  their own devices.
- **Personal tokens.** "Scripts & API" tokens let your own scripts send you notifications
  with a single `POST /api/notify`.
- **Delivery.** Web Push (VAPID) to every registered device, from a separate sender process
  with retries. The ivrit.ai app's devices are reached through Firebase (Android) and Apple's
  push service (iPhone) instead, each message sealed with the device's own key so neither
  service can read it (`src/fcm.js`, `src/apns.js`). The server keeps messages for three days; each device keeps its own copy
  (IndexedDB), and the full text of a long message is fetched with the delivery ack.
- **UI.** Vanilla JS, no build step, in `public/`: Hebrew and English, light and dark.

## Running locally

Needs Node 18+ and Postgres.

```bash
npm ci
XHOST_HTTP_PORT=3000 \
DATABASE_URL=postgresql://postgres:dev@127.0.0.1:5432/notifier \
VAPID_PUBLIC_KEY=... VAPID_PRIVATE_KEY=... VAPID_SUBJECT=mailto:you@example.com \
ACK_SECRET=any-long-random-string \
EXPECTED_HOSTS=localhost \
ADMIN_EMAILS=you@example.com \
node server.js
```

Generate VAPID keys with `npx web-push generate-vapid-keys`. Optional:
`NOTIFY_RATE_PER_MINUTE` (per personal token, default 120) and `SENDER_CONCURRENCY`
(default 32).

The app's push services, each optional (without one, its devices cannot register):
`FCM_SERVICE_ACCOUNT` (the Firebase service account's JSON key) for Android; for iPhone,
`APNS_KEY` (the `.p8` key's contents), `APNS_KEY_ID`, `APNS_TEAM_ID` and `APNS_TOPIC` (the
app's bundle id, default `ai.ivrit`).

## Tests

```bash
npm test
```

Starts a throwaway Postgres in Docker (or uses `TEST_DATABASE_URL`), the real server, and a
local HTTPS push service that decrypts what the sender delivers, with stand-ins for Firebase
and Apple's push service.

## Deploying

Runs on xhostd as the app `notifier` (channel `prod`, deployed from `master`). The app's
source is this GitHub repo (`ivrit-ai/communicator`): push `master` here, then deploy that
commit to `prod`; the deploy pulls it from GitHub. Never push to the app's xhostd repo
directly. Icons are rendered from `assets/` with `scripts/build-icons.sh`.
