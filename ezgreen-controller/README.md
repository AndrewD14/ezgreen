# ezgreen-controller

Internal Controller/API service. It binds only to `127.0.0.1`; browsers and
mobile clients must use the website server instead.

**Protocol update in progress:** Current implementation details below describe
the previous protocol, not verified compatibility with the updated
[command reference](../.specs/GreenhouseCommands.md). Board-facing IDs must
be database sensor, actuator, and zone IDs; the Controller associates moisture
sensors with plants. UTC clock and schedule handling also remains to be
implemented and verified. Do not deploy to hardware until the
[Controller](../.specs/controller-api/tasks.md) and
[parser](../.specs/parser/tasks.md) reconciliation tasks are complete.

To check network isolation, first verify locally that the Controller, parser
API, PostgreSQL, and externally accessible website are running. From a
**different device**, copy the standalone script there and run it with Node.js,
substituting the server's non-loopback IP address and actual ports:

```
node scripts/check-network.mjs SERVER_IP WEBSITE_PORT CONTROLLER_PORT PARSER_PORT POSTGRES_PORT
```

The website port must accept a TCP connection or the result is inconclusive.
Exit code 1 means an internal port accepted a connection; 2 means invalid input
or an inconclusive network error. Refusal or timeout only describes this
device's observed path, not proof of isolation everywhere. Test every relevant
IPv4/IPv6 address and external network, and verify that the control port belongs
to the intended server. No credentials are sent.

The current implementation uses valid normal sun records, including a sunset
on the following UTC date. Initialization can use the
most recent valid earlier day with a notice; daily updates leave the board's
existing times unchanged when today's times are unavailable or invalid.
The updater retries invalid normal records and replaces them only with valid
responses; valid and polar records are retained.
The target stores and sends UTC times. The parser sets board clocks with UTC
`ts` on connect and at 06:00 UTC, and sends sunrise and sunset through
`Tt` for each environmental zone with an automatic temperature schedule.
Website and mobile clients convert between local display/input and UTC.
Sun-time fetching, day selection, and schedule guards use UTC dates.

`POST /internal/zones` creates a zone for ADMIN or USER. Supply `name`,
`boardId`, optional `deviceIds`, and all six settings using the same shapes as
the zone settings endpoint: `cooling`, `heating`, `humidity`,
`lightThreshold`, `lightInterval`, and `climateInterval`. Supply three
`schedules`, one each for `temperature`, `humidity`, and `light`; each has a
`mode` and, for manual mode, UTC `dayStart` and `nightStart` strings such as
`"07:00"`. Automatic schedules require usable sun times. Automatic controls
start disabled. Registered devices must be free, enabled, on the same board,
and not conflict at their sensor ports or actuator relays.

`PUT` or `DELETE /internal/zones/{id}/devices/{deviceId}` assigns or releases
registered equipment. `DELETE /internal/zones/{id}` releases its devices,
disables its alarms, and closes its alerts while retaining history. A zone
used by a window board cannot be deleted until the board is reassigned with
`PUT /internal/windows/boards/{boardId}/zone` and `{ "zoneId": "..." }`.

Zone hardware changes commit and refresh configuration before requesting a
full environmental board reinitialization. This can temporarily interrupt
other zones on that board. `accepted` means reinitialization was requested,
not that it completed; monitor board initialization status. An unavailable
board produces a persisted partial failure. The window-zone operation reports
`written`, not board confirmation.

`POST /internal/zones/{id}/control` sends manual cooling, heating-stage, or
humidifier commands for an active zone. It requires the updated parser and
checks the board and zone identities against its initialization snapshot before
writing. A `written` result means the
serial write completed, not that the board confirmed or applied the action.
Manual actions are not queued during a database outage.

