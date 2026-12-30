# Parser Tasks

Implements [requirements.md](requirements.md) and [design.md](design.md) in
`ezgreen-parser`. The Controller/API owns all runtime database access and
database tooling; the parser project owns the shared protocol module and board
simulator.

## How to use this list

- `[ ]` to do, `[x]` done, `[B]` blocked on a decision listed under
  "Blocked decisions". Work on a blocked task only up to the point the
  decision is needed.
- Internal technical shapes (endpoint routes, payloads, table layouts,
  timeouts) are decided inside the task that needs them and then written into
  [design.md](design.md) before the task is marked done.
- Folders ending in `-old` (`ezgreen-web-old`, `testsite-old`) are reference
  only and are never changed or used by the final code.
- Unit tests use Vitest. Each task adds its own unit tests; the test sections
  at the end list the cross-cutting suites.

Build order across projects: parser setup, protocol, and simulator work first,
then the [Controller/API tasks](../controller-api/tasks.md), then the
[website tasks](../website/tasks.md) and
[mobile tasks](../mobile/tasks.md). End-to-end tests come last.

## 1. Setup

- [x] **PT-001 Review the earlier partial code.** Review the unfinished
  board-initialization work in `src/collector.ts`,
  `src/main.ts`, `src/serial/serialProtocol.ts` (`cfgok`),
  `src/serial/serialUsb.ts`, and `src/serial/devices.config.ts` against
  PAR-021, PAR-022, and PAR-030. Keep what fits, list what must change, and
  fold the changes into the tasks below.
  Done when: `npm run typecheck` passes and the review notes are recorded in
  this task.
  Review: the untracked `src/db/boardConfig.ts` draft was removed because it
  was unused and superseded by the schema-specific `plantConfiguration.ts`,
  `environmentHardware.ts`, and `windowConfiguration.ts` planners. Do not
  revive its stale table queries; initialization should build on the current
  planners and combine configuration into one consistent snapshot.
  At review time, `collector.ts` and `main.ts` did not invoke the registry:
  boards were hard-coded, opening a port immediately reported connected, and
  there was no clock sync, configuration sequence, retry, or initialization
  gate. Registry reconciliation is now PT-050; supervision and initialization
  remain in PT-051–PT-055. The
  Protocol parsing originally conflated `cfgok` with a generic `ready` state;
  PT-030 now represents configuration completion separately. Initialization
  handling remains in PT-053. `serialUsb.ts` has no initialization state;
  the missing exported `BoardType` used by the draft has been added.
  PT-050 removed the static `devices.config.ts` list.
- [x] **PT-002 Add Vitest.** Add Vitest with `test` and `test:watch`
  scripts and a `test/` folder layout for unit and integration tests.
  Done when: `npm test` runs an example test.
- [x] **PT-003 Configuration.** Read settings from the environment:
  Controller/API URL and shared parser secret, the parser command API port
  (loopback only), and the simulator switch (PT-040). Do not configure
  PostgreSQL or sun-time fetching in the parser. Remove `WS_PORT`. Update
  `.env.example` and the README.
  Done: simulator, Controller/API, shared secret, and optional command API
  settings are read from the environment; the API binds only to loopback.
  WebSocket settings and parser PostgreSQL/sun-time settings are removed from
  `.env.example`; the main runtime does not open PostgreSQL or start the
  sun-time updater. SQL-backed planners and tests now live in the Controller.

## 2. Database ownership

The parser has no database schema, connection, query, migration, seed, or
database-test tasks. These belong to the Controller/API under
[CT-004](../controller-api/tasks.md). Parser code submits events through an
authenticated Controller/API endpoint. Configuration snapshot requests and
Controller-owned outage recovery remain under CT-026 and CT-025.

## 3. Protocol

- [ ] **PT-030 Protocol module.** One module that formats every command and
  parses every reply in [GreenhouseCommands.md](../GreenhouseCommands.md)
  for plant, environmental, and window boards, with scaled-value conversion,
  receive time, and board timestamps where present (PAR-005, PAR-014). Export it so `ezgreen-controller`
  can use the same formatter (API-016), for example as a local package
  dependency.
  Progress: the typed formatter is exported as `ezgreen-parser/protocol`;
  earlier protocol coverage predates the updated reference and must be
  reconciled and tested, including database IDs, `cs`, `aw`, `zL`, window
  `sa`, DHT22's empty address field, and case-sensitive formats. `ok` is a receipt
  acknowledgement, `ready` is a configuration request, and `cfgok` is a
  separate configuration-complete message. Default/configured   transitions are
  stored and reported to the Controller/API. Application action mapping remains
  CT-021; sending initialization plans remains PT-053.
