# Parser Design

Status: Draft for review. This document describes the intended architecture
derived from [Parser Requirements](requirements.md); it is not implementation
approval. Requirements and the command reference remain authoritative.

Tasks: [tasks.md](tasks.md).

## Responsibilities and boundaries

The parser is a server-side service responsible for serial-port ownership,
board protocol handling, persisted sensor and diagnostic data, and board
commands. It runs independently of the website and Controller/API.

- It reads board registry and configuration data from PostgreSQL and writes
  readings and parser diagnostics there.
- Only the parser opens configured udev symlink serial paths.
- Only the localhost Controller/API may invoke parser operations.
- The parser calls a localhost Controller/API endpoint to report committed
  data changes, alerts, and connection or database status. It does not host
  client WebSockets.
- A failure involving one board or the database must not stop other boards'
  serial loops.

An example systemd unit runs the parser under a dedicated account with a
separate environment file. Its Linux installation and udev rules still need
verification on the target server, and the service must not be enabled for
hardware until registry synchronization and initialization are complete.

## Main components

1. **Board registry synchronizer** loads enabled board definitions and notices
   additions, changes, disablement, and soft deletion without a process
   restart. A board is keyed by its stable configured name and udev symlink,
   not a transient kernel port name.
2. **Per-board connection supervisor** discovers the symlink, opens the port
   at its stored baud rate, records state transitions, and reconnects unless
   maintenance-disabled or removed from the registry.
3. **Per-board command sequencer** serializes initialization and requested
   writes for that board. Different boards progress independently. No automatic
   retry is allowed unless the command is explicitly safe to repeat. A queued
   write is rejected rather than sent if its original serial port has closed or
   been replaced before the write begins.
4. **Protocol decoder and data writer** turns complete newline-terminated
   messages into typed records, handles documented error parameters and
   scaled values, persists supported message types, and stores malformed input
   as diagnostics rather than readings.
5. **Notification client** reports committed changes only after successful
   persistence. A failed write produces an alert notification instead of a
   change signal. Notifications use short timeouts and are dropped rather than
   blocking serial processing or being replayed later.
6. **Local command API** validates caller, board, state, and command requests;
   it returns write status and, for correlated developer tests, the matching
   reply, error, or timeout.
7. **Daily scheduler** sends the daily clock correction and current automatic
   schedule times near 02:00 local time. It does not replace manually selected
   schedule times.

The schedule planner produces protocol commands without sending them. On
initialization it selects each manual schedule's stored times or today's
sunrise/sunset for automatic schedules; if today's sun times are unavailable,
it selects the most recent usable earlier day and reports the fallback. Daily
updates skip manual schedules and report missing current-day sun times instead
of falling back. Its PostgreSQL loader reads an enabled environmental board's
active zone schedules and sun times for the configured location in a
repeatable-read snapshot. The caller must report notices and deliver commands
only to appropriately initialized boards; delivery is not implemented yet.

## Data and command flows

### Board input

```text
Arduino
  -> serial framing and line assembly
  -> protocol parse
     -> valid message: persist if required, after change detection
        -> notify Controller/API after commit
     -> board error: persist and notify as an alert
     -> malformed line: persist raw diagnostic and notify diagnostics
```

Measurement and equipment-state deduplication compares the typed value for
the same board and source, not the board timestamp. The first value after a
parser start or board reconnect is always recorded. Board errors, device
information, and malformed lines are not deduplicated.
Database events are ordered per board. A value enters the deduplication
cache only after its write succeeds, so a failed write cannot suppress a
later identical reading. An unchanged value does not trigger a change
notification.
Device-information fields are stored in documented order with numeric values
decoded, including scaled fields. The `dl` reply requires a board type to
distinguish plant water-level information from environmental light-sensor
information. Environmental `dZ` fields are decoded in reference order, with
scaled measurements converted, time and lighting-mode bounds checked, and
`0`/`1` flags decoded to booleans. Existing recovery entries with the prior
raw `dZ` representation retain their original contents and fingerprint.
The shared `ezgreen-parser/protocol` export provides the command formatter
and reply parser without starting the parser or opening a serial port.
An `ok` is a receipt acknowledgement, not evidence that an operation
succeeded or that configuration is complete; it is not stored as a reading.
The `ready` line requests configuration and is distinct from `cfgok`, which
reports completed configuration. Receipt of `ready` is recognized but does
not yet trigger initialization.
Command names include the board type, and formatting validates field types,
documented ranges, and the calendar date before appending the newline.
`sim://` transports connect only to loopback TCP addresses and require
`SIMULATOR_ENABLED=1` plus `NODE_ENV=development` or `test`; production
and unspecified environments refuse simulator connections.
The simulator control API listens on loopback. `GET /boards` lists simulated
boards and their ports; `POST /boards/{name}/action` accepts `send` with
`line`, `disconnect`, or `silent` / `skipCfgok` with a boolean `enabled`.
Its default boards match the E2E seed. Unsupported commands explicitly return
`U101` and are logged. An unconfigured board sends `ready` on connection.
Successful commands return `ok` before any data reply, while failures return
an error. Plant and environmental `dn` returns only `cfgok`.
On reconnect, simulated configuration is cleared; window position is retained
as physical state rather than treating reconnection as a window movement.
`GET /boards/{name}/commands` returns the last 1,024 received commands with
their connection numbers and the count dropped from history, allowing tests to
verify initialization order and reconnects.
Window zone and temperature settings are retained until reconnect, with
`W001` for an open threshold no higher than its close threshold. They do not
yet drive simulated automatic motion.
The simulator retains plant settings, pump and environmental equipment wiring,
and I2C sensor addresses for their documented device-information replies.
DHT22 information remains unsupported because the reference does not specify
its unused I2C fields. Unsupported information types return `U101`.

