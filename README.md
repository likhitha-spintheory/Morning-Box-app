# Morning Box App

Customer web app **and backend API** for **Morning Box — Your Personal Breakfast Assistant**.
Visual design follows the **Style-2** screens, which implement MB-DSN-001 v1.0 (Morning Gold / Deep Espresso / Warm Ivory, DM Serif Display + Inter, pill CTAs, one primary action per screen).

## Run it

Requires Node 22.5+ (uses the built-in `node:sqlite`; no database server to install).

```bash
npm install
npm run dev        # API on :8787 (auto-restart) + web on http://localhost:5173 (proxies /api)
npm test           # API test suite (in-memory database)
npm run build      # build the web app into dist/
npm start          # production: API + built web app on http://localhost:8787
```

## Install on a phone

Morning Box is an installable Progressive Web App (PWA). Deploy it over HTTPS, open its URL in
your phone's browser, then choose **Install app** in Chrome/Android or **Share → Add to Home Screen**
in Safari/iOS. It opens from the home screen without browser controls. The app shell and previously
loaded static files are cached for startup offline; signing in, checking availability, and placing or
managing orders still need a connection to the API.

Data is stored in `data/morningbox.db` (override with `DB_FILE`). Other settings:
`PORT` (8787), `TZ` (defaults to Asia/Dubai — the 9:00 PM cutoff is Dubai time),
`WINDOW_CAPACITY` (boxes per delivery window per morning, default 120),
`OPS_KEY` (operations API key; `dev-ops-key` in development only — in production the operations API stays
disabled until a real key is set), `NODE_ENV=production` (hides the development OTP code and the demo status
endpoint, marks the session cookie Secure, sends HSTS), `TRUST_PROXY` (required in production, e.g. `1` behind Caddy, so
sign-in rate limits see the real client IP).
Settings can also go in a `.env` file beside `package.json` (git-ignored; the API reads it at start-up).

**Sign-in codes.** Customers sign in with a mobile number (code on WhatsApp) or an email (code by email);
`POST /api/auth/otp` and `/verify` take `{ mobile }` or `{ email }`.
- WhatsApp (Meta WhatsApp Cloud API, `server/whatsapp.js`): `WHATSAPP_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`,
  `WHATSAPP_TEMPLATE` (an approved *Authentication* template with a copy-code button, default `morningbox_login`),
  `WHATSAPP_TEMPLATE_LANG` (default `en`).
- Email (Resend, `server/mail.js`): `RESEND_API_KEY`, `EMAIL_FROM` (e.g. `Morning Box <login@send.morningbox.ae>`, on a
  domain verified in Resend). Also sends order confirmations when the order has an email.
- Without a provider, development shows the code on screen; production answers `whatsapp_unavailable` /
  `email_unavailable` instead of pretending a code was sent.

**Payments** (`server/payments.js`). Pay first, then create: the order (or a change that costs more) is kept as a
pending checkout, the customer pays on Stripe Checkout (card, Apple Pay, Google Pay), and the order is created when
the payment is confirmed — by the webhook or when the app returns to `#/pay/<id>`. If the order can no longer be
made by then (cutoff, capacity, price), the payment is refunded in full automatically. Cancellations, cheaper
changes and operations refunds are queued in `refunds` and sent to Stripe (retried every 10 minutes on failure).
Settings: `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` (webhook endpoint `<APP_URL>/api/payments/webhook`, events
`checkout.session.completed` and `checkout.session.expired`), `APP_URL`. Without a key, development pays instantly
(`demo_…` references); production refuses to start unless `PAYMENTS_DEMO=1` is set for a demo server.