Requires Node.js 24 or 25 and PostgreSQL. Copy `.env.example` to `.env`,
set the local database settings, and configure a random
`WEBSITE_SHARED_SECRET` of 32-256 printable ASCII characters without spaces.
For example, generate one locally with
`node -p "require('node:crypto').randomBytes(32).toString('base64url')"`.
Never commit the real secret.
The parser API URL defaults to `http://127.0.0.1:8782`. To use parser commands
and live diagnostics, configure the parser's separate `PARSER_API_SECRET` in
both services and enable its API. The parser and website secrets must differ.
`PARSER_NOTIFICATION_SECRET` configures the separate parser notification
authentication boundary. The parser submits typed reading, diagnostic, and
connection records to `/internal/parser/events`; the Controller/API validates
them and accepts them after commit or durable staging. Committed board-error reports can create grouped
alerts and signal `alert` and applicable broad page topics. Verified, committed
plant-moisture and environmental measurements, equipment states, and window
states signal their broad page topics without resource IDs; zone temperature
and humidity also signal `dashboard`.
The Controller handles mapped post-commit notifications. Updated parsers send
separate notifications only when talking to an older Controller. A separate database
monitor reconciles post-baseline stored board errors in batches of up to 50
about every five seconds, independently of parser diagnostics. It skips cleared
reports, records malformed reports for ADMIN diagnostics and logs them, and
retries database failures. Refresh delivery is best-effort; error clearing is
not implemented.

Non-connection PostgreSQL errors while storing a parser event create an alert
without a reading refresh. The alert is deduplicated by event ID and payload
and closes when that same event is later committed. If the alert itself cannot
be stored, the failure is logged and currently authorized alert subscribers
receive a best-effort `parser_persistence_failed` message with the board and
event ID; this message is not a stored alert. Other unclassified processing
errors are logged and rejected but do not yet create a persistence alert.
Alert closure after an interruption depends on the event being retried. Apply
the Controller migrations before deploying this behavior.

Set `CONTROLLER_RECOVERY_DIR` to an absolute path to a pre-created, private
Linux directory owned by the Controller service account (mode `0700`). Use it
for one Controller process only; never share it with the parser's journal or
other files. Storage must support file and directory synchronization and atomic
rename. On recognized PostgreSQL connection failures, the Controller stages
parser events, including initialization and daily-schedule statuses, there
before acknowledging them, then replays them in board order after recovery or
restart. Record replies distinguish `staged` from `committed`; status replies
include `persistence: "staged"` when staged. A
storage failure is rejected, and an earlier event that could not be staged
blocks later events for that board. With the directory unset, database failures
are rejected instead. Existing authorized WebSocket connections receive a
database-outage notice. The parser's separate journal is still needed for
Controller outages. Linux storage and sustained throughput require deployment
testing; user configuration staging and board synchronization remain unfinished.

Set `CONTROLLER_ARCHIVE_DIR` to an existing absolute base directory for data
retention. The Controller creates `table_name/YYYY` directories beneath it.
On the first UTC day of every month, eligible history older than six months
is moved transactionally to matching `archive_<table>` tables. Open alerts,
open or unreconciled board errors, current parser status and schedule state,
board configuration events, and window transition state remain in their
original tables. In January, May, and September, archived rows older than one
year are written to uniquely named `<table>-<date>-<id>.jsonl` files. Only the
exact rows written and synchronized to a new file are deleted. On Linux, file
and directory synchronization precedes the database commit; Windows does not
provide the same directory synchronization guarantee. A failure can leave an
extra export file, but a retry never overwrites it or treats it as proof that
other rows were saved. Repeated runs use UTC month keys.

The Controller warms an in-memory board configuration cache at startup.
The authenticated parser route `GET /internal/parser/boards/{id}/configuration`
returns cached commands and notices; a stale environmental schedule is marked
explicitly if a new-day reload fails because the database is unreachable.
The parser consumes these snapshots on board initialization. Initialization
failures and warnings open an alert; a clean success closes it. Status alert
refreshes are sent only after commit and remain best-effort.

When parser diagnostics are configured and enabled, the controller checks
connection state about every five seconds. It opens an alert only when the
live parser reports a board disconnected and its latest stored connection
event is also a disconnect. It closes the alert when the parser reports the
board connected, and does not backfill outages already resolved. Maintenance
boards are excluded. If diagnostics are disabled or unavailable, this monitor
cannot determine current state; the controller logs that condition.
Disconnection and output-inactivity reconciliation require matching board ID
and name; diagnostics without an ID are unknown. Disconnection events older
than the current board record are ignored.

