# Parser Design

Status: Draft for review. This document describes the intended architecture
derived from [Parser Requirements](requirements.md); it is not implementation
approval. Requirements and the command reference remain authoritative.

Tasks: [tasks.md](tasks.md).

## Responsibilities and boundaries

The parser is a server-side service responsible for serial-port ownership,
board protocol handling, and board commands. It runs independently of the
website and Controller/API, but does not connect to PostgreSQL.

- The Controller/API is the sole runtime owner of PostgreSQL connections.
  The parser requests the board registry and configuration snapshots from it
  and submits readings, diagnostics, connection events, and errors for storage.
- The Controller/API owns the database schema, migrations, seeds, E2E tooling,
  database tests, and all database reads and writes.
- The Controller/API keeps an in-memory cache of the last committed
  configuration snapshot for each board. PostgreSQL remains the source of
  truth; the cache is rebuilt at startup and refreshed after configuration
  changes.
- Only the parser opens configured udev symlink serial paths.
- Only the localhost Controller/API may invoke parser operations.
- The parser calls authenticated localhost Controller/API endpoints for
  registry/configuration requests and event submission. The Controller/API
  persists events and notifies clients after commits. The parser does not host
  client WebSockets.
- A failure involving one board or the Controller/API must not stop other boards'
  serial loops.

An example systemd unit runs the parser under a dedicated account with a
separate environment file. Its Linux installation and udev rules still need
verification on the target server, and the service must not be enabled for
hardware until registry synchronization and initialization are complete.

## Main components

1. **Board registry synchronizer** requests board definitions from the
   Controller/API and notices additions, changes, disablement, and soft
   deletion without a process restart. A board is keyed by its stable
   configured name and udev symlink, not a transient kernel port name.
2. **Per-board connection supervisor** discovers the symlink, opens the port
   at its stored baud rate, records state transitions, and reconnects unless
   maintenance-disabled or removed from the registry.
3. **Per-board command sequencer** serializes initialization and requested
   writes for that board. Different boards progress independently. No automatic
   retry is allowed unless the command is explicitly safe to repeat. A queued
   write is rejected rather than sent if its original serial port has closed or
   been replaced before the write begins.
4. **Protocol decoder and event submitter** turns complete newline-terminated
   messages into typed records, handles documented error parameters and
   scaled values, and submits valid messages and malformed input to the
   Controller/API for persistence.
5. **Controller client** requests registry/configuration and submits events
   and command outcomes over authenticated loopback HTTP. The Controller/API
   owns write transactions, change detection, durable event receipts, outage
   files, and client topic notifications. The parser does not own
   database-outage recovery files.
6. **Local command API** validates caller, board, state, and command requests;
   it returns write status and, for correlated developer tests, the matching
   reply, error, or timeout.
7. **Daily scheduler** sends the daily clock correction and current automatic
   schedule times at 06:00 UTC. It requests schedule data from the
   Controller/API and does not replace manually selected schedule times.

The schedule planner produces protocol commands without sending them. On
initialization it selects each manual schedule's stored times or today's
sunrise/sunset for automatic schedules; if today's sun times are unavailable,
it selects the most recent usable earlier day and reports the fallback. Daily
updates skip manual schedules and report missing current-day sun times instead
of falling back. The Controller/API provides the environmental board's active
zone schedules and sun times from a consistent database snapshot. The parser
caller reports initialization notices and delivers the initial commands.
At 06:00 UTC the parser requests a fresh daily plan for each initialized
environmental board, waits for previous command replies, and sends each
automatic schedule in sequence, waiting for its acknowledgement. Missing sun
times leave existing schedules untouched. The parser reports update outcomes
and notices to the Controller, which persists daily-schedule alerts and signals
clients. Clock and daily schedule synchronization wait for an in-progress
schedule edit rather than skipping it; schedule writes remain serialized.
Outcome delivery depends on the configured recovery mechanism.