Invoices: `MB_LEGAL_NAME`, `MB_TRN` (supplier TRN — the invoice is titled "Tax Invoice" only once this is set),
`MB_ADDRESS`, `VAT_RATE` (default `0.05`; prices are VAT-inclusive). Personal orders get the same receipt.
New Help & Support messages are emailed to `SUPPORT_NOTIFY_EMAIL` (e.g. info@morningbox.ae) and answered in the admin panel (Service → Support).
Help & legal: `MB_SUPPORT_EMAIL`, `MB_SUPPORT_PHONE`, `MB_SUPPORT_WHATSAPP`, `MB_SUPPORT_HOURS` (shown in Help when set),
`MB_TERMS_VERSION` (defaults to the legal pack's date; bump when the Terms or Privacy Policy change, customers re-accept).

**Legal (UAE legal pack, 2 Nov 2026).** One source, `src/legal/documents.js`: Terms of Service, Refunds, Cancellations &
Delivery Policy, Privacy Policy, Cookie & Device Storage Notice, and Allergen Information. They appear in the app
(`#/legal/<id>`, Help, Profile, home footer), as public pages on the app server (`/terms`, `/refunds`, `/privacy`,
`/cookies`, `/allergens`), and as static pages for morningbox.ae (`npm run legal:static` writes `coming-soon/<id>.html`).
The in-app consent texts (Part B) are used word for word: allergy & dietary consent before any such data is kept
(B1, recorded with version and time; withdrawal in Profile deletes the data, B6), optional offers opt-in at sign-up
(B2), terms acceptance at sign-in (B3), the allergy reminder at Review & Pay (B4) and the device storage banner (B5;
app analytics run only after "Accept all"). Every choice is kept in `consent_log` and included in "Download my data".
Operator and contacts: `MB_LEGAL_NAME` (default Studio Nest L.L.C-FZ), `MB_ADDRESS`, `MB_LICENCE_NO`, `MB_PRIVACY_EMAIL`,
`MB_DPO`, `MB_HOSTING_PROVIDER`. What was filled in or reworded for counsel to confirm: `docs/LEGAL-NOTES.md`.
The Internal Data Protection Policy (05) is for staff and partners only and is not published.

**Invoices.** The partner bakery is the seller (client feedback FLW-044): Admin → Bakeries → legal name, registered address
and TRN. Morning Box is shown as the platform and `MB_LEGAL_NAME` as platform operator, collecting payment as the
bakery's agent. A document is titled "Tax Invoice" only once every bakery on it is final and has a TRN.

**Delivery areas (FLW-023).** The Area chosen is checked against the address: a building that names a place in another
part of Dubai (e.g. "Azizi Riviera" with Area = DIFC) is refused with the client's message, on the Delivery step and
again on the server before payment (`src/domain/places.js`). With `GOOGLE_MAPS_SERVER_KEY` (Geocoding API, restricted to
the server's IP) the address is also geocoded and must fall inside an active area (boundaries in `places.js`).
Areas are switched on and off in Admin → Company.

Operations console: open `#/ops` and enter `OPS_KEY` — deliveries and status, bakery allocation, printable kitchen
prep list and box labels, support inbox, Loved it / Not for me feedback, exceptions, and closed days (public holidays).
Bakery View: open `#/bakery` with the bakery's own access code (issued in Admin) — its production plan, labels,
Confirm / Report an issue, In Preparation → Ready, delays and temporary conditions. The bakery also delivers its own
orders (there is no courier): it counts the boxes out for delivery, sees the drop-off point (never the customer's name
or email), records the handover point, and reports running late or a failed delivery.
Backups: `npm run backup` writes a consistent copy to `data/backups/` (keeps 14; `MB_BACKUP_DIR`, `MB_BACKUP_KEEP`).
Schedule it on the server, e.g. a daily cron for the `morningbox` user: `15 3 * * * cd /opt/morningbox/app && npm run backup`.
The full product review and roadmap is in `docs/IMPROVEMENTS.md`.

Sign-in: one code per number every 30 s and 5 per hour; 5 tries per code and 10 failed tries per hour per number;
sessions live in an httpOnly cookie and expire after 30 days unused. The server queues evening drink reminders
and order notifications in the `notifications` outbox (`GET /api/me/notifications`) for an SMS/email/push provider.
Original full-size images are kept in `design/originals/`; `public/assets` holds the optimised copies.

## Android app (APK)

The Android app is a Capacitor shell around the same web app, so every screen, the session and the API
behave as on the web. It adds: the phone's Back button (follows each screen's back arrow; leaves the app
from Today/Home), login kept after the app is closed, invoices saved and shared via the Android share
sheet, the Morning Box icon and splash, and ivory system bars.

Requirements: Android SDK (Android Studio) and JDK 21 (`JAVA_HOME`).

```bash
npm run apk                                              # debug APK → apk/morning-box-debug.apk (emulator, local server)
MB_APP_URL=https://your-domain npm run apk:release       # signed release → apk/morning-box-release.apk + .aab (Google Play)
```

Release signing comes from the environment only (no key in the project): `MB_KEYSTORE`, `MB_KEYSTORE_PASSWORD`,
`MB_KEY_ALIAS`, `MB_KEY_PASSWORD`; versions from `MB_VERSION_CODE` (+1 for every Play upload) and
`MB_VERSION_NAME`. Create the upload key once and keep it safe — Google Play needs the same key for every update:
`keytool -genkeypair -keystore morningbox-upload.jks -alias upload -keyalg RSA -keysize 2048 -validity 10000`.
Release builds require an `https://` app URL and have web debugging switched off. Google Play package name and iPhone bundle ID: `morningbox.app` (both permanent once uploaded); internal code namespace and Capacitor `appId`: `ae.morningbox.app`
(change it in `scripts/apk.mjs` before the first Play upload).

### Test release: a link and an APK for testers

1. Deploy (`npm ci && npm run build && npm start`) behind HTTPS at `https://dev.morningbox.ae` (see Domains), with:
   `NODE_ENV=production`, `APP_URL=<that URL>`, `OPS_KEY=<random, 24+ chars>`, `TRUST_PROXY=1` (behind a proxy),
   `RESEND_API_KEY` + `EMAIL_FROM` (email codes), `PAYMENTS_DEMO=1` until Stripe is connected (no real charges),
   `DB_FILE` on a persistent disk. Sign-in offers only what is configured: email now, mobile once
   `WHATSAPP_TOKEN` + `WHATSAPP_PHONE_NUMBER_ID` are set.
2. Build the APK against the same URL: `MB_APP_URL=https://dev.morningbox.ae npm run apk` →
   `apk/morning-box-debug.apk`. Testers install it by allowing "Install unknown apps" for their browser or files app.
3. Share the link and the APK. After a new deploy, open apps pick up the new version on their own (index.html is never
   cached; a screen that fails to load after an update reloads once). The APK only needs rebuilding when the
   URL, app icon or native settings change.

### Domains

- `https://morningbox.ae` (and `www`) serves the static **coming-soon page** in `coming-soon/` (no Node needed).
  Its `sw.js` replaces the app's service worker there, so browsers that opened the app on morningbox.ae before
  clear its cache and see the page.
- `https://dev.morningbox.ae` runs the app (`APP_URL=https://dev.morningbox.ae`) and is kept out of search
  results with an `X-Robots-Tag` header.

Caddy (`/etc/caddy/Caddyfile`; adjust the folder and the app's port):

```
morningbox.ae, www.morningbox.ae {
	root * /var/www/morningbox-coming-soon
	encode gzip
	file_server
	try_files {path} {path}.html /index.html
}

dev.morningbox.ae {
	encode gzip
	header X-Robots-Tag "noindex, nofollow"
	reverse_proxy 127.0.0.1:8787
}
```

## Backend API

| Area | Endpoints |
|---|---|
| Auth (MB-FLW-001 §7) | `POST /api/auth/otp` · `POST /api/auth/verify` · `POST /api/auth/logout` · `POST /api/auth/logout-all` · `POST /api/auth/change-mobile` · `POST /api/auth/change-email` |
| Me | `GET /api/me` · `PUT /api/me/profile` · `PUT /api/me/settings` · `GET /api/me/notifications` · `POST /api/me/notifications/read` · `DELETE /api/me` |
| Planning | `GET /api/availability?dates=…` · `POST /api/recommendations` |
| Personal orders | `GET/POST /api/orders` · `GET /api/orders/:id` · `PATCH /api/orders/:id/days/:date` · `POST …/cancel` · `POST …/feedback` · `POST …/issue` |
| Business (MB-B2B-001) | `POST /api/business/account` · `POST /api/business/quote` · `GET/POST /api/business/orders` · `PATCH …/days/:date` · `POST …/cancel` · `GET …/invoice` |
| Operations (`x-ops-key`) | `GET /api/ops/dashboard?date=` · `GET /api/ops/days?date=` · `POST /api/ops/allocate` · `POST /api/ops/days/:kind/:id/{bakery-state,handover,out,delivered,failed,late,remedy,reallocate}` · `GET/POST /api/ops/exceptions` · `GET /api/ops/report` · `/api/ops/admin/*` |
| Legal & privacy | `GET /terms` `/refunds` `/privacy` `/cookies` `/allergens` · `POST /api/consents` · `POST /api/address/check` · `GET /api/me/export` |

The server never trusts the browser: every order is re-run through the locked recommendation engine
(eligibility, allergens, swaps, add-ons), re-priced, checked against the 9:00 PM cutoff and delivery
capacity, and edits lock once a morning is in production. Business orders must have Total Boxes = Total People.
Bakery allocation is proximity-first with gluten-free handling eligibility; business orders use Single Bakery First
and split only when capacity requires it.

## What works

**Personal Breakfast** (MB-FLW-001 Part A)
Home → Morning Profile (Eating Style, Breakfast Preference, Dietary & Allergies) → Choose dates → Daily Context → Your Morning Box (deterministic recommendation, Swap within group, Size, Another option, optional extras on the same screen, safe No-Match) → Same as Previous Day / Different Morning → Weekly Summary → Sign-in with mobile + code, first name only for new numbers (registration only after value) → Delivery (same for all or per day, windows, capacity) → Review & Pay → Confirmation → Today (returning user: Plan, Use This Plan Again, Reorder) → My Orders → Tracking → Edit / Cancel before 9:00 PM cutoff → Loved it / Not for me → My Morning Profile.

**Business Breakfast** (MB-FLW-001 Part B, MB-B2B-001)
Number of people → Special Breakfast groups → Morning Box Mix or Choose Your Boxes (Model × Size × Quantity, volume discount) → Dates (same order or per day) → Business delivery → Business account → Review, tax invoice & pay → Confirmation → Manage order (Total Boxes = Total People validation, cancel a day) → Returning business user.

## Project structure

```
src/
  domain/          engine.js, library.js, recipes.js, standards.js — the locked
                   MB-REC / MB-PRO / MB-BOX logic from the MVP, used unchanged.
                   app.js — app helpers (dates, labels, pricing, tracking).
  state/store.jsx  Client state: draft plan before sign-in, cached session/orders (server is the source of truth).
  api.js           API client.
  components/ui.jsx  Shared design-system components and icon set.
  screens/         Home, personal/*, business/*
  styles.css       Design tokens and component styles (Style-2).
server/            Express API: auth, personal, business, ops; rules.js re-validates with the shared engine; db.js (SQLite schema).
tests/             API tests (node --test).
scripts/dev.mjs    Runs API + web together for development.
public/assets/     Approved logo and photography.
```

## Still to connect before launch

- **Provider accounts**: payments (Stripe), WhatsApp codes (Meta) and email (Resend) are built; add their keys to `.env` (see above) and test with real accounts.
- **Staff accounts**: the operations console and Bakery View are built; ops still signs in with one shared `OPS_KEY` (bakeries have their own codes). In development, "Demo: advance delivery status" on an order steps it through the stages.
- **Photo storage**: complaint and proof-of-delivery photos are small data URLs kept in SQLite; move them to file/object storage before scaling.
- **Prices**: indicative values from the MVP (`PRICE_LEVELS`, `SIZE_ADJUSTMENT`, `ADDON_PRICES`, `VOLUME_DISCOUNT` in `standards.js`). Final AED pricing is pending approval.
- **Partner bakeries**: seeded as placeholders (Partner Bakery A/B/C) until agreements are signed.
- **Special Breakfasts**: with the current approved library, some combinations (e.g. Gluten-Free, or Vegan + tree-nut allergy) have no safe breakfast; the app blocks them rather than weakening safety.
# morning-box