- [ ] **PT-031 Error codes.** Parse every `P###`, `E###`, `W###`, and
  `U###` code with parameters read per the code's parameter column and the
  description from the command reference (PAR-014). Keep the existing
  historical error-code changes listed in the requirements. Reconcile the
  updated ID parameters and E026/E027 recovery without reinterpreting
  historical stored errors.
  Progress: `E022` and `E023` parse and simulate the documented zone ID.
  `E027` reports the automatic timer-mode fallback and its recovery; previously
  stored descriptions and queued records remain unchanged. Current plant
  and environmental error descriptions use the documented sensor, actuator,
  and ID terminology, including the E026 recovery instruction; previously
  queued descriptions remain replayable.
- [x] **PT-032 Zone configuration reply.** Parse `dZ` with documented field
  order, scaling, time and mode validation, and flags. Existing recovery
  records retain their original raw representation. Revalidate against the
  updated reference, including its database zone ID and exact field count.
  Done: current replies validate the database zone ID, field count, time
  ranges, scaled values, flags, and lighting mode. Recovery retains previously
  captured raw and typed representations without reinterpreting their fields.
- [x] **PT-033 Line framing and unparsed lines.** Assemble lines from
  serial chunks and store unparsed lines with raw text, reason, board, port
  path, time since the previous read, and chunk size (PAR-015, PAR-026).
- [ ] **PT-034 Protocol identity and recovery.** Use database sensor,
  actuator, and zone IDs from the updated reference throughout initialization,
  event submission, test correlation, error clearing, removal, and diagnostic
  caches. Keep plant association in the Controller/API; do not infer a plant
  from an old plant number or a later sensor assignment. Test stale assignments,
  sensor reassignment, reconnects, and delayed events. Existing exploratory
  plant-add changes are incomplete and must be reconciled before use.
  Progress: shared command formatting/parsing now uses the documented sensor
  IDs for moisture and environmental reads; `cs`, `zL`, stage-based `zT`, and the revised
  I2C-reply address shape are parsed and simulated. The Controller's plant
  configuration snapshot now keys moisture identities by database sensor ID.
  Migration 038 stores moisture/error sensor IDs separately from legacy plant
  numbers and permits timestamp-free `sa` state. Complete live operation
  guards, other error-ID mappings, stale/reassigned identity cases, and
  hardware verification remain open.

## 4. Board simulator

- [x] **PT-040 Serial transport switch.** Put the serial port behind a
  transport interface. A board whose port path starts with `sim://` uses a
  local TCP connection to the simulator instead of a real port. This is
  only allowed when the simulator switch is on (PT-003), never in
  production.
- [ ] **PT-041 Simulator.** A command-line tool in this project that runs
  one or more simulated plant, environmental, and window boards. Each
  simulated board accepts commands from the protocol module, replies to
  `ts`, configuration commands, `dn` (with `ok` then `cfgok`), test requests, and
  `sa`; sends readings and equipment states on a timer; and can be told to
  send a specific reading or error code, drop the connection, stay silent,
  or skip `cfgok`. It can be controlled from tests through a small local
  control API.
  Done when: the parser connects to simulated boards and stores their
  readings, and a test can make a board send `P007` on demand.
  Progress: the loopback simulator, control API, periodic readings, selected
  configuration and test commands, plant, environmental equipment, and I2C sensor
  device-information replies, command history across reconnects, and error
  injection are implemented and tested. Window temperature and zone settings
  are stored and invalid thresholds return W001; automatic motion is not modeled.
  The simulator retains `aw` calibration fields and answers `di;w`; broader
  reconciliation with the updated protocol and physical boards remains.
  Plant relay expander counts, read interval, watering flags, and valve actuator
  IDs are retained by the simulator. Configured valves can be updated by
  sensor ID and removed by actuator ID. Pump assignments can be updated and
  reported for configured plants and pumps. Missing-valve update/removal
  responses remain unsupported rather than being treated as hardware behavior.
  Environmental temperature, humidity, and lighting schedules are retained
  per zone and removed with their zone or when the board reconnects.
  Per-zone automatic cooling, heating, humidity, and lighting flags are
  retained and reset the same way.
  Zone cooling and heating thresholds, humidity targets, light thresholds,
  and reading intervals are retained; invalid heating or cooling ranges
  receive E022 or E023 without overwriting the saved settings. Duplicate zone
  additions receive E003 without changing the existing zone, and manual
  zone controls reject nonexistent zones rather than emitting false states.
  Direct plant and environmental relay commands retain simulated states for
  inspection through the control API, reset on connection. The simulator does
  not validate relay existence or claim actual hardware state.
  On each simulated connection, the board sends `ready`; successful
  commands receive `ok` before any data response, while failed commands return
  errors. The simulator answers plant/environment `dn` with `ok` then `cfgok`.
  Remaining commands and device-information types explicitly report unsupported;
  full configuration handling remains.

