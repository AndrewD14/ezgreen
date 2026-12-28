# Parser Tasks

Implements [requirements.md](requirements.md) and [design.md](design.md) in
`ezgreen-parser`. This project also owns the shared PostgreSQL schema
(API-007), the E2E database, the protocol module, and the board simulator
that the other projects use for testing.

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

Build order across projects: parser tasks 1–4 (setup, database, protocol,
simulator) first, then the [Controller/API tasks](../controller-api/tasks.md),
then the [website tasks](../website/tasks.md) and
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
- [ ] **PT-003 Configuration.** Read settings from the environment:
  PostgreSQL connection and database name, the Controller/API notification
  URL, the parser command API port (loopback only), the location for sun
  times, and the simulator switch (PT-040). Remove `WS_PORT`. Update
  `.env.example` and the README.
  Done when: the parser starts with only `.env` values and refuses to bind
  the command API to anything but loopback.
  Progress: simulator and Controller/API notification settings are read
  from the environment, and WebSocket settings are removed. Command API
  configuration and bind enforcement remain.

## 2. Database (shared schema)

- [x] **PT-010 Migrations.** Replace the single `sql/schema.sql` with
  ordered migration files and a `db:migrate` script that records applied
  versions, so existing data is kept when the schema changes. The first
  migration matches the current schema.
  Done when: `npm run db:migrate` preserves existing rows, upgrades older
  schema elements when necessary, and creates the full schema on an empty
  database. Existing installations also gain migration metadata.
- [x] **PT-011 Boards.** Board registry table: name, type (plant,
  environmental, window), udev symlink, baud rate, enabled and
  maintenance state, and soft-delete time (PAR-010, PAR-021, API-029).
  Board-wide plant-reading intervals and relay-expander counts are also stored
  for initialization (WEB-083).
- [x] **PT-012 Devices.** Device table covering every device type in
  WEB-081: name, type, board (nullable, meaning "no board"), serial bus,
  IO-expander board, port or relay, sensor model and I2C address,
  calibration values, enabled state, soft-delete time, and the zone or
  plant it is assigned to (API-033). Start the new registry empty; leave
  legacy `plant_sensors`, `environment_sensors`, and `water_level_sensors`
  rows untouched rather than importing them, as requested for the first release.
  Heater configuration includes one or two stage relay connections.
- [x] **PT-013 Plants.** Plant table changes: picture reference, desired
  moisture range, watering enabled, valve, pump, pot size, plant type,
  nullable sensor, and soft-delete time (WEB-030–039).
- [x] **PT-014 Zones and schedules.** Zones, zone settings (day/night
  heating and cooling, stage-2 differential and delay, humidity targets,
  light threshold, reading intervals, automatic flags), and the
  temperature, humidity, and light schedules with mode and manual times
  (WEB-043–046, PAR-031).
- [x] **PT-015 Windows.** Window settings (automatic opening and closing
  per window, open and close temperatures, zone), the return-to-automatic
  setting, and window positions (WEB-041, WEB-042, WEB-049).
- [x] **PT-016 Equipment state and device replies.** Tables for fan,
  heater stage, humidifier, light, and window states, water levels, and
  device information replies (PAR-016).
- [x] **PT-017 Application tables.** Users, roles and permissions,
  alerts (with category, status, acknowledgement, and closing reason),
  alarms, notification preferences, and each user's temperature display
  unit (API-021, API-030, API-031, API-034,
  WEB-060–063, WEB-091). These belong to the Controller/API but live in this
  schema (API-007).
- [x] **PT-018 Indexes and soft delete.** Every deletable table has a
  soft-delete column, nothing is hard deleted by application code, and the
  indexes needed by dashboard, history, and alert queries exist.
- [x] **PT-019 Development seed.** Update `scripts/seed-dev-data.mjs` for
  the new schema: boards, devices, plants, zones, schedules, windows,
  alarms, a developer user, a regular user, and 30 days of readings.
  The seed is transactional, runs only in development against a database
  ending in `_dev` or `_e2e`, and refuses to replace existing seed boards.
  Simulator boards are disabled by default; seeded users are records, not
  login credentials.