The trusted website server can open `/internal/subscriptions` as a WebSocket
with its normal identity headers, then send `subscribe` or `unsubscribe`
messages with a `topics` array. The implemented topics are `dashboard`,
`plant`, `environment`, `alert`, `plant/{id}`, and ADMIN-only `diagnostics`.
Accepted readings, connection events, unparsed lines, and initialization and
daily-schedule statuses signal `diagnostics` after commit, including unchanged
readings. Live board and Controller-link statuses also signal it; those
notifications are best-effort. Other diagnostic changes are not yet mapped.
Losing ADMIN removes that subscription
without dropping other authorized topics. Roles are rechecked at
subscription, before delivery, and periodically. Reconnects require a fresh
data fetch. Subscription checks use a separate database pool with a two-second
server-side statement timeout; a network failure can still delay a check.
A successful plant rename signals `plant` and `plant/{id}`; alert
acknowledgement and new board alerts signal `alert`. These refreshes are
best-effort, not durable.
Website and mobile forwarding and other event-to-topic mapping are not yet
implemented. See
`.specs/controller-api/design.md` for the internal message shapes.
Alert reads expose board-error source details as `boardError`; history stream
rows use `parser_error_source`.

The Controller/API owns PostgreSQL access and all database tooling. Set
`PGHOST`, `PGPORT`, `PGDB`, `PGUSER`, and `PGPASS` in `.env`, then run
`npm run db:migrate`. Migrations run transactionally in order and record
applied versions in `schema_migrations`. To create an isolated E2E database,
set `E2E_DB_NAME` to a name ending in `_e2e` and run `npm run db:e2e:create`.
`npm run db:e2e:reset` erases only that database's public schema, reapplies
migrations, and loads simulator fixtures; it refuses a name matching `PGDB`.
Alternatively, copy `.env.e2e.example` to `.env.e2e` and run
`node --env-file=.env.e2e scripts/reset-e2e-db.mjs`. Never commit real
environment files or put real data in the E2E database.
For development data, use a separate database whose name ends in `_dev` or
`_e2e`, set `NODE_ENV=development`, and run `npm run db:seed` (optionally
`npm run db:seed -- --days 14`).

Migration `012` renames active `developer` and `regular` roles to `ADMIN` and `USER`
without changing role IDs or assignments. It stops if the corresponding new
role already exists, so conflicting assignments can be reviewed before retrying.
Migration `014` adds board-alert grouping and notification receipts; `015`
adds disconnection-alert state. Migration `016` sets a locked baseline so
existing error reports remain diagnostic history, and adds reconciliation
receipts for new reports.

Build `ezgreen-parser` first: the Controller uses its local `protocol` and
`events` package exports. Set both `LATITUDE` and `LONGITUDE` in the
Controller environment to enable the sun-time updater. It fetches missing
days for the next 30 days and retries failures. Show an attribution link to
sunrise-sunset.org wherever its data is displayed.

```text
npm install
npm run dev
npm test
npm run typecheck
npm run build
npm start
```

PostgreSQL integration tests are opt-in. They create and drop uniquely named
`_e2e` databases and require a local PostgreSQL role permitted to create
databases. Set `RUN_DATABASE_INTEGRATION=1` in the environment before running
`npm test`; use disposable credentials and never point `PGDB` at an E2E name.

`GET /health` is an unauthenticated liveness check, not a database or parser
readiness check. The trusted website server can call `GET /internal/me` with
`x-ezgreen-secret` and the authenticated `x-ezgreen-user-id`. The website
must discard those headers from incoming client requests and set them itself.
The controller reloads the user's role for every request. ADMIN and USER can
read and change their own temperature preference. The shared role check
supports restricting future operations to ADMIN. Google sign-in and
approved-account onboarding are not implemented yet.

ADMIN can list existing users with `GET /internal/admin/users`, change a role
with `PUT /internal/admin/users/{id}/role` and `{"role":"ADMIN"}` or
`{"role":"USER"}`, enable or disable with the corresponding POST action, and
soft-delete with DELETE. Until the separate LAN recovery account is
implemented, the last enabled ADMIN cannot be disabled, deleted, or demoted.
These operations do not create or approve Google identities.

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