## 5. Connections and initialization

- [x] **PT-050 Registry sync.** Request boards from the Controller/API and pick up
  added, changed, disabled, and soft-deleted boards without a restart.
  Remove the hard-coded board list (PAR-021).
  Done: the collector requests the authenticated Controller/API registry at
  startup and on each discovery
  cycle, reconciles added/changed/disabled/soft-deleted boards, and keeps
  using the last successful registry when the Controller/API is temporarily
  unavailable. Configuration updates close affected connections before
  reconnecting; tests cover live changes and registry read failures.
- [x] **PT-051 Connection supervisor.** One supervisor per board: find its
  udev symlink, open it at the stored baud rate, track the connection
  states in PAR-012, record connect and disconnect events, and reconnect
  automatically unless disabled. One board's failure, or a Controller/API outage,
  does not stop the others (PAR-010–013).
  Done: each configured board is reconciled and opened independently;
  discovery and open failures are reported without blocking other boards,
  and the periodic scan reconnects disconnected boards. Snapshots include
  every registered board, including ones never connected, plus maintenance
  state. Simulator tests cover a single-board open failure and other-board
  availability, discovery failures, and disconnect/reconnect behavior.
- [x] **PT-052 Command sequencer.** Per-board queue that writes one command
  at a time in order; different boards run independently; no automatic
  retry unless a command is marked safe to repeat (PAR-009, PAR-020).
- [ ] **PT-053 Board initialization.** After every serial open, wait for
  `ready`, then set `ts` (PAR-022) and request
  the board's full configuration snapshot from the Controller/API and send it through the
  sequencer (only active plants, and only enabled devices that have a
  board), then for plant and environmental boards send `dn` and wait for
  `ok` followed by `cfgok` before collecting data and reporting success. On failure, keep
  the board uninitialized, send an alert, and retry (PAR-022, PAR-030,
  API-033).
  Progress: plant-board settings and active assignments can be loaded as a
  consistent, validated command plan with the corresponding planned moisture
  identities; missing moisture sensors are omitted and reported. Enabled
  water-level sensors, pumps, plant assignments, and valve settings are included.
  Watering is enabled only after a complete configuration and explicit Controller
  deployment opt-in; physical-board
  validation remains. A separate environmental
  configuration planner combines zones, expanders, sensors, equipment, settings,
  and schedules in one database snapshot. Missing settings or unusable automatic
  schedule times fail explicitly; fallback sun times and omitted hardware are
  reported. The parser now fetches and validates cached snapshots, waits for
  each acknowledgement and `cfgok`, gates readings until completion, and
  reports failures and notices. A failed attempt closes the connection before
  retry. Simulator and Controller/PostgreSQL integration cover this path;
  physical-board verification remains. Configured recovery journals retain
  status events across outages. The initial clock command now waits for `ready`.
- [ ] **PT-054 Window board initialization.** When the window board requests
  configuration with `ready`, resend its saved settings and handle each `ok`
  or error. Its protocol does not specify a `dn`/`cfgok` completion exchange.
  Progress: a repeatable-read planner produces the zone, thresholds, and
  automatic settings and is tested with the simulator. The parser sends them after `ready`
  and awaits each `ok` or error without `dn`. Configured recovery journals
  retain status events across outages; physical-board verification remains.