On parser startup or board reconnect, the Controller/API supplies the current
committed configuration snapshot from its in-memory cache. A user configuration
change is committed to PostgreSQL first; the Controller/API then reloads the
complete snapshot for that board, refreshes the cache, and asks the parser to
apply it. The parser serializes the commands for that board and reports each
write, acknowledgement, error, or timeout to the Controller/API. If PostgreSQL
is unavailable, the Controller/API does not issue a configuration command
based on an uncommitted change; it follows its durable outage-recovery flow.

## Data and command flows

### Board input

```text
Arduino
  -> serial framing and line assembly
  -> protocol parse
    -> valid message: asynchronously submit typed event to Controller/API
    -> board error: submit the error event to Controller/API
    -> malformed line: submit raw diagnostic to Controller/API
  -> Controller/API validates and commits, or durably stages during a database
     outage; it signals authorized client topics only after commit
```

Measurement and equipment-state deduplication compares the typed value for
the same board and source, not the board timestamp. The first value after a
parser start or board reconnect is always recorded. Board errors, device
information, and malformed lines are not deduplicated.
Zone measurements and fan, heater, humidifier, and light states carry the zone
identity known when received, including in recovery records; unknown identities
remain unassigned. Identity changes count even when the reported value does not.
Database events are ordered per board by the Controller/API. A value enters
the deduplication cache only after its write succeeds, so a failed write
cannot suppress a later identical reading. An unchanged value does not
trigger a change notification.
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
reports completed configuration. Receipt of `ready` triggers initialization.
Command names include the board type, and formatting validates field types,
documented ranges, and the calendar date before appending the newline.
`sim://` transports connect only to loopback TCP addresses and require
`SIMULATOR_ENABLED=1` plus `NODE_ENV=development` or `test`; production
and unspecified environments refuse simulator connections.
The simulator control API listens on loopback. `GET /boards` lists simulated
boards and their ports; `POST /boards/{name}/action` accepts `send` with
`line`, `disconnect`, or `silent` / `skipCfgok` with a boolean `enabled`.
Its default boards match the E2E seed. Unsupported commands explicitly return
`U101` and are logged. Each simulated board sends `ready` on connection.
Successful commands return `ok` before any data reply, while failures return
an error. Plant and environmental `dn` returns `ok` followed by `cfgok`.
On reconnect, simulated configuration is cleared; window position is retained
as physical state rather than treating reconnection as a window movement.
`GET /boards/{name}/commands` returns the last 1,024 received commands with
their connection numbers and the count dropped from history, allowing tests to
verify initialization order and reconnects.
Window zone and temperature settings are retained until reconnect, with
`W001` for an open threshold no higher than its close threshold. They do not
yet drive simulated automatic motion.
The physical window board has linked access to environmental information;
the server selects its zone with `sz` and does not invent a temperature
forwarding command.
The simulator retains plant settings, pump and environmental equipment wiring,
and I2C sensor addresses for their documented device-information replies.
DHT22 information remains unsupported by the current simulator. The updated
reference specifies an empty final I2C field, including its preceding separator;
simulator support remains to be implemented. Unsupported information types
return `U101`.

### Board initialization

Every successful serial open starts a fresh initialization generation. After
`ready`, the parser must send `ts` using UTC. After the clock's `ok`, it
requests and validates the Controller/API's cached configuration,
then sends its commands sequentially, awaiting `ok` or an error for each.
Plant and environmental boards receive `dn` and must return `ok` then `cfgok`; window
boards complete after their final `ok`. Normal readings and user commands are
gated until initialization completes. An unsolicited `cfgok` is recorded as
an unparsed diagnostic rather than a successful configuration.

On configuration, command, or timeout failure the parser reports the failure,
closes the connection, and retries on a later discovery cycle rather than
replaying uncertain commands on the same connection. Readiness and each reply
have a 30-second timeout. Successful initialization and warnings are reported
to the Controller. Configured parser and Controller recovery journals retain
these status notifications across their respective outages; alert refresh
delivery after commit remains best-effort.

A disconnect invalidates outstanding initialization work. A reconnect always
requests a fresh configuration snapshot from the Controller/API rather than
resuming a partial send. The user confirmed that a board's configuration is empty after its USB
connection is reopened. Other boards continue reading while one board initializes.