`GET /internal/admin/diagnostics/connections` and
`GET /internal/admin/diagnostics/unparsed` and
`GET /internal/admin/diagnostics/errors` require ADMIN and return
`{ "items": [...], "nextBefore": ... }` with at most 50 records, newest
timestamp first and newest ID first for ties. Pass `nextBefore` as `before`
for the next page, keeping the same `board` filter; null means no next page.
The cursor must still exist and match the filter. An optional `board` query
parameter exactly matches the board name recorded with the event. Connection records include
the serial path, event, and time; unparsed records include the serial path,
display line, the stored `raw_line` bytes as `rawLineBase64`, reason, gap,
chunk size, and receipt time. The parser currently encodes its decoded line
as UTF-8 rather than retaining the original serial bytes. These records use
recorded board names, so renaming or reusing a
name can affect filtering; they do not track board IDs historically. Current
board state, latest source messages, and parser-to-Controller link status are not yet
available from these persisted-data routes.
Error reports include their stored source, code, details, receipt time, stored
clear time, and `reconciliationFailure` (null unless reconciliation rejected
the report). A null clear time does not confirm that an error remains active;
board-error clear handling is not implemented.

`GET /internal/admin/diagnostics/live` requires ADMIN and fetches the parser's
current diagnostics snapshot. It requires the parser API secret and returns
503 if the API is disabled, unavailable, malformed, exceeds 1 MiB, or does
not respond within two seconds. Connection state does not imply board
initialization; `maintenanceDisabled` is persisted in the board registry and
survives parser restarts. Retained errors may already be clear, and database
state may be unknown. This is a request-time snapshot, not a live subscription.

`POST /internal/admin/parser/maintenance` requires ADMIN and accepts
`{ "board": "<configured board name>", "disabled": true|false }`. The
maintenance flag is saved in PostgreSQL before the parser is called. A
successful response confirms the parser operation; if the parser cannot
confirm it, the response is `502` with `status: "partial_failure"` and
`persisted: true`.

`GET /internal/admin/inventory` requires ADMIN and returns `boards` and
`devices` arrays from one database snapshot, excluding soft-deleted boards
and devices. Each device includes its type, hardware configuration, direct
plant or zone assignment, and active shared-pump assignments. Its `noBoard`
flag includes a missing or deleted board; `disabled` also includes a
disabled device or board and a board disabled for maintenance. A device's
stored board ID and name remain visible even if that board was deleted.
`parserDiagnosticsState` reports `available`, `unavailable`, or
`not_configured`. When available, board `connectionState`,
`initializationState`, `outputStatus`, `wasConnected`, and
`parserMaintenanceDisabled` come from a request-time parser snapshot only
when both board ID and name match. They are null (unknown) otherwise,
including for older parser versions that omit IDs. Diagnostics failures are
logged; the database inventory remains available. The parser and database
snapshots can reflect different instants.
`lastInitializationState` and `lastInitializationAt` report the most recently
stored parser outcome, or null if none has been received; these fields can be
stale and do not establish the current connection or initialization state.
ADMIN diagnostics topic invalidations can prompt a fresh fetch, but delivery
is best-effort. Last readings, complete error history, and client refresh are
not yet implemented.

`PUT /internal/admin/boards/{id}/settings` requires ADMIN. Plant boards accept
`{ "target": "plantInterval", "seconds": 60 }`; plant and environmental
boards accept `{ "target": "relayExpanders", "serialBus": 1,
"expanderBoard": 2, "count": 3 }`. Inventory includes the stored interval and
relay expander settings. The Controller commits and refreshes the board
configuration before writing; `written` is not board confirmation. A failed
write is a persisted partial failure. Changes to a plant board invalidate
the parser's watering-enable guard until the board is reinitialized.