- [ ] **PT-055 Daily 06:00 UTC update.** Send UTC `ts` to every connected board
  at 06:00 UTC, plus `Tt`, `Ht`, and `sL` with the relevant sun times for each zone
  schedule set to automatic. Manual schedules are never overwritten. If
  today's times are missing, follow the fallback in PAR-031.
  Progress: a tested schedule planner selects manual and automatic times and
  reports missing or fallback sun times. Its database loader now resides in the
  Controller/API. The parser sets `ts` after each
  serial open and has a 06:00 UTC clock-sync scheduler with simulator
  coverage. Initialization delivers the planned schedules. The Controller
  exposes an authenticated daily schedule plan, and the parser validates and
  sends the plan sequentially after earlier replies. Plans carry zone IDs and
  are rejected before sending when a zone differs from the initialized board.
  PostgreSQL-to-simulator
  coverage verifies that manual schedules are not sent. The Controller persists
  alerts for missing sun times and delivery failures, and closes them after a
  clean update. Configured recovery journals retain status events across
  outages. UTC schedule conversion and overnight transitions have automated
  coverage. Solar-day selection uses the UTC date. Physical-board verification
  remains open.
- [ ] **PT-056 Sun times.** Move sun-time fetching and storage to the
  Controller/API; the parser requests needed sun-time data through its API.
  Keep a rolling 30 days from today, fetch only missing days, and retry failed
  days (PAR-028). Internet loss must not affect anything else.
  Progress: the Controller owns the tested 30-day updater and includes sun
  times in initialization plans. The parser requests and delivers the daily
  automatic plan; reporting and configuration-mutation coordination remain
  under PT-055.
- [x] **PT-057 Maintenance disable and resume.** Stop reading, close the
  port, and do not reopen it until resumed; report "disabled for
  maintenance" separately from "disconnected" (PAR-008, API-023, API-024).
  Done: ADMIN maintenance requests persist `maintenance_disabled` on the
  active board row before forwarding to the parser. The parser closes the
  port and honors the registry state on each refresh and after restart.
  Commands are rejected while disabled; parser failure after the Controller/API
  update returns an explicit partial failure rather than claiming release.
- [ ] **PT-058 Board output watchdog.** For connected, initialized boards
  with enabled in-scope sensors, show a status-only warning after 30 seconds
  without board output or test initiation, and raise an alert after another 30 seconds.
  Suppress the watchdog while a test is pending; a test timeout is visible only
  to its requester. Reset inactivity after initialization, any board output, or
  test initiation. Monitor board-wide activity, not a per-sensor deadline, and
  do not monitor boards without enabled in-scope sensors (PAR-034).
  Progress: raw output resets the watchdog; live diagnostics exposes its
  status, and the Controller reconciles alerts while diagnostics is available.
  Configured tank sensors count toward eligibility during initialization.
  Refreshing eligibility after configuration changes and durable outage handling remain.
- [ ] **PT-059 Watering and tank configuration.** Support the documented
  commands and readings for explicitly configured watering and tank hardware,
  without inventing configuration or commands when no setting exists. The
  Controller supplies committed configuration; the website and mobile app do
  not expose controls to populate it yet. Enabled tank sensors now initialize
  from stored locations and calibrations, with PostgreSQL-to-simulator reading
  persistence tested. Enabled pumps and available plant assignments and valve
  settings are configured. Watering is first disabled, then enabled only when
  saved as enabled, both pump and valve configuration are complete, and the
  Controller deployment explicitly opts in. The parser rejects an
  initialization plan that omits an explicit watering-disable command for
  any configured plant. The guarded live plant-add operation also waits for
  the disable acknowledgement before reporting success; a failure leaves the
  physical outcome unconfirmed. Guarded live watering writes require the
  initialized board and plant identity; enabling also requires unchanged,
  complete initialized pump and valve configuration. Uncertain changes are
  inhibited from reconnect enablement by the Controller's persistent pending
  flag. Physical-board validation and client controls remain.
  The confirmed `pv` format intentionally omits the serial bus. It identifies
  the moisture sensor and valve actuator by their database IDs. The website
  will enable watering, after which `pe` turns it on for the Arduino.

## 6. Event submission