The Controller/API builds the plant snapshot from a repeatable-read database
transaction and formats commands for active plants and their soil-moisture
sensors, relay expanders, and configured reading intervals. Plants without an
enabled sensor on the board are omitted with notices; invalid required sensor
values fail the plan. Confirmed plant identities are captured with subsequent
moisture readings. The target plan must also include explicitly configured
watering, pump, valve, and tank-level hardware and settings using the documented
commands; absent configuration produces no invented entries. This part is not
implemented in the current runtime, and website/mobile configuration controls
remain out of scope for now.

The environmental planner uses one consistent Controller/API database snapshot
and plans relay expanders, active zones, settings, schedules, and enabled
equipment and sensors assigned to that board, including one-stage heaters
with zeroed stage-2 fields. Missing board or zone assignments are reported
and omitted; invalid required fields and
duplicate database device IDs for the same type fail the plan. I2C addresses use
two hexadecimal characters, optionally prefixed by `0x` in stored configuration;
commands send the two hexadecimal digits as separate fields while information
replies return one two-character field. Missing required
settings or schedules fail the plan. Review the planners and simulator against
the hardware before deployment.
Daily plans include captured zone identities. Before sending any daily
schedule, the parser verifies every command against the currently initialized
board's identities and checks again during delivery. An identity mismatch
fails the update instead of applying a schedule to the wrong zone ID.
Successful initialization and daily updates report the acknowledged temperature
schedule commands and their captured board and zone IDs with their status.
Failed or partially sent updates do not claim a successful observation.
Recovery records preserve this data, but it does not by itself establish the
board's current schedule. Live diagnostics expose a generation token for the
known initialized temperature schedules; the parser invalidates it on an
untracked temperature command, zone change, uncertain schedule write, default
configuration, or reconnect. Successful daily updates retain unaffected known
zones in the matching generation snapshot.

The window board requests configuration with `ready`; resend its saved
settings, with an `ok` received for each command. The reference does not
specify a separate `dn`/`cfgok` exchange for this board. The Controller
formats the active zone, temperature thresholds, and automatic-mode flags.
It rejects unavailable boards, missing or deleted zones, missing window
settings, and missing or invalid thresholds rather than planning a partial
configuration.

An environmental board may send `dfcfg` after starting without configuration
and falling back to defaults. This must open an alert and display an indicator
on the ADMIN board view; `cfgok` indicates the configured state and clears
them. The parser submits both transitions to the Controller/API, which
persists them in per-board order before reconciling and notifying clients.
Recovery records retain both events; a controller monitor reconciles stored
transitions when notifications are missed.

### Controller notifications

The parser submits typed records to the loopback Controller/API at
`POST /internal/parser/events`, default
`http://127.0.0.1:8781/internal/parser/events`, using
`{ eventId, type, record }` for `reading`, `unparsed`, `connection`, and
`commandOutcome` events. A command-outcome record contains `device`, optional
`boardId`, `operation` (`write` or `test`), the exact `command`, `outcome`,
optional parsed `message` for a test reply or board error, and an ISO-8601 `at`
timestamp. Writes report `written` or `writeFailed`; tests report `reply`,
`boardError`, `timeout`, or `disconnected`. The parser emits outcomes
asynchronously after the serial operation and retains them through the same
recovery path as other events. The Controller persists them in
`parser_command_outcomes` and publishes diagnostics refreshes.
The Controller validates the event against the shared parser protocol, commits
it through its event store, handles mapped notifications, and replies
`{ accepted: true, changed, notificationsHandled: true, persistence: "committed" }`.
If Controller recovery storage is configured during a database outage, it
returns `persistence: "staged"` after durable staging without claiming a
change. If an older
Controller omits `notificationsHandled`, the parser sends a separate `change`
or `alert` notification after event acceptance. Initialization and daily
schedule status notifications use stable IDs and retain their legacy payload
shape. When configured, Controller recovery stages these statuses before
acknowledging a database outage and replays them in board order. Other status
notifications report board state or the Controller/API link. Refresh delivery
is best-effort.