`GET /internal/environment/config` lets ADMIN and USER read stored active
zones, window-board settings, and alarms in one database snapshot. Zone
settings include saved schedule modes and manual times; they do not establish
which times are currently in effect on a board. Window automatic flags and
return-to-automatic settings are configured values, not confirmed board
state. Alarm `hasOpenAlert` means a stored alert is open, not that a live
reading is available. Assigned zone sensors include `hardwareUnassigned` for
missing or mismatched board and port configuration. Disabled or
missing boards are flagged and `connectionState` is null (unknown). Current
readings, reported equipment/window states, scheduled actions, and live
refresh are not implemented by this route.

`GET /internal/plants/config` returns stored active plant configuration and
current registry sensor, valve, and pump assignments to ADMIN and USER. The
device `enabled` fields are stored settings, not effective or confirmed board
state. `boardDisabled` reflects board configuration and `connectionState` is
unknown. `lastStoredMoisture` includes the most recent stored voltage and nullable
captured percentage, its recorded source and timestamps; it may be from an old
assignment. Its `live` status is true only for a matching reading on the current
initialized connection, false for a known unavailable source, and null when
unknown. `lastObservedAt` and `stale` are only available for matching live
observations; unchanged observations are not always stored or pushed, so clients
should refetch on plant refresh and reconnection and every 30 seconds while
visible. Output watchdog changes may also require polling. `diagnosticsState`
reports parser availability.
The registry sensor's `hardwareUnassigned` flags missing or mismatched board
and port configuration independently of its enabled or maintenance state.
`legacySensorId` is a separate legacy assignment; a null registry sensor does
not establish that no legacy sensor exists. `imageUrl` is only a
stored reference, not an image-serving endpoint. Error flags, board confirmation,
and complete live refresh are not provided.
New plants default to watering disabled. Migration 023 changes the default
without changing any existing plant's saved setting; review existing settings
before enabling watering support on a non-fresh deployment.
Plant-board initialization includes enabled water-level sensors and pumps with
their stored locations and sensor calibrations. Available pumps and valves are
associated with plant sensors; unavailable or incomplete assignments are
reported. Each plant's watering is disabled first and re-enabled only when its
saved setting is enabled, both pump and valve configuration are complete, and
`CONTROLLER_WATERING_ENABLED=1` is explicitly configured. The deployment
setting defaults to `0`; review existing saved settings and verify the physical
boards before enabling it.
Missing required hardware fields fail the snapshot. Physical-board validation
remains.

`PUT /internal/plants/{id}/watering` accepts `{ "enabled": true | false }`
for either role. Enabling requires the deployment opt-in and complete sensor,
pump, and valve configuration. The setting is saved before the guarded board
write. `written` means the serial write drained, not that the board accepted
it or that hardware moved. A partial failure leaves `wateringSyncPending` set;
an enabled setting with this flag is not automatically applied on reconnect.
The user must explicitly request the change again after resolving the problem.
An uncertain write may already have reached the board, so this flag does not
prove watering is currently disabled; inspect the hardware when necessary.
Disabling an unassigned plant is saved as `unconfigured`; a board-associated
plant whose write cannot be synchronized reports a partial failure.

`GET /internal/history/full` requires the trusted identity headers and permits
both ADMIN and USER. It streams one consistent PostgreSQL snapshot as UTF-8
newline-delimited JSON, with `Cache-Control: no-store`. Each line is one record:

- `{ "type": "begin", "version": 1, "asOf": "<UTC timestamp>" }`
- `{ "type": "row", "kind": "<kind>", "data": { ... } }`
- `{ "type": "end" }`

Rows are ordered by ID within each kind, not chronologically. Kinds are
`board`, `zone`, `plant`, `device`, `temperature`, `humidity`, `luminosity`,
`moisture`, `equipment`, `window`, `connection`, and `alert`. Row fields are
the selected database columns in `src/history/download.ts`; PostgreSQL bigint
IDs are strings, timestamps are UTC strings, and nullable columns can be null.
Connection rows omit serial paths. Metadata describes the configuration as
it exists at the snapshot, not historical assignment changes.
Moisture rows contain raw voltage `value` and nullable captured
`moisture_percent`. Alert rows include `moisture_verified`; a false value on
a moisture alarm indicates its evaluation was not verified as a percentage.