### Board initialization

Every successful serial open starts a fresh initialization generation. Wait
for the board's `ready` request before sending its initialization:

1. Mark the board initializing and send `ts` using server local time.
2. Read the complete current board configuration from PostgreSQL.
3. Send applicable configuration commands sequentially through that board's
   command sequencer.
4. For plant and environmental boards, send `dn\n`, then wait for `cfgok\n`
   from that same board before treating initialization as complete or allowing
   normal data collection.
5. On database failure, command failure, timeout, or disconnect, keep the board
   uninitialized, report an alert, and retry initialization while it remains
   connected.

A disconnect invalidates outstanding initialization work. A reconnect always
starts from the current database configuration rather than resuming a partial
send. The user confirmed that a board's configuration is empty after its USB
connection is reopened. Other boards continue reading while one board initializes.

The plant configuration loader reads a repeatable-read snapshot and plans
relay expanders, reading intervals, enabled water sensors and pumps, and
active plant/sensor/valve assignments. Plants without an enabled sensor on
the board and unavailable watering hardware are omitted with notices; the
board skips hardware that was not configured. Invalid required values and
duplicate water-sensor or pump numbers fail the plan instead of being silently
ignored. The loader does not send commands or signal initialization success.

The separate environmental hardware planner reads a repeatable-read snapshot
and plans relay expanders, active zones, and enabled equipment and sensors
assigned to that board, including one-stage heaters with zeroed stage-2
fields. Missing board or zone assignments are reported and omitted; invalid required fields and
duplicate device numbers for the same type fail the plan. I2C addresses use
two hexadecimal characters, optionally prefixed by `0x`. This partial planner
does not include zone settings or schedules and is not connected to serial
initialization; all initialization data must ultimately share one consistent
snapshot. Review both planners and the simulator against the corrected command
reference before connecting them to hardware.

The window board requests configuration with `ready`; resend its saved
settings, with an `ok` received for each command. The reference does not
specify a separate `dn`/`cfgok` exchange for this board. The actual
initialization supervisor and its handling of errors and acknowledgements are
not implemented yet. A planning-only loader reads a repeatable-read snapshot
and formats the active zone, temperature thresholds, and automatic-mode flags.
It rejects unavailable boards, missing or deleted zones, missing window
settings, and missing or invalid thresholds rather than planning a partial
configuration. It does not open a serial connection or send commands.

An environmental board may send `dfcfg` after starting without configuration
and falling back to defaults. This must open an alert and display an indicator
on the ADMIN board view; `cfgok` indicates the configured state and clears
them. The parser stores both transitions before notifying the controller.
They use per-board transactional locks so committed event IDs preserve the
parser's transition order. Recovery records retain both events; a controller
monitor reconciles stored transitions when notifications are missed.

### Controller notifications

The parser posts JSON to the loopback `CONTROLLER_NOTIFICATION_URL`, default
`http://127.0.0.1:8781/internal/parser/events`. A `change` includes `board`,
`kind`, `key`, `item`, and ISO-8601 `at`; it is sent only after a successful
write. Board-reported errors are `alert` events with `source: "board"` and the
parsed error in `detail`. A failed write sends an `alert` with
`source: "database"` instead of a change; serial failures use `source: "serial"`.
Alerts also include `board`, `kind`, `key`, `message`, and `at`.
Every posted notification has an `eventId` UUID. With recovery enabled,
notifications for committed readings, unparsed messages, and connection
events reuse their journal event ID on replay; other notifications get a new
ID for each send. This supports deduplication but does not guarantee delivery.
`status` events identify either `component: "board"` with board state, path,
and `wasConnected`, or `component: "database"` with connected/disconnected
state. Notifications are fire-and-forget with a one-second timeout, logged and
dropped on failure, and are not retried. Database connectivity is probed every
10 seconds without stopping serial collection.
The parser requires a separate random `PARSER_NOTIFICATION_SECRET` at startup,
sends it in `x-ezgreen-parser-secret`, and refuses redirects. The controller
endpoint checks this secret but returns 503 until processing is implemented, so
notification delivery is not operational.