The parser-owned `RecoveryJournal` retains and retries events until the
Controller/API accepts them; the Controller separately owns recovery for
accepted events. If either recovery journal is unset, submissions it would
have retained can fail without retry. Event IDs, board timestamps, receive
times, and captured identities remain stable across retries.
Requests use a separate random `PARSER_NOTIFICATION_SECRET` in
`x-ezgreen-parser-secret` and refuse redirects.

### Controller/API commands

An opt-in API listens on `127.0.0.1` at `PARSER_API_PORT` (default
8782) when `PARSER_API_ENABLED=1`. `GET /internal/diagnostics` requires exactly
one `x-ezgreen-parser-api-secret` header matching `PARSER_API_SECRET`, a
separate random secret from `PARSER_NOTIFICATION_SECRET`. It returns `boards`
from the collector snapshot and `controllerState` (`connected`, `disconnected`,
or null when unknown). Board status describes the serial connection; a separate
`initialization` field reports the current initialization phase when known.
`maintenanceDisabled` reflects the persistent board registry.
`POST /internal/test` accepts `board`,
`command`, an optional expected `boardId`, and an optional `plantId` with the
board ID. It validates the command against the board protocol and waits for its
test result. `POST /internal/command` also accepts an optional `zoneId` or
`plantId` with `boardId`, validates any canonical command for that board, and returns `{ status: "written" }` only
after the serial write drains; this is not board confirmation.
The plant guard permits only a range update for the same initialized plant,
sensor location, and calibration, rechecked immediately before the serial write.
The zone guard permits manual zone controls, automatic flags, and zone
temperature, humidity, light, and interval settings only for the matching
initialized zone.
`POST /internal/maintenance` accepts `board`, `disabled`, and an optional `boardId` and waits
for the parser to close or reopen the board connection. These POST routes
require JSON and the same API secret. Only the trusted controller should call
this API, and it must authorize its own callers before forwarding requests.
Invalid commands return 400; unavailable boards return 409.
When a test includes a board ID, the parser rejects a mismatch before writing,
rechecks it at the queued write, and does not report a reply for a replacement board.
An expected plant ID additionally requires a plant moisture test whose database
sensor ID matches that plant in the parser's initialized configuration.
`POST /internal/clear-error` accepts a board ID, a supported clear command, and
the matching initialized plant or zone identity. It serializes against other
board operations, waits for the board acknowledgement, and removes matching
reported errors from the parser's diagnostic snapshot only after confirmation.
`POST /internal/remove-plant` accepts a board ID, moisture sensor ID, and
matching initialized plant identity. Acknowledgement is required before
removing the initialized sensor identity and matching diagnostic errors.
`POST /internal/add-plant` accepts the initialized plant identity, calibration,
moisture range, and optional pump and valve setup. It acknowledges each
command, disables watering before reconfiguring an existing sensor (or
immediately after adding a new one), and does not re-enable watering. A
configuration change invalidates the watering-enable fingerprint until the
board is initialized again.
`POST /internal/watering` accepts the board and plant identities, moisture
sensor ID, and an enabled flag. Enabling also requires a fingerprint of the
committed configuration, matching the initialized board configuration, and
complete initialized pump and valve assignments. These guards are rechecked
before the queued write. The response means only that the write drained, not
that watering or hardware movement was confirmed.
`POST /internal/window-mode` accepts a board name and ID, one position
(`f`, `s`, or `t`), and an `automatic` boolean. It reserves that board,
waits for earlier replies, writes and acknowledges both `am` settings in
order, then requests `sa`. It reports confirmation only when both returned
flags match; the `sa` reply has no board timestamp, so stored device time is
null and receive time is kept separately. A mismatch, timeout, board error, or interrupted write is
explicitly unconfirmed. While reserved, other commands and tests are
rejected and daily clock synchronization waits. This operation does not
persist settings and must only be invoked after the Controller has committed
and refreshed the board configuration.
`POST /internal/window-move` holds the same reservation while switching the
requested window to manual, confirming both flags with `sa`, then sending
and awaiting the acknowledgement of `cw`. If manual mode is unconfirmed,
`cw` is never sent. An acknowledgement means the command was accepted, not
that physical movement completed. A missing acknowledgement or interrupted
write leaves the movement outcome uncertain and must not be retried
automatically.