- [x] **PT-020 E2E database.** Add `db:e2e:create` (creates `ezgreen_e2e`
  on the existing PostgreSQL server if missing) and `db:e2e:reset` (drops
  and recreates the schema, runs all migrations, and loads a fixed E2E seed
  that matches the simulator boards). Both scripts refuse to run unless the
  database name ends in `_e2e`. Add `.env.e2e.example`.
  Done when: running `db:e2e:reset` twice in a row leaves the same data, and
  running it against `ezgreen` is refused.
  Verified against the default simulator board identities and ports.
- [B] **PT-021 Data retention.** How long readings, diagnostics, and alert
  history are kept, and a cleanup job if anything is to be removed. No
  cleanup is built until decided. Blocked on the "Database retention"
  decision.

## 3. Protocol

- [x] **PT-030 Protocol module.** One module that formats every command and
  parses every reply in [GreenhouseCommands.md](../GreenhouseCommands.md)
  for plant, environmental, and window boards, with scaled-value conversion
  and both timestamps (PAR-005, PAR-014). Export it so `ezgreen-controller`
  can use the same formatter (API-016), for example as a local package
  dependency.
  Done: the typed formatter covers documented commands and is exported as
  `ezgreen-parser/protocol`; the parser handles documented replies, error
  parameters, scaled values, and device information. `ok` is a receipt
  acknowledgement, `ready` is a configuration request, and `cfgok` is a
  separate configuration-complete message. Default/configured   transitions are
  stored and reported to the Controller/API. Application action mapping remains
  CT-021; sending initialization plans remains PT-053.
- [x] **PT-031 Error codes.** Parse every `P###`, `E###`, `W###`, and
  `U###` code with parameters read per the code's parameter column and the
  description from the command reference (PAR-014). Keep the existing
  error-code changes listed in the requirements.
- [x] **PT-032 Zone configuration reply.** Parse `dZ` with documented field
  order, scaling, time and mode validation, and flags. Existing recovery
  records retain their original raw representation.
- [x] **PT-033 Line framing and unparsed lines.** Assemble lines from
  serial chunks and store unparsed lines with raw text, reason, board, port
  path, time since the previous read, and chunk size (PAR-015, PAR-026).

## 4. Board simulator

- [x] **PT-040 Serial transport switch.** Put the serial port behind a
  transport interface. A board whose port path starts with `sim://` uses a
  local TCP connection to the simulator instead of a real port. This is
  only allowed when the simulator switch is on (PT-003), never in
  production.
- [ ] **PT-041 Simulator.** A command-line tool in this project that runs
  one or more simulated plant, environmental, and window boards. Each
  simulated board accepts commands from the protocol module, replies to
  `ts`, configuration commands, `dn` (with `cfgok`), test requests, and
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
  Plant relay expander counts, read interval, watering flags, and valve/pump
  assignments from the current initialization plan are retained by the simulator.
  On each simulated connection, an unconfigured board sends `ready`; successful
  commands receive `ok` before any data response, while failed commands return
  errors. The simulator answers plant/environment `dn` with `cfgok`.
  Remaining commands and device-information types explicitly report unsupported;
  full configuration handling remains.

## 5. Connections and initialization

- [x] **PT-050 Registry sync.** Load boards from PostgreSQL and pick up
  added, changed, disabled, and soft-deleted boards without a restart.
  Remove the hard-coded board list (PAR-021).
  Done: the collector loads the registry at startup and on each discovery
  cycle, reconciles added/changed/disabled/soft-deleted boards, and keeps
  using the last successful registry when PostgreSQL is temporarily
  unavailable. Configuration updates close affected connections before
  reconnecting; tests cover live changes and registry read failures.
