# ezgreen-parser

Standalone daemon that owns the greenhouse Arduino serial ports, stores their
messages, and notifies the local Controller/API. It does not host WebSockets.

## Layout

```
src/
  main.ts                 entry point: builds the collector and handles shutdown
  collector.ts            port discovery loop + per-device parsing, emits readings/events
  serial/
    commands.ts           typed board-command formatter
    serialProtocol.ts     board-reply parser
    serialUsb.ts          SerialDevice: one open port + ReadlineParser
    devices.config.ts     which boards to open and at what baud
  sinks/
    sink.ts               ReadingSink interface (what the collector writes to)
    pgSink.ts             writes readings/events to Postgres
    consoleSink.ts        echoes to stdout when LOG_READINGS=1
  notifications/          loopback Controller/API notifications
  simulator/              loopback simulator and control API
  sun/
    sunTimes.ts           fills the sun_times table from api.sunrise-sunset.org once a day
scripts/
  serial-diag.mjs         raw-port diagnostic; run with the daemon stopped
  migrate.mjs             applies ordered sql/migrations files
  create-e2e-db.mjs       creates the separate E2E database if it is missing
  seed-dev-data.mjs       fills the dev database with fake readings (npm run db:seed)
```

## Running

```
npm install
npm run dev            # tsx watch
npm run build && npm start
npm test               # run unit tests; database tests are opt-in
npm run test:watch     # rerun tests while developing
```

Unit tests live in `test/unit`; integration tests belong in `test/integration`.

## Database setup

Set `PGHOST`, `PGPORT`, `PGDB`, `PGUSER`, and `PGPASS` in `.env`, then run
`npm run db:migrate`. Migrations run in order inside a transaction, and applied
versions are recorded in `schema_migrations`. The initial migration preserves
existing rows and adds missing columns to the existing `device_errors` table.
The old `npm run db:schema` command runs the same migrations.

To create a separate local test database, set `E2E_DB_NAME=ezgreen_e2e` in
`.env` and run `npm run db:e2e:create`. The name must end in `_e2e` and must
differ from `PGDB`. If the parser's PostgreSQL role cannot create databases,
set `E2E_ADMIN_USER` and `E2E_ADMIN_PASSWORD` in `.env` to a local role that
can create databases and assign ownership to `PGUSER`. Never commit `.env`.
The create command leaves an existing test database untouched. Run
`npm run db:e2e:reset` to **erase the test database's public schema**, apply
the migrations, and load fixed simulator fixtures. The reset refuses a name
without the `_e2e` suffix or one matching `PGDB`. It is transactional: a
failed migration or seed rolls the reset back. Never put real data in that
test database.

Alternatively, copy `.env.e2e.example` to `.env.e2e`, edit it locally, and run
`node --env-file=.env.e2e scripts/reset-e2e-db.mjs`. The normal `.env` is not
overwritten. The seeded simulator addresses are documented in
`sql/e2e-seed.sql` and match the simulator's default boards.
The parser accepts `sim://127.0.0.1:PORT` (or loopback IPv6) only with
`SIMULATOR_ENABLED=1` and `NODE_ENV=development` or `test`; it refuses
simulator connections in production or when the environment is unspecified.

Build and run the simulator with `npm run build` and `npm run simulator`.
Set `SIMULATOR_ENABLED=1` and `NODE_ENV=development` or `test` first.
The default control API is `http://127.0.0.1:17600`. `GET /boards` lists
boards; `POST /boards/{name}/action` accepts JSON actions:
`{"action":"send","line":"P007;1"}`, `{"action":"disconnect"}`,
`{"action":"silent","enabled":true}`, and
`{"action":"skipCfgok","enabled":true}`. Board names in URLs must be
percent-encoded. Run `npm run simulator -- --help` for port and board options.
The simulator currently handles selected configuration and test commands;
unsupported commands return `U101` and are logged. Full command behavior
remains under development.

Database integration tests are opt-in: set `RUN_DATABASE_INTEGRATION=1` and
run `npm test`. They create uniquely named `_e2e` databases and drop only those
they created; the configured administrator must have database-creation and
ownership-assignment privileges.

Environment: see `.env.example`. Notifications are sent to the loopback
`CONTROLLER_NOTIFICATION_URL` after storage; failures and connection changes
are sent as alerts and status events. Failed or slow notifications are logged
and dropped. The Controller/API endpoint and parser command API still need
implementation in their respective projects.

## Shared protocol

After building the parser, another local project can depend on it with
`"ezgreen-parser": "file:../ezgreen-parser"` and import
`formatCommand` and `parseMessage` from `ezgreen-parser/protocol`.
Importing the protocol does not start the parser. For example:

```ts
import { formatCommand } from "ezgreen-parser/protocol";

const command = formatCommand("plant.readPlant", 1); // "sp;1\n"
```

## Readings policy

A reading is stored and notified only when its value changes for that board and source.
The Arduino's timestamp is ignored for this comparison. The first reading after startup
or reconnect is stored, and failed writes do not update the comparison cache.

## Sun times

When `LATITUDE`/`LONGITUDE` and Postgres are configured, the daemon keeps `sun_times` populated
for today plus the next 29 days using the free [sunrise-sunset.org](https://sunrise-sunset.org)
API (v2). It checks the table on startup and again a minute after local midnight; only days that
are missing are requested, five requests at a time with a pause between batches, honouring
`Retry-After` on a 429. Old rows are never deleted. If any day fails it retries in an hour.
Both latitude and longitude must be configured together. Responses for a different date
are rejected and the requested day is retried.

sunrise-sunset.org requires a visible attribution link wherever the data is shown.

## Seeding fake data

```
npm run db:seed                 # last 14 days
npm run db:seed -- --days 30
npm run db:seed -- --clear      # remove seeded rows
```

Fills `temperature`, `humidity`, `luminosity` (one averaged value per zone, zones 1–2, every 10 min),
`plant_moisture` (volts, hourly, ~2-day drain/water cycles), a few `connection_events`, the sensor hardware rows
(`environment_sensors`, `plant_sensors`, `water_level_sensors`) with a few unassigned spares, six `plants`
on two boards — one deliberately without a sensor (and therefore without readings), one whose sensor fails
three hours before the end of the window — and the matching `device_errors` (an open P007, a cleared P006).
Temperature follows a diurnal curve, humidity the inverse, light is zero outside sunrise/sunset (taken from
`sun_times` when a row exists, else 6:30–18:30). Devices are named `seed:envMCU`, `seed:p1MCU`, `seed:p2MCU`
so the rows are easy to tell apart and remove; each run clears the previous seed first. Noise is deterministic.
