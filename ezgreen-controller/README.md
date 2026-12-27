# ezgreen-controller

Internal Controller/API service. It binds only to `127.0.0.1`; browsers and
mobile clients must use the website server instead.

Requires Node.js 24 or 25 and PostgreSQL. Copy `.env.example` to `.env`,
set the local database settings, and configure a random
`WEBSITE_SHARED_SECRET` of 32-256 printable ASCII characters without spaces.
For example, generate one locally with
`node -p "require('node:crypto').randomBytes(32).toString('base64url')"`.
Never commit the real secret.
The parser API URL defaults to `http://127.0.0.1:8782`; the parser command
API itself is not implemented yet.

Apply the parser's database migrations before using this controller. Migration
`012` renames active `developer` and `regular` roles to `ADMIN` and `USER`
without changing role IDs or assignments. It stops if the corresponding new
role already exists, so conflicting assignments can be reviewed before retrying.

```text
npm install
npm run dev
npm test
npm run typecheck
npm run build
npm start
```

`GET /health` is an unauthenticated liveness check, not a database or parser
readiness check. The trusted website server can call `GET /internal/me` with
`x-ezgreen-secret` and the authenticated `x-ezgreen-user-id`. The website
must discard those headers from incoming client requests and set them itself.
The controller reloads the user's role for every request. ADMIN and USER can
read and change their own temperature preference. The shared role check
supports restricting future operations to ADMIN. Google sign-in and
approved-account onboarding are not implemented yet.

`GET /internal/me/temperature-unit` returns the authenticated user's display
preference as `{ "unit": "F" }` or `{ "unit": "C" }`.
`PUT /internal/me/temperature-unit` changes that user's preference using the
same JSON shape and trusted headers. User IDs in the body are ignored. This
setting does not convert or change readings: temperatures remain Fahrenheit
in the boards, database, and Controller/API. The website and mobile app
perform display and input conversion.

`GET /internal/alerts/open` returns up to 50 open alerts in descending
insertion order as `{ "alerts": [...], "nextBefore": "..." }`. Request the
next page with `?before=<nextBefore>` until `nextBefore` is `null`. Both
ADMIN and USER require the trusted identity headers. This route reads
PostgreSQL and does not provide the database-outage emergency notice.

`GET /internal/alerts/history` pages through alert history and accepts
`from`, `to`, `plantId`, `zoneId`, and `deviceId` filters. UTC times use ISO
8601 with seconds and optional milliseconds; alert lifetimes must overlap
`[from, to)`. Use `recent=true` instead of `from` and `to` for the rolling
last seven days; the response includes that interval as `range`. The range is
recomputed on each request. This endpoint does not provide a Full History
snapshot.

`POST /internal/alerts/{id}/acknowledge` records the first acknowledgement
without closing the alert or clearing a board error. `GET` and `PUT` on
`/internal/me/notifications-enabled` read and change the signed-in user's
notification master switch. These routes require trusted identity headers.
Live refresh, category preferences, notification delivery, and board-error
clearing are not implemented. This service is not ready for production use.

Database integration tests are opt-in: set `RUN_DATABASE_INTEGRATION=1` and
run `npm test`. They use the parser's local `.env` settings, create a uniquely
named `_e2e` database, and drop only that database afterward. The configured
test administrator must be able to create databases and assign ownership.