- [x] **PT-051 Connection supervisor.** One supervisor per board: find its
  udev symlink, open it at the stored baud rate, track the connection
  states in PAR-012, record connect and disconnect events, and reconnect
  automatically unless disabled. One board's failure, or a database outage,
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
- [ ] **PT-053 Board initialization.** On every connection, after the board
  requests configuration with `ready`: send `ts`, read
  the board's full configuration from PostgreSQL, send it through the
  sequencer (only active plants, and only enabled devices that have a
  board), then for plant and environmental boards send `dn` and wait for
  `cfgok` before collecting data and reporting success. On failure, keep
  the board uninitialized, send an alert, and retry (PAR-022, PAR-030,
  API-033).
  Progress: plant-board settings and active assignments can be loaded as a
  consistent, validated command plan with the corresponding planned moisture
  identities; missing moisture sensors and unavailable
  watering hardware are omitted and reported. A separate environmental
  hardware planner covers zones, expanders, sensors, fans, lights, humidifiers,
  and one- and two-stage heaters. These plans are not sent to boards yet. Environmental
  settings, full snapshot integration, and the handshake remain.
- [ ] **PT-054 Window board initialization.** When the window board requests
  configuration with `ready`, resend its saved settings and handle each `ok`
  or error. Its protocol does not specify a `dn`/`cfgok` completion exchange.
  Progress: a repeatable-read planner produces the zone, thresholds, and
  automatic settings and is tested with the simulator. It fails on missing
  settings or inactive zones; it is not connected to initialization or hardware.
  Acknowledgement handling and reporting remain.
- [ ] **PT-055 Daily 02:00 update.** Send `ts` to every connected board
  near 02:00, plus `Tt`, `Ht`, and `sL` with today's sun times for each zone
  schedule set to automatic. Manual schedules are never overwritten. If
  today's times are missing, follow the fallback in PAR-031.
  Progress: a tested schedule planner loads a consistent PostgreSQL snapshot,
  selects manual and automatic times, and reports missing or fallback sun times.
  Board initialization, daily triggering, and command delivery are not yet
  connected.
- [x] **PT-056 Sun times.** Review the existing `sunTimes.ts` against
  PAR-028: keep a rolling 30 days from today, fetch only missing days, and
  retry failed days. Internet loss must not affect anything else.
- [x] **PT-057 Maintenance disable and resume.** Stop reading, close the
  port, and do not reopen it until resumed; report "disabled for
  maintenance" separately from "disconnected" (PAR-008, API-023, API-024).
  Done: ADMIN maintenance requests persist `maintenance_disabled` on the
  active board row before forwarding to the parser. The parser closes the
  port and honors the registry state on each refresh and after restart.
  Commands are rejected while disabled; parser failure after the database
  update returns an explicit partial failure rather than claiming release.

## 6. Storing data

- [ ] **PT-060 Store every message type.** Persist measurements, equipment
  states, window positions, water levels, device information, and board
  errors (PAR-016).
  Progress: currently parsed window, equipment, water-level, and device
  information replies are stored. Remaining protocol reply types depend on
  PT-030 and PT-032. Moisture storage and recovery can preserve a captured
  stable plant ID, including across reassignment; existing rows are not
  backfilled. The live collector does not yet capture IDs, so associating
  real readings with plants remains incomplete.
- [x] **PT-061 Change-only storage.** Store a measurement or equipment
  state only when it differs from the last stored value for that board and
  source; always store the first value after start-up or reconnect; never
  deduplicate errors, device information, or unparsed lines (PAR-023).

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
- [x] **PT-072 Test-request replies.** Return the matching reply, error,
  or timeout to the test request that asked for it (PAR-019). Wait for `ok`
  and then the requested reading, or return a matching board error instead;
  use a 30-second timeout, without an alert
  or automatic reconnect. Serialize tests per board. The user accepts the
  risk of confusing a late reply with a subsequent test for now; request IDs
  may be added later. The authenticated loopback endpoint returns `reply`,
  `boardError`, `timeout` (HTTP 504), or disconnect results. The Controller/API
  client and user-facing test action remain.