### Controller/API commands

An opt-in read-only API listens on `127.0.0.1` at `PARSER_API_PORT` (default
8782) when `PARSER_API_ENABLED=1`. `GET /internal/diagnostics` requires exactly
one `x-ezgreen-parser-api-secret` header matching `PARSER_API_SECRET`, a
separate random secret from `PARSER_NOTIFICATION_SECRET`. It returns `boards`
from the collector snapshot and `databaseState` (`connected`, `disconnected`,
or null when unknown). Board status describes the serial connection, not
initialization; `maintenanceDisabled` reflects the persistent board registry
and retained errors may already be clear. `POST /internal/test` accepts exactly `board` and
`command`, validates the command against the board protocol, and waits for its
test result. `POST /internal/command` accepts the same shape, validates any
canonical command for that board, and returns `{ status: "written" }` only
after the serial write drains; this is not board confirmation.
`POST /internal/maintenance` accepts exactly `board` and `disabled` and waits
for the parser to close or reopen the board connection. All three POST routes
require JSON and the same API secret. Only the trusted controller should call
this API, and it must authorize its own callers before forwarding requests.
Invalid commands return 400; unavailable boards return 409.

The Controller/API requests a command by stable board name. The parser rejects
unknown, disconnected, maintenance-disabled, or otherwise unavailable boards
before writing. Accepted commands enter only that board's ordered sequencer.
For test requests, wait for `ok` and then the next requested reading; a matching
board-reported error can return in place of `ok`. Without the preceding `ok`, a
reading is ordinary unsolicited data. Allow one outstanding test per board. Return
`reply` (HTTP 200) or `boardError` (HTTP 422), `timeout` (HTTP 504) after 30
seconds without a response, and `disconnected` (HTTP 409) if the board drops.
Timeout does not create an alert or automatically reconnect the board.
Because replies have no request ID, a late reply can be mistaken for a later
test; the user accepts this limitation for the current single-operator use.
Request IDs may be added to the firmware later. Inbound messages continue through
normal storage and notification handling. The Controller/API forwards these
operations through ADMIN-only routes; application action-to-command mapping
remains separate.

## Persistence and availability

PostgreSQL is the source for board registry and current board configuration.
Ordered SQL migrations run in a single transaction under an advisory lock, with
applied versions recorded in `schema_migrations`. The initial migration creates
the current schema and upgrades older error-table columns without dropping
legacy tables or data.
The E2E reset verifies an explicitly separate `_e2e` database, then recreates
its public schema, applies migrations, and seeds fixed simulator fixtures in
one transaction. It never resets the database named by `PGDB`.
The development seed is separate: it inserts current-schema demonstration
fixtures and hourly history in one transaction, requires `NODE_ENV=development`
and an `_dev` or `_e2e` database name, refuses existing seed board names, and
never deletes existing data. Its simulator boards start disabled.
The `boards` registry stores a stable row ID, name, board type, configured
port path, baud rate, enabled and maintenance-disabled flags, timestamps, and
soft-deletion time. Names and port paths are unique among non-deleted boards;
restoring a board with a conflicting active name or path must fail. Production
port paths must be udev symlinks; simulator paths require the simulator switch.
The registry loader returns disabled boards for diagnostics, excludes
soft-deleted boards, and propagates database errors. Collector reconciliation
with the loaded registry is not implemented yet.
The new `devices` registry begins empty rather than importing the legacy sensor
tables. It records hardware type, optional board, address, calibration, enabled
state, soft-deletion time, and plant or zone assignment. Assignments reference
stable plant or zone IDs so they remain identifiable when a device has no board.
Board-wide plant-reading intervals and relay-expander counts are stored on
`boards` and in `board_relay_expanders`. Heater records can represent one or
two stages, including the second stage's serial bus, expander board, and relay;
unconfigured heaters remain nullable until their wiring is provided.
The `zones` table stores set points, intervals, and automatic-control flags.
`zone_schedules` stores independent temperature, humidity, and lighting modes
and retains manual times while a schedule uses automatic sun times.
Legacy sensor tables remain untouched until the parser switches to the new
registry.
Plants keep the existing image, moisture-range, watering, and legacy fields,
and gain board, pot-size, plant-type, and soft-deletion fields. Moisture sensor
and valve assignments live on the device, with at most one of each per plant.
The `plant_water_pumps` table assigns at most one pump per plant while allowing
a pump to serve multiple plants; removing an assignment preserves its row.
Active plants cannot share a plant number on
a board.
Moisture rows can retain a nullable stable `plant_id` captured with the
reading. A missing ID means the association is unknown, not that the current
assignment can safely be applied to that row. Existing rows are not backfilled.
The sink includes the captured ID in change-only comparison, and recovery
records preserve it. The live collector does not yet capture this identity:
the planning snapshot also identifies the plant IDs for planned moisture sensors,
but it is not evidence that a board applied the plan. Initialization and
assignment changes must establish which configuration the board is actually
using before readings are associated and staged for recovery.
The existing device-name field remains for the old parser until it is migrated;
the board ID is authoritative for the new registry.
`window_boards` records each window controller's zone and
return-to-automatic setting. `window_settings` records each position's
independent opening and closing modes and temperature thresholds; open
temperature must exceed close temperature. `window_position_readings` keeps
reported positions with board and receive timestamps.
Equipment and water-level readings retain board and receive timestamps; device
information replies retain their parsed fields, raw line, and receive time.
Window automatic-mode replies have their own reading table.
Application tables store users, role and permission assignments, temperature
unit and notification preferences, alarms, and alerts. Category values and
authentication remain undecided; the schema does not invent them. Alarm
alerts have at most one open row per alarm while retaining closed history.
The parser continues serial work for other boards through one board's failures.
When PostgreSQL is unavailable, the parser exposes the database-link failure
and durably stores pending readings and diagnostics in local recovery file
storage. It does not claim writes succeeded or emit a data-change notification
until replay commits. Recovery entries retain their original timestamps and
stable identifiers; processing must tolerate a crash or an uncertain commit
without inserting duplicates. Remove a recovery file only after its entries
are committed. Report file, capacity, and replay errors explicitly rather than
claiming data is safe. Notifications themselves remain fire-and-forget under
PAR-032; replayed committed data generates new change notifications.