The website server must forward the stream without buffering the complete
response. Clients must treat a missing `end` record or malformed stream as a
failed download, never a complete snapshot. After a successful download,
filter and paginate locally and discard the data on navigation. No export or
date-range cap is provided. Production uses a separate pool of up to seven
history connections; a slow transfer holds a transaction until it finishes or
disconnects. The website and mobile download and displays are not implemented.

`GET /internal/history/recent` uses the same authorization, row kinds, stream
format, and completion rules. Its `begin` record also has a `range` with
`from` and `to` UTC timestamps: the half-open rolling seven days ending at
`asOf`. Measurement, equipment, window, and connection rows include changes in
that interval plus the latest earlier row for each source, when available.
Alerts are included when their lifetimes overlap the interval. Readings are
selected by `received_at` and connection events by `at`; the board's original
`device_time` is also retained. Metadata is the configuration at snapshot
time. Rows remain ordered by ID within each kind.

The client uses predecessor rows to establish the state at the beginning of
the range and must show disconnects as gaps, not hold readings through them.
A missing connection event means the state is unknown, not connected; after a
reconnection a value is not live until a new reading is received. Optionally
pass `kind=temperature|humidity|luminosity|moisture|equipment|window|alert`
to include only that history kind alongside metadata and connection events.
For `kind=moisture`, `plantId` filters captured plant identities. For
`kind=window`, `boardId` optionally followed by `position=front|side|top`
filters recorded window sources. For `kind=equipment`, `boardId` optionally
combined with `zoneNumber` and/or `equipment=fan|heater|humidifier|light`
filters recorded equipment sources. For `kind=temperature|humidity|luminosity`,
`zoneId` selects readings with that captured zone identity, including the
latest earlier reading across the zone's former sources. Alternatively,
`boardName` optionally combined with either `zoneNumber` or `sensorNumber`
filters the recorded board name and source number. These filters cannot be
combined. Environmental measurement rows in both streams include `zone_id`,
which is null for sensor readings and older or unassociated zone readings.
Unknown identities are not inferred from current assignments. Numbers are nonnegative
32-bit integers; resource IDs are positive PostgreSQL bigint strings.
Unknown sources return no matching readings. Each selected source retains its
own predecessor, and metadata and connection events remain unfiltered.
Board names and zone or sensor numbers can be reused; source-number filters do not
establish historical zone or device assignments. This is a point-in-time read,
not a subscription; topic-based live refresh remains unimplemented.

`GET /internal/zones/{id}/climate-history` lets ADMIN and USER read one
zone's 30 UTC calendar days of temperature and humidity day/night sample
averages. Each day includes its sunrise, sunset, and `fallback` flag. The
configured location's stored sun times are used when valid for that
date; otherwise 06:00–18:00 UTC is used. Days without samples have
null averages. These are averages of stored changes, not time-weighted
averages; rows without a captured zone ID are excluded. The response is a
snapshot and does not indicate whether a board or reading is live.

Stored zone temperature, humidity, luminosity, and calibrated plant-moisture
readings with captured resource IDs are checked against enabled custom alarms in the
same transaction as the reading. Out-of-range values open one alert per alarm;
an in-range value closes it. Delayed readings cannot override a newer stored
value, and unknown identities are not inferred. ADMIN and USER can create an
enabled alarm with `POST /internal/alarms` or replace its settings with
`PUT /internal/alarms/{id}`. The JSON body has `name`, `measurement`, `low`,
`high`, and a `zoneId` for temperature, humidity, or luminosity, or a `plantId`
for moisture. The low value must be below the high value at database precision;
percentages must be within 0–100, and lux cannot be negative. Temperature
limits are chosen by the user; no sensor-model limits are assumed. Zone alarms
check the board's averaged zone reading. Each save rechecks the latest captured
reading, and changing the target closes its old alert first. Migration 031
preserves the measurement shown on historical alarm alerts. Mobile
notification delivery remains unimplemented. ADMIN and USER can
enable an alarm with `POST /internal/alarms/{id}/enable`, which
immediately checks its latest captured reading in the same transaction.
Moisture readings are volts; captured dry/wet calibration converts them to a
clamped 0–100 percent. When the latest identified reading lacks calibration,
moisture evaluation does not change alert state and environment configuration
reports `evaluationIssue: "moisture_calibration_unavailable"`. This describes
the latest stored reading, not live sensor availability. Older moisture alerts
are flagged unverified; the next calibrated recheck closes any such open alert
as `superseded_unverified` and evaluates the current value.