- [x] **PT-073 Notification client.** After each committed write, send a
  change notification naming the board, data kind, and item. After a failed
  write, send an alert notification instead. Also send connection-state and
  database-link changes. Use a short timeout and drop notifications that
  fail, without blocking reading or queuing (PAR-017, PAR-027, PAR-032).
  Record the payload shape in [design.md](design.md) and in the
  Controller/API design.
- [ ] **PT-074 Diagnostics state.** Keep per board: state, port path,
  whether it has connected since start-up, and the latest message per
  source, where a source's error stays shown until it clears (PAR-025).
  Report database link status (PAR-027). The collector now separately retains
  reported errors by parsed source and code across normal readings and
  disconnects. It does not yet know when an error clears, and error details
  without parsed source fields cannot identify distinct sources. An opt-in
  local API exposes the snapshot and last known database-link status; clear
  handling and initialized board state remain to be implemented. `dfcfg` and
  `cfgok` are retained as the latest reported configuration status.
- [ ] **PT-075 Database outage recovery.** Durably retain pending reading and
  diagnostic inserts in local recovery files, replay after PostgreSQL returns,
  preserve original timestamps, and prevent duplicates across uncertain
  commits and restarts. Emit change notifications only after committed replay;
  remove files only after successful processing. Surface disk and replay
  failures explicitly (PAR-033).
  Progress: migration 013, the PostgreSQL sink, and an opt-in Linux recovery
  journal stage events before writes and replay them with transactional
  receipts. Simulated failures, restart, and uncertain commits are tested
  against disposable PostgreSQL. Actual target-filesystem crash durability,
  live service outage behavior, sustained throughput, and complete end-to-end
  coverage remain to be verified. Without the recovery directory, failed
  writes are still lost.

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
  reference shows, including case and field order.
- [x] **PT-092** Change-only storage: identical values make one row; a
  changed value, start-up, or reconnect makes a new row; errors are never
  deduplicated.
- [ ] **PT-093** Daily schedule logic: automatic schedules get today's sun
  times, manual schedules keep their times, and the missing-sun-times
  fallback works.
  Progress: selection, fallback, and location-specific database loading are
  tested; the daily delivery path remains outstanding.
- [x] **PT-094** Notification rules: change only after commit, alert after
  failure, dropped on timeout without blocking.

## 10. Integration tests (simulator + `ezgreen_e2e`)

Run against simulated boards (PT-041), the `ezgreen_e2e` database
(PT-020), and a stub Controller/API that records notifications.

- [ ] **PT-095** Several boards at once; unplug and replug; one misbehaving
  board does not stop the others.
  Progress: a two-board simulator test verifies that another board keeps
  storing readings during a disconnect, then reconnects the first board with
  an explicit discovery pass and manual configuration. Automatic registry
  reconciliation and initialization remain outstanding.
- [ ] **PT-096** Initialization: `ts` and full configuration are sent on
  first connect and after every reconnect; `dn` is sent last; data
  collection starts only after `cfgok`; a missing `cfgok` leaves the board
  uninitialized, raises an alert, and retries; disabled devices and
  devices with no board are not sent.
- [ ] **PT-097** Command API: per-board ordering, rejection of unknown,
  disconnected, or disabled boards, maintenance disable and resume.
- [ ] **PT-098** Database outage: reading continues, pending inserts survive
  restart in recovery files, one outage notice is delivered, and no change
  notification is sent before commit. Recovery inserts each record once;
  file or replay failures are reported.
  Progress: a disposable-database test exercises staged readings, restart,
  an uncertain committed write, and replay. Actual PostgreSQL shutdown,
  simulator collection throughout the outage, and target Linux storage remain.
- [x] **PT-099** Controller/API down: reading and storing continue. Verified
  with a loopback endpoint that rejects notification connections.
- [ ] **PT-100** Registry changes in the database take effect without a
  restart.

End-to-end tests that cover the whole system are in the
[website tasks](../website/tasks.md) and [mobile tasks](../mobile/tasks.md).

## Blocked decisions

| Decision | Blocks |
| --- | --- |
| Database retention policy | PT-021 |