The current opt-in implementation uses `PARSER_RECOVERY_DIR`, a pre-existing
private directory owned by one parser process. Each version-1 file contains a
checksummed, structured event and UUID. The parser flushes the temporary file,
renames it, and flushes the directory before attempting a PostgreSQL write.
On startup it validates and promotes complete temporary files; incomplete or
corrupt files are retained and explicitly reported. Replay preserves board
order, skips a board whose write failed, and retries pending work. Migration
013 records the event UUID and fingerprint in the same transaction as the
write, so a retry after an uncertain commit does not insert that event twice.
The directory and its ancestors are synced on startup; unsupported directory
sync is an explicit startup failure. Target Linux crash testing is still
required. Without this setting, the legacy direct-write path remains and failed
writes are not retained.

Historical rows are retained unless a separate database cleanup operation is
performed directly in PostgreSQL. Parser and Controller/API application
operations do not hard-delete history.

## Diagnostics and lifecycle

Expose per-board state, current port path, whether it has connected since
parser start, latest message per source, and source errors until cleared.
The current collector snapshot keeps reported errors separately by parsed
source and code, including across disconnects, while clearing ordinary
readings on disconnect. Error-clear handling is not implemented, so these
reports can be stale and are not confirmed active errors. Unstructured error
details do not identify separate sources.
Persist connect/disconnect events and malformed input with raw control
characters, reason, timing, port path, and chunk size. Report database
availability separately from board connection state.
The `raw_line` bytea column stores the complete UTF-8 line, including NUL.
The text `line` and `reason` columns represent NUL as `\0`, because
PostgreSQL text cannot contain NUL. For a line spanning reads,
the gap and chunk size describe the read that completed the line.

Maintenance disable closes the selected serial port and prevents automatic
reopening. Resume returns it to normal discovery. One board's maintenance
state does not affect other board supervisors.
The collector currently implements this only in memory. It rejects commands
and ignores incoming data as soon as disable is requested, then closes the
port; queued writes re-check the flag before writing. There is no maintenance
API or registry integration, so this state does not survive parser restart.

## Unresolved design decisions

- Remaining command endpoint shapes, authentication integration, and timeouts
  (PAR-007, PAR-017, PAR-032).
- Window initialization completion protocol (PAR-030).
- Database retention and cleanup policy.
- Retry delay/backoff and operational limits for repeated initialization
  failures; command retries remain prohibited unless explicitly safe.
- Exact database transaction and connection-pool behavior during prolonged
  PostgreSQL outages.

## Requirement traceability

Primary coverage: PAR-001–PAR-033. Serial format and command semantics are
defined by [GreenhouseCommands.md](../GreenhouseCommands.md), not duplicated
here.