- [ ] **PT-060 Submit every message type.** Submit all documented readings,
  equipment states, window positions, device information,
  diagnostics, and board errors to the Controller/API for validation and
  persistence (PAR-016, PAR-017). The parser must not connect to PostgreSQL
  or decide whether a database write or change notification succeeded.
  Progress: the runtime now submits reading, diagnostic, and connection
  records to the authenticated Controller endpoint; the Controller stores
  them through its event store. SQL-backed parser configuration and sun-time
  modules have moved into the Controller. Updated Controllers own post-commit
  reading and board-alert notifications; Controller-owned outage staging
  remains incomplete.

## 7. Command API and notifications

- [x] **PT-070 Remove the WebSocket server.** Delete `wsSink.ts`,
  `ws/protocol.ts`, and the `ws` dependency (PAR-007).
- [x] **PT-071 Local command API.** A loopback-only HTTP API used only by
  the Controller/API: send a command to a named board, run a test request,
  disable and resume a board, and read board status and diagnostics.
  Commands to unknown, disconnected, or disabled boards are rejected with a
  reason (PAR-007, PAR-018, PAR-025). Record the routes and payloads in
  [design.md](design.md). The API is opt-in, authenticated, and binds only to
  loopback. Canonical commands are serialized per board; write success means
  only that the serial write drained, not that the board confirmed it.
- [ ] **PT-072 Test-request replies.** Return the matching reply, error,
  or timeout to the test request that asked for it (PAR-019). Wait for `ok`
  and then the requested reading, or return a matching board error instead;
  use a 30-second timeout, without an alert
  or automatic reconnect. Serialize tests per board. The user accepts the
  risk of confusing a late reply with a subsequent test for now; request IDs
  may be added later. The authenticated loopback endpoint returns `reply`,
  `boardError`, `timeout` (HTTP 504), or disconnect results. The Controller/API
  has an ADMIN parser-test client and route, plus moisture, water-level, and
  environmental sensor test actions; other device-specific test actions remain.
  Direct moisture and water-level `cs` tests correlate errors by sensor type
  and database ID. Read-only tank, pump, valve, and pump-assignment queries
  are available through the parser test API. Generic physical watering
  commands remain blocked; the guarded watering endpoint is described in
  PT-059.
  Environmental sensor replies and sensor errors match the first command
  argument (`s#`). Device test requests may carry an expected board ID, checked
  before and at the queued write; a same-name replacement is rejected. A
  direct `cs` test reply is returned to its requester without a false
  persisted-data notification. A moisture test can also require the
  initialized plant identity. The
  parser rejects a test while
  prior command replies are pending and waits to send daily clock updates
  until an active test finishes. Unattributable or timed-out earlier replies
  prevent further tests until reconnect.
- [ ] **PT-072A Window mode sequencing.** The authenticated parser API can
  reserve an initialized window board, acknowledge both mode writes in order,
  and verify the resulting flags with `sa`. Failures remain unconfirmed;
  concurrent commands and tests are rejected while clock synchronization waits.
  The Controller now persists and refreshes per-window modes, and movement
  requests keep the reservation through manual confirmation and command
  acknowledgement. The Controller handles bulk mode changes as individual
  operations. Physical-board validation remains.
- [ ] **PT-073 Controller event client.** Submit readings, diagnostics,
  connection-state changes, board errors, and command outcomes to the
  Controller/API for validation and persistence. The Controller/API sends
  client refreshes only after committing data and handles persistence failures
  as alerts. Keep serial reading and board commands nonblocking
  (PAR-017, PAR-027, PAR-032, PAR-033).
  Record the payload shape in [design.md](design.md) and in the
  Controller/API design.
  Progress: the runtime submits reading, unparsed-line, and connection records
  to the authenticated Controller endpoint and awaits acceptance. When the
  Controller handles post-commit notifications, the parser does not duplicate
  them; older Controllers still receive separate notifications. Non-connection
  storage failures can produce Controller alerts that close when the same
  event commits, excluding recognized rejections and connection outages.
  Command outcome submission and complete Controller-owned outage staging remain.
- [ ] **PT-074 Diagnostics state.** Keep per board: state, port path,
  whether it has connected since start-up, and the latest message per
  source, where a source's error stays shown until it clears (PAR-025).
  Report the Controller/API link status (PAR-027). The collector separately
  retains reported errors by parsed source and code across normal readings and
  disconnects. Confirmed plant removal and plant/environment error-clear
  commands remove matching sources from the diagnostic snapshot; error details
  without parsed source fields cannot identify distinct sources. The opt-in
  local API now exposes Controller/API link status rather than parser database
  state. Initialization phase is exposed. `dfcfg` and
  `cfgok` are retained as the latest reported configuration status.