ADMIN can remove a board with `DELETE /internal/admin/boards/{id}`. This
soft-deletes the board, clears all device board assignments and sensor bus,
expander, and port, and retains sensor calibration, plant/zone assignments, and
history. The parser is asked to close the matching board by stable ID. A 502
`partial_failure` means the deletion was saved but parser disconnection was not
confirmed. Deploy the updated parser and Controller together.

`POST /internal/admin/boards/{id}/resync` (ADMIN) synchronizes a running board
with its last committed configuration. Under the board's mutation lock the
Controller reloads the full snapshot from PostgreSQL first, so the parser can
never fetch an uncommitted or stale plan, then asks the parser to reinitialize
the board by reopening its port. A `202 { "status": "accepted", "commands" }`
means the reconnect was initiated; the board's initialization result arrives
through the normal initialization status and alert path. The board must be
active, enabled, and not in maintenance; a reload failure returns 503 and
sends nothing to the parser. This is the synchronization path for
configuration changes that have no single board command, such as adding or
removing zone equipment.

Calibrated plant readings also open a separate `plants` alert when outside the
plant's configured desired moisture range and close it on return. Unidentified
or uncalibrated readings do not change this alert. A committed identified
reading refreshes the alert and dashboard topics; these refreshes are not
notification pings. Range editing, deletion handling, and mobile delivery remain.

`GET /internal/dashboard/zones` returns each active zone's latest stored
temperature and humidity separately, with board and sensor disabled flags.
Each reading has `live: true`, `false`, or `null` (unknown). A live reading
must have been stored after the parser's current connection and match its
latest observed value; disconnected, uninitialized, inactive, or disabled
sources are not live. An unavailable or incompatible diagnostics snapshot,
or a newer unmatched value, makes live status unknown. The parser API must be
configured for live status; the endpoint does not expose parser cache data.
History, today's sun times, and attention details are separate reads.

`GET /internal/dashboard/sun` returns the server time, UTC date, time zone,
and today's stored sunrise and sunset for the configured location. Its status
is `normal`, `midnight_sun`, `polar_night`, `missing`, `invalid`, or
`not_configured`; missing or invalid values are not invented. Refetch at UTC
midnight. Sun data attribution: https://sunrise-sunset.org/.

`GET /internal/dashboard/attention` summarizes open alerts, including the
subset of board errors, and active plants whose last stored calibrated moisture
is out of range or unknown. Those plant counts do not claim current readings.
It also counts enabled, non-maintenance boards as connected, disconnected, or
unknown using parser diagnostics; unavailable or mismatched diagnostics
produce unknown counts. The alert and dashboard topics invalidate this read.
Alert details remain available through the paginated alerts endpoints.

`POST /internal/alerts/{id}/acknowledge` records the first acknowledgement
without closing the alert or clearing a board error. `GET` and `PUT` on
`/internal/me/notifications-enabled` read and change the signed-in user's
notification master switch. `GET /internal/me/notification-preferences` returns
the five supported categories and the user's `enabled` and `whileClosed`
choices, or null for an unset choice. `PUT` on
`/internal/me/notification-preferences/{category}` saves both booleans for
the signed-in user. Categories are `plants`, `temperature`, `windows`,
`custom_alarms`, and `reading_errors`. Unset choices are not permission to
notify; the master switch is separate. These routes require trusted identity
headers. Notification delivery and board-error clearing are not implemented.
This service is not ready for production use.
Board disconnection, output-inactivity, sensor read errors P006–P009 and
E024–E025, and E026 (control disabled for lack of valid readings) are
categorized as `reading_errors`. Invalid heating/cooling settings E022–E023
use `temperature` and invalid window thresholds W001 use `windows`; other alert
mappings remain. Migration 030 backfills only uncategorized matching alerts.

