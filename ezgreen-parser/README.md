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
  db/
    boardRegistry.ts      loads configured boards from PostgreSQL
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
boards; `GET /boards/{name}/commands` returns up to the last 1,024 commands,
their connection numbers, and a count of older dropped entries.
`POST /boards/{name}/action` accepts JSON actions:
`{"action":"send","line":"P007;1"}`, `{"action":"disconnect"}`,
`{"action":"silent","enabled":true}`, and
`{"action":"skipCfgok","enabled":true}`. Board names in URLs must be
percent-encoded. Run `npm run simulator -- --help` for port and board options.
The simulator currently handles selected configuration and test commands;
plant, environmental equipment, and I2C sensor device-information requests
are also supported. Window temperature thresholds and zone configuration are
retained for the connection; invalid thresholds return `W001`. The simulator
does not yet use them to drive automatic window motion. DHT22 information
remains unsupported because its
unused I2C reply fields are not specified. Unsupported commands and
information types return `U101` and are logged. Full command behavior
remains under development.

Database integration tests are opt-in: set `RUN_DATABASE_INTEGRATION=1` and
run `npm test`. They create uniquely named `_e2e` databases and drop only those
they created; the configured administrator must have database-creation and
ownership-assignment privileges.

Environment: see `.env.example`. Notifications are sent to the loopback
`CONTROLLER_NOTIFICATION_URL` after storage; failures and connection changes
are sent as alerts and status events. Startup requires a randomly generated
`PARSER_NOTIFICATION_SECRET` of 32-256 printable ASCII characters without
spaces. Keep it private and separate from the website secret. The parser sends
it in `x-ezgreen-parser-secret` and refuses redirects. Failed or slow
notifications are logged and dropped. Events carry UUIDs, reusing recovery
journal IDs for committed records when recovery is enabled; IDs do not
guarantee delivery. The Controller/API notification endpoint authenticates
requests but returns 503 until processing is implemented; notifications are
not yet delivered. The parser command API also remains unimplemented.

The optional read-only diagnostics API is enabled with `PARSER_API_ENABLED=1`,
`PARSER_API_PORT` (default 8782), and a random `PARSER_API_SECRET` of 32-256
printable ASCII characters without spaces, distinct from the notification
secret. It binds only to `127.0.0.1`. The trusted controller can use
`GET /internal/diagnostics` with `x-ezgreen-parser-api-secret`; it must
authorize its own callers before forwarding this information. Board status
does not imply initialization, maintenance state is currently in-memory only
and is not exposed as an operation, error reports may have cleared, and
`databaseState: null` means unknown. The controller's ADMIN diagnostics route
can fetch this snapshot using the same API secret. It exposes no board
commands.

On Linux, set `PARSER_RECOVERY_DIR` to an existing, private directory on a
filesystem that supports syncing directories. A single parser process must own
it. The example systemd service provides `/var/lib/ezgreen-parser`. With this
setting, records are staged before database writes, retried after failure, and
replayed after restart using ingestion receipts from migration 013. Recovery
storage and replay failures are logged and notifications are attempted to the Controller/API;
monitor disk space and retain any damaged or incomplete files for diagnosis.
The parser refuses to start with a configured recovery directory it cannot
sync. Directory syncing through Node fails in the current Windows environment;
do not configure recovery there. Without `PARSER_RECOVERY_DIR`, failed writes
remain unprotected and can be lost. Filesystem crash durability and the full
outage flow and sustained write throughput still need verification on the target
Linux server.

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

## Linux service preparation

**Do not enable the service for greenhouse hardware yet.** The collector still
uses hard-coded board definitions and does not initialize boards or wait for
`cfgok`; the command API is also incomplete.
Plant configuration and environmental hardware planners are tested against
the simulator but are not connected to serial initialization. The
environmental hardware plan does not yet include settings or schedules.

`deploy/ezgreen-parser.service` is an example systemd unit for a dedicated
`ezgreen` user and group, an installation at `/opt/ezgreen/ezgreen-parser`,
and Node at `/usr/bin/node`. Adjust those paths and identities for the server.
Build the project there and put the environment settings from `.env.example`
in `/etc/ezgreen/parser.env`, readable only by the service account and system
administrator. Do not enable the simulator in production.

Give the service account access to the serial device group used by the Linux
distribution (often `dialout`). Configure stable, unique udev symlinks for
the boards using their actual hardware serial numbers. For example, replace
the placeholder with the serial reported by `udevadm info`:

```
SUBSYSTEM=="tty", ATTRS{serial}=="REPLACE_WITH_UNIQUE_SERIAL", SYMLINK+="ttyP1MCU", GROUP="dialout", MODE="0660"
```

Use a different serial and symlink for each board; confirm the target and
permissions after applying the rules. Once initialization is complete and
tested on the server, install the unit under `/etc/systemd/system`, run
`systemd-analyze verify` against it, reload systemd, and start the service.
Verify logs and hardware behavior before enabling it at boot. This unit has
not yet been verified on the target Linux server.

## Seeding fake data

Set `NODE_ENV=development` and `PGDB` to a separate database whose name ends
in `_dev` or `_e2e`, then apply migrations and run:

```
npm run db:seed                 # 30 days
npm run db:seed -- --days 14    # 1–366 days
```

The transactional seed inserts a plant, zone, devices, schedules, windows,
alarm, developer and regular user records, and hourly temperature, humidity,
light, and plant-moisture readings. User records are not login credentials.
The three simulator boards are disabled by default. The script refuses to
replace existing seed boards and never deletes existing data; `--clear` is
not supported. Use a separate disposable database when a fresh seed is needed.