- [ ] **PT-075 Parser event recovery.** Keep a parser-owned durable journal
  for events the Controller/API cannot accept. Replay with original IDs,
  timestamps, and captured identities until the Controller commits or durably
  stages each event (PAR-033; CT-025).
  Progress: `RecoveryJournal` preserves event IDs across retries and restart,
  rejecting conflicting records and damaged files. Board queues replay
  independently while preserving each board's order. Linux storage and
  sustained-throughput validation remain.

## 8. Deployment

- [ ] **PT-080 Linux service.** Build output, a systemd unit for the
  GMKtec server, and documented udev rules that create the board symlinks
  (PAR-001, PAR-010).
  Progress: an example unit and udev guidance are prepared but have not been
  verified on the Linux server. Do not enable the service until registry
  synchronization and safe initialization are complete.

## 9. Unit tests

Each task above adds unit tests for its own code. These suites must exist
before the parser is considered done:

- [ ] **PT-090** Every documented reply and error code parses to the right
  result and description, including scaled values and malformed lines.
- [x] **PT-091** Every documented command formats exactly as the command
  reference shows, including case and field order. The command catalog is
  covered by exact-output and round-trip tests.
- [x] **PT-093** Daily schedule logic: automatic schedules get today's sun
  times, manual schedules keep their times, and the missing-sun-times
  fallback works.
  Verified in Controller schedule tests for UTC dates, cross-midnight sun
  times, process time-zone changes, manual schedules, and missing-sun-time
  fallback. Daily outcomes reach the Controller; configured recovery journals
  retain daily status during outages.
- [x] **PT-094** Controller client delivery: authenticate loopback requests,
  time out without blocking serial reads, and report failed delivery.

## 10. Integration tests (simulator + Controller/API)

Run against simulated boards (PT-041) and a stub Controller/API that records
requests. Database integration tests live in `ezgreen-controller`.

- [ ] **PT-095** Several boards at once; unplug and replug; one misbehaving
  board does not stop the others.
  Progress: a two-board simulator test verifies that another board keeps
  collecting readings during a disconnect, then reconnects the first board with
  an explicit discovery pass and manual configuration. A separate two-board
  simulator test exercises automatic registry discovery and full initialization:
  a board missing `cfgok` retries while the healthy board collects readings and
  answers a sensor test, then initializes after the simulated fault clears.
  Physical-board and full Controller/API integration remain.
- [ ] **PT-096** Initialization: `ts` and full configuration are sent on
  first connect and after every reconnect; `dn` is sent last; data
  collection starts only after `cfgok`; a missing `cfgok` leaves the board
  uninitialized, raises an alert, and retries; disabled devices and
  devices with no board are not sent.
- [ ] **PT-097** Command API: per-board ordering, rejection of unknown,
  disconnected, or disabled boards, maintenance disable and resume.
- [ ] **PT-098** Controller/API outage: serial collection continues, pending
  events survive restart in recovery files, and replay does not duplicate
  accepted events. File or replay failures are reported explicitly.
  Progress: staged readings, restart, and uncertain persistence outcomes are
  exercised in the Controller-owned integration suite. Parser tests also replay
  an uncertain HTTP submission after restart with its original event ID, board
  timestamp, receive time, and captured identities. Target Linux storage and
  sustained throughput remain.
- [ ] **PT-099** Controller/API down: serial reading and board commands
  continue while failed event submissions are reported without blocking
  other boards.
  Progress: two simulated boards continue to collect and accept commands
  while the Controller is unreachable and their readings remain in the parser
  journal. Physical-board and target-platform validation remain.
- [ ] **PT-100** Registry changes returned by the Controller/API take effect
  without a restart.
  Progress: a PostgreSQL-backed Controller registration is discovered and
  initialized by a running parser against a simulator. Parser tests also cover
  changing, disabling, and removing registry entries; full Controller-backed
  coverage of those changes remains.

End-to-end tests that cover the whole system are in the
[website tasks](../website/tasks.md) and [mobile tasks](../mobile/tasks.md).

## Blocked decisions

No unresolved parser-specific decision blocks implementation. Database
retention is owned by the Controller/API under CT-027.