`GET /internal/plants/history` lists active and deleted plants for ADMIN and
USER. Pass `status=all` (the default), `active`, or `deleted`; request the
next page with `before=<nextBefore>` and the same status until `nextBefore` is
null. It returns up to 50 `items` in descending plant ID order. Each item
includes its ID, name, nullable current `boardId` and `boardName`, the
`recordedBoard` name stored on the plant, plant number, creation time, and
nullable deletion time. This is a live list, not a browsing snapshot; full
plant detail is not implemented.

`POST /internal/plants` allows ADMIN and USER to create a plant using `name`,
`sensorId`, `low`, and `high`. The sensor must be free and calibrated.
Optional `pumpId` assigns a pump; a valve requires `valveId`, `potSize`, and
`plantType` together. Equipment must belong to the sensor's board. Watering
starts disabled. Database changes are committed before board configuration;
an unconfirmed board operation is reported as a persisted partial failure.

`PUT /internal/plants/{id}/sensor` assigns or replaces an active plant's
sensor using `{ "sensorId": ... }`. The sensor may be on another board;
history remains attached to the plant. Saved pump and valve assignments are
applied when available on the new board. The new sensor starts with watering
disabled; a previously enabled setting remains pending until explicitly
reapplied. Reinitialize the board with the committed configuration before
reapplying watering. Failed board operations or unavailable equipment are
reported as persisted partial failures.

`POST /internal/plants/{id}/restore` allows ADMIN and USER to restore a
deleted plant using `{ "sensorId": null }` or a free calibrated sensor's
database ID. It retains settings and history, and reports unconfirmed board
operations as partial failures. Restoration without a sensor sends no board
command. Selected-sensor restoration applies available saved equipment and
leaves watering disabled on the board; a previously enabled setting remains
pending until explicitly reapplied.

`DELETE /internal/plants/{id}/sensor` releases an active plant's moisture
sensor while retaining the plant and its history. It confirms the board
removal or reports a persisted partial failure. If watering was enabled,
its synchronization remains pending until explicitly reapplied.

`GET /internal/plants/{id}/moisture-history` returns a rolling 30-day history
for an active or deleted plant. Readings are paged newest-first, 100 per
request, with `before=<nextBefore>`; each request is a separate snapshot.
Each reading includes raw `value` in volts and nullable `moisturePercent`
captured with its calibration. Daily summaries retain voltage statistics and
also report `calibratedReadings`, `percentMinimum`, `percentAverage`, and
`percentMaximum`; percentage statistics are null without calibrated samples.
The response includes the latest reading preceding the window and daily
minimum, sample average, maximum, and count of stored readings, grouped by the
UTC day. Older readings without a captured plant ID are
not attributed. These values do not establish live status; watering counts are
not provided.

`PUT /internal/plants/{id}/name` lets ADMIN and USER rename an active plant
with `{ "name": "..." }`. Names are trimmed and must not be empty. It returns
the saved ID, name, and update time; deleted or missing plants return 404.
This changes only PostgreSQL and sends no board command. Live refresh is not
implemented yet, so clients must update or reload their own views.

A Linux systemd template is provided in `deploy/ezgreen-controller.service`.
Adjust its Node.js executable, user, paths, and PostgreSQL service name for the
target server. `Requires=` starts PostgreSQL with the Controller and stops the
Controller if PostgreSQL stops; `Wants=` starts the parser without making it a
startup requirement. `After=` orders both services but does not replace
application-level readiness checks. `StateDirectory=` provides the private,
writable `/var/lib/ezgreen-controller` directory under `ProtectSystem=strict`;
use separate owned subdirectories there for `CONTROLLER_RECOVERY_DIR` and
`CONTROLLER_ARCHIVE_DIR` when enabling those features. Build the Controller
and supply `/etc/ezgreen/controller.env` with restricted permissions and the
same settings as `.env.example`; do not commit credentials. The future website
unit should start after the Controller. Validate the unit and startup behavior
on the target Linux host before enabling services for greenhouse hardware.

Database integration tests are opt-in: set `RUN_DATABASE_INTEGRATION=1` and
run `npm test`. They use the parser's local `.env` settings, create a uniquely
named `_e2e` database, and drop only that database afterward. The configured
test administrator must be able to create databases and assign ownership.