The Controller/API requests a command by stable board name. The parser rejects
unknown, disconnected, maintenance-disabled, or otherwise unavailable boards
before writing. Accepted commands enter only that board's ordered sequencer.
The board pauses normal buffer-filling while it processes each command. For
test requests, wait for that request's `ok` and then its data reply; a matching
board-reported error can be the result. Without the preceding `ok`, a
reading is ordinary unsolicited data. Allow one outstanding test per board. Return
`reply` (HTTP 200) or `boardError` (HTTP 422), `timeout` (HTTP 504) after 30
seconds without a response, and `disconnected` (HTTP 409) if the board drops.
Timeout does not create an alert or automatically reconnect the board.
Reject a test as busy while earlier command acknowledgements or data replies
are pending. If an earlier reply cannot be attributed or times out, reject
tests until the board reconnects. Daily clock writes wait for an active test.
Because replies have no request ID, a late reply can be mistaken for a later
test; the user accepts this limitation for the current single-operator use.
Request IDs may be added to the firmware later. Inbound messages continue through
normal storage and notification handling. The Controller/API forwards these
operations through ADMIN-only routes; application action-to-command mapping
remains separate.

For a connected, initialized board with at least one enabled in-scope sensor,
monitor output from the board as a whole. If there is no output or test
initiation for 30 seconds after initialization or the last activity, show a
board-status warning without an alert notification; after another 30 seconds,
raise an alert. Suppress the watchdog while a test is pending and stop it when
the board is no longer eligible. The board independently cycles through
sensors; no particular sensor is required to be next. Tank-level sensors are
excluded. Raw serial bytes, including incomplete lines, reset the timer.
Eligibility comes from the successfully applied initialization plan. The
Controller's diagnostics monitor reconciles full inactivity alerts and
publishes alert refreshes after database writes. The status-only warning is
available in live diagnostics. Refreshing eligibility after future
configuration changes and durable outage handling remain open.

## Persistence and availability

The Controller/API is the only service that connects to PostgreSQL. It owns
the schema, configuration snapshots, sun-time fetching and storage, event
transactions, deduplication receipts, recovery files, retention, and database health. See the
[Controller/API design](../controller-api/design.md) for its schema and
transaction responsibilities.

The parser requests registry and board-configuration snapshots and submits
typed readings, diagnostics, and command outcomes over authenticated loopback
HTTP. It keeps serial collection independent of Controller/API availability
and may retain unaccepted events in its own recovery journal. The Controller/API
acknowledges an event only after committing it or durably staging it in its own
recovery area. Both queues preserve stable IDs and report storage and replay
failures.

The parser requests the sun-time and schedule data needed for board
initialization and daily updates from the Controller/API. It does not fetch
sunrise/sunset data from the internet or query storage itself.

**Migration status:** PostgreSQL access, registry/configuration loaders,
sun-time fetching, and the event store now live in the Controller/API. Board
configuration snapshots are delivered to the parser. Parser and Controller
recovery journals retain unaccepted and accepted events respectively; CT-025
and CT-026 track remaining recovery and integration work.

## Diagnostics and lifecycle

Expose per-board state, current port path, whether it has connected since
parser start, latest message per source, and source errors until cleared.
The current collector snapshot keeps reported errors separately by parsed
source and code, including across disconnects, while clearing ordinary
readings on disconnect. A confirmed clear command removes reports for that
plant or environmental device; other source errors remain. Unstructured error
details do not identify separate sources.
Submit connect/disconnect events and malformed input with raw control
characters, reason, timing, port path, and chunk size. Report the
Controller/API link separately from board connection state; the Controller/API
reports its database availability.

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
- Controller/API retention and cleanup policy (CT-027).
- Retry delay/backoff and operational limits for repeated initialization
  failures; command retries remain prohibited unless explicitly safe.

## Requirement traceability

Primary coverage: PAR-001–PAR-034. Serial format and command semantics are
defined by [GreenhouseCommands.md](../GreenhouseCommands.md), not duplicated
here.
