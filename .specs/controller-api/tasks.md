# Controller/API Tasks

Implements [requirements.md](requirements.md) and [design.md](design.md) in
the new `ezgreen-controller` folder: a Node.js and TypeScript service that
listens only on localhost.

## How to use this list

- `[ ]` to do, `[x]` done, `[B]` blocked on a decision listed under
  "Blocked decisions".
- Internal technical shapes (routes, payloads, topic names, transaction
  approach, pool sizes, timeouts) are decided inside the task that needs
  them and written into [design.md](design.md) before the task is marked
  done.
- Folders ending in `-old` are reference only and are never changed or used.
- Unit tests use Vitest. Each task adds its own unit tests.

Depends on [parser tasks](../parser/tasks.md) PT-010–PT-020 (schema and E2E
database), PT-030 (protocol module), PT-041 (simulator), and PT-071/PT-073
(command API and notifications).

Earlier completion notes and integration tests used the previous protocol.
They do not establish compatibility with the updated command reference or
UTC requirements; CT-054 and the related parser tasks remain open.

## 1. Setup

- [x] **CT-001 Project.** Create `ezgreen-controller` with TypeScript, an
  HTTP server framework with WebSocket support, Vitest, `build`, `start`,
  `dev`, `typecheck`, and `test` scripts, a README, and `.env.example`.
  Listen on `127.0.0.1` only (API-002, API-027).
  Done when: the service starts, answers a health check on localhost, and
  refuses to start if configured to bind elsewhere.
- [x] **CT-002 Configuration.** PostgreSQL connection (database name from
  the environment so tests use `ezgreen_e2e`), parser command API URL,
  the shared secret the website server uses (CT-011), and the port.
- [ ] **CT-003 Database access.** Connection pool and query helpers; every
  "delete" is a soft delete and no code path issues a hard delete
  (API-029).
  Progress: a local PostgreSQL connection pool is configured and closed on
  shutdown. Query helpers and soft-delete operations remain to be built.
- [x] **CT-004 Database tooling ownership.** Move all database runtime code,
  SQL migrations, development seeds, E2E database scripts, and related tests
  into `ezgreen-controller`. The parser, website server, and mobile app must
  have no direct PostgreSQL access. Preserve the existing schema, migration
  history, seeds, and verification behavior.
  Done: migrations, seeds, E2E scripts, database tests, registry and
  configuration loaders, schedule and sun-time SQL, and event persistence live
  in `ezgreen-controller`. The parser has no PostgreSQL dependency or SQL
  runtime modules. Registry and event submission are connected; configuration
  snapshots and Controller-owned recovery remain under CT-026 and CT-025.
- [ ] **CT-027 Data retention.** Define table-specific retention periods for
  readings, diagnostics, and alert history, then implement cleanup only after
  the policy is approved. Until then, retain rows; do not add application
  hard-delete behavior.
- [ ] **CT-028 Active board configuration cache.** Warm an in-memory cache
  from PostgreSQL at startup. After a user configuration mutation commits,
  reload the complete snapshot for each affected board, replace the cache
  entry, then request the parser to apply it and report the board result.
  Serve the last committed snapshot for parser initialization/reconnect.
  Never change the cache or send a board command for an uncommitted mutation
  (API-037).
  Progress: active plant, environmental, and window plans are warmed in memory
  and exposed through an authenticated parser endpoint. The environmental
  planner reads hardware, zone settings, and schedules in one repeatable-read
  transaction. A new day reloads the environmental plan; during a database
  connection outage, its cached plan is returned with an explicit stale-schedule
  flag. Maintenance changes invalidate the affected entry. The parser consumes
  snapshots during board initialization. Configuration-mutation refresh and
  board synchronization remain.

## 2. Identity, permissions, and errors

- [ ] **CT-010 Result and error model.** One result shape that separates
  rejected, pending recovery, accepted, written, confirmed, board error, no reply, and
  partial failure, and one error shape for validation, permission,
  database, parser, board connection, and board-reported errors, with no
  secrets sent to clients (API-017–019).
- [x] **CT-011 Trusted identity.** Accept requests only from the website
  server, authenticated with a shared secret over loopback, carrying the
  signed-in user's internal ID. Ignore any user ID or role sent by a client
  (API-021).
- [ ] **CT-012 Permission checks.** Load the user's roles from PostgreSQL
  on every protected request and subscription. ADMIN can do everything;
  USER can use normal pages and controls but not ADMIN operations. Deny when
  roles cannot be loaded (API-010, API-022).
  Progress: the shared role check supports ADMIN and USER and fails closed.
  Diagnostics and inventory require ADMIN; core subscriptions recheck USER
  access. Future routes and subscriptions must apply the appropriate check.
- [ ] **CT-013 USER permissions.** Implement the approved USER access to
  normal pages and actions, including plants, windows, alarms, and the user's
  own preferences. Deny ADMIN pages and operations (WEB-006, API-010).
- [ ] **CT-014 Google identity mapping.** Provide a trusted website-server
  operation to resolve an approved Google identity to its internal user ID,
  rejecting unapproved or disabled accounts. Design secure initial ADMIN
  bootstrap and account approval with WT-010; do not grant access based on
  client-supplied identity or roles.
- [ ] **CT-015 Emergency passkey support.** Provide the account and credential
  storage and lifecycle required for separately enrolled emergency passkeys,
  retaining current account and role checks. Coordinate the trusted local
  network boundary and offline verification with WT-016 and MT-015.

## 3. Parser link and live refresh

- [x] **CT-020 Parser client.** Send commands, test requests, and
  maintenance disable and resume to the parser's command API, sequenced per
  board (API-014, API-028). ADMIN-only routes use the authenticated parser
  client for commands, tests, and maintenance. Test reply, board-error,
  timeout, and disconnect outcomes are preserved; writes are not reported as
  board-confirmed. Maintenance state is saved in PostgreSQL before the parser
  call; an unconfirmed parser result reports persisted partial failure.
  Application action-to-command mapping remains CT-021.
- [ ] **CT-021 Command mapping.** Turn each application action into the
  right board command with the protocol module, for plant, environmental,
  and window boards (API-011, API-015, API-016).
- [ ] **CT-022 Notification endpoint.** Receive the parser's change, alert,
  and status notifications (PAR-017) and store alerts before signaling,
  except for the database-outage emergency notice (API-035).
  Progress: the parser sends a separate notification secret and event IDs
  stable across recovery replay. The controller validates committed board-error
  reports, groups identical sources into one open alert, and transactionally
  deduplicates notification IDs. Validated, committed plant-moisture and
  environmental measurement, equipment-state, and window-state changes signal broad page topics; zone
  temperature and humidity also signal the dashboard. A database monitor reconciles new stored
  board errors after a migration baseline, records malformed reports for
  ADMIN diagnostics, and does not reopen already-cleared reports. Other event
  handling and error clearing remain. With parser diagnostics enabled, a
  periodic monitor opens alerts for boards still disconnected and closes them
  on reconnection. It cannot determine live status while diagnostics are
  unavailable. Board-error refresh signals remain best-effort. Committed
  `dfcfg` events open a default-configuration alert and `cfgok` closes it via
  the distinct `configurationComplete` notification; a database monitor
  reconciles missed notifications. Committed water-level changes are verified
  against PostgreSQL before signaling the plant topic. The Controller now
  maps committed typed records to their reading refreshes and board or
  configuration alerts, and tells updated parsers not to send duplicate
  notifications. The parser still supports older Controllers. Committed
  readings, connection and unparsed events, and initialization and daily
  statuses refresh the ADMIN-only `diagnostics` topic after commit. Live
  board and Controller-link status notifications also refresh it; other
  diagnostic mappings and complete outage handling remain. Refresh
  delivery is best-effort, not exactly once.
- [ ] **CT-023 Topics and relay.** Map each change to its broad and narrow
  topics (the website's "Page topics" table), authorize subscriptions,
  remove them when permissions change, and relay refresh-only signals to
  the website server over a WebSocket (API-025, API-026). Record final
  topic names in [design.md](design.md).
  Progress: the internal WebSocket supports authorized core topics, subscribe,
  unsubscribe, permission rechecks, and refresh delivery. Plant renames, alert
  acknowledgements, plant and environmental readings, equipment and window states, and newly opened board alerts signal
  internal topics after saving. Moisture changes also signal a narrow plant
  topic when the stored ID is unambiguous; the parser now captures that ID from
  the confirmed initialization snapshot. Environmental and window board
  connection and initialization events also refresh the environment topic.
  The `diagnostics` topic requires
  ADMIN and rechecks that role at subscription, delivery, and periodically;
  parser readings, connection and unparsed events, and statuses signal it.
  Remaining parser-event mapping, other mutations, website forwarding,
  remaining topics, and reconnect refresh remain. Subscription role checks
  use a separate pool with a server-side statement timeout and concurrent
  revalidation, without applying that timeout to history downloads.
- [ ] **CT-024 Board initialization status.** Expose each board's
  initialization and connection state from the parser (API-017).
  Progress: live ADMIN diagnostics now include the parser's initialization
  phase. The Controller stores initialization outcomes and opens or closes
  alerts for failures and warnings. The inventory exposes the last persisted
  outcome and time, clearly separate from request-time live state matched by
  board ID and name. Unavailable diagnostics or legacy snapshots leave live
  state unknown. Configured recovery journals retain status events during
  outages; refresh delivery is best-effort and client refresh remains.
  ADMIN board registration is available through the Controller; the parser
  discovers new boards and initializes them through its normal registry flow.
  Website configuration and real-board verification remain.
- [ ] **CT-025 Database outage recovery.** Send one emergency outage notice
  to previously authorized website and mobile clients; durably stage parser
  events and eligible user changes in Controller-owned files. Acknowledge
  parser events only after commit or durable staging, then replay them once
  after recovery and publish client refreshes only after commit. Report user
  configuration changes as pending; reject manual physical actions instead of
  staging them. Revalidate identity, permissions, and constraints before
  applying changes. After replay, reconcile current alerts and synchronize
  affected boards. Commit configuration and reload its full board snapshot
  before sending any board command. Survive restarts and uncertain commits
  without duplicates; never silently retry an uncertain board command. Report
  storage and replay failures explicitly, and remove files only after durable
  processing (API-035).
  Progress: recognized database connection failures while accepting parser
  events immediately notify existing clients once per outage, without claiming
  a non-connection write error is an outage. Committing and publishing parser
  events now share a per-board processing boundary, while different boards can
  progress independently. With a private Controller recovery directory
  configured, recognized connection failures stage parser events, including
  initialization and daily-schedule statuses, durably and
  replay them per board after recovery or restart; responses identify staged
  acceptance. Linux storage validation and sustained throughput testing, user
  change staging, recovery reconciliation, and board synchronization remain.
- [ ] **CT-025A Parser persistence-failure alerts.** Report non-connection
  parser-event write failures to clients without signaling a successful data
  refresh. Automatically close an event's failure alert only after that same
  event is successfully committed (PAR-017).
  Progress: non-connection storage failures produce a deduplicated
  unconfirmed-event alert, closed only by a matching event commit, including
  after staged-event replay. Rejected events, missing boards, and conflicting
  notification IDs do not create alerts. If alert storage fails, authorized
  alert subscribers receive a best-effort transient error. Deployment and
  throughput validation remain.
- [ ] **CT-026 Parser database gateway.** Authenticate parser requests to
  Controller endpoints for board-registry/configuration snapshots, event
  submission, and command outcomes. The Controller owns all database
  reads/writes, event receipts, deduplication, accepted-event outage files, and
  post-commit client notifications; parser requests must not expose SQL or
  generic query execution. The parser must not connect to PostgreSQL; it may
  retain unaccepted events in its own recovery journal.

## 4. Reads

Each read returns timestamps, "not live" for values from disconnected
boards, and the disabled flag for readings whose device is disabled, has no
board, or is on a disabled board (API-013, API-033, PAR-024).

- [ ] **CT-030 Dashboard.** Current temperature and humidity, 30 days of
  day and night averages split by sun times (06:00–18:00 fallback, marked),
  today's sun times, and the attention summary (WEB-020–023). Per-zone climate
  history now provides separate daily stored-reading averages and sun-time
  boundaries for 30 UTC calendar days. Latest stored readings and conservative
  live status are returned separately per active zone. Today's stored sun
  times and UTC date/time are available with explicit missing, invalid,
  and polar statuses. An attention snapshot counts open alerts, board errors,
  last-stored plant range status, and conservatively classified board
  connections. These are separate Controller reads; website composition and
  presentation remain.
- [ ] **CT-031 Plants.** Active plant list, plant history list with
  filters, plant detail with 30-day moisture and daily summary, and the
  plant flags in WEB-031 (WEB-030–036).
  Progress: ADMIN and USER can read stored active plant configuration and page
  the plant history list, filtering active or deleted plants. A paginated
  30-day moisture history and daily stored-reading summaries use captured plant
  IDs for active or deleted plants, with voltage and separately summarized
  captured calibrated percentages. Plant configuration includes the latest
  stored reading and conservative parser-matched live and staleness status;
  unchanged observations require periodic refetch. Error flags, full plant
  detail, watering summaries, and complete live updates remain.
- [ ] **CT-032 Environment.** Zones, equipment states, settings,
  schedules with the times in effect, windows, and alarms (WEB-040–049).
  Progress: ADMIN and USER can read stored zone, schedule, window, and alarm
  configuration. The last stored window positions and automatic flags are
  separate from desired settings. Last stored fan, heater, humidifier, and light
  states are returned per captured zone with their source board and timestamps;
  the last stored temperature, humidity, and luminosity are also returned per
  captured zone, with dashboard luminosity now included. Reading liveness is
  explicitly unknown when diagnostics cannot establish it.
  The current command reference documents no zone-light on/off report, so live
  light state cannot be inferred from its mode or schedule.
  Request-time parser diagnostics provide connection and initialization
  states when board ID and name match; unavailable diagnostics remain unknown.
  Current readings, confirmed live board state, effective schedule times,
  scheduled actions, and live refresh remain.
- [ ] **CT-033 History.** Readings, equipment and window states, and alert
  history for the live rolling week and selected resource, holding values
  between changes and marking disconnections as gaps (WEB-050–051).
  Progress: a rolling-week NDJSON snapshot includes all specified history
  types, preceding source values and connection events for chart reconstruction,
  and overlapping alerts. It can select a history type, select moisture by
  captured plant ID without attributing unknown rows, or select window states
  by board ID and position. Equipment can be selected by recorded board,
  zone number, and type, and environmental measurements by recorded board
  name and zone or sensor number, without claiming historical assignments.
  Environmental zone measurements and fan, heater, and humidifier states
  capture zone IDs at initialization; the streams include those IDs and can
  select a zone across former sources.
  Moisture streams include captured percentages separately from voltage, and
  alerts include the moisture-evaluation verification flag.
  Unknown historical identities remain unassigned. Stable device filters,
  live refresh, and client chart behavior remain.
- [ ] **CT-034 Alerts.** Open alerts and alert history (WEB-060–063).
  Progress: ADMIN and USER can page through open alerts and all alert history,
  including closure and acknowledgement details, with time-range and resource
  filters for history. The database-outage emergency notice remains.
- [ ] **CT-035 Diagnostics.** Board states, latest messages, connection
  events, unparsed lines, and database link status (WEB-070–071).
  Progress: ADMIN can page through persisted connection events,
  unparsed messages, or board-error reports, filtered by recorded board name.
  ADMIN can also fetch the parser's opt-in request-time diagnostics snapshot,
  including initialization state. Parser events and live link/board statuses
  now push diagnostics invalidations. Other live updates and historical
  board-ID matching remain.
- [ ] **CT-036 Devices and Config.** Boards and devices grouped by type
  with board, port, and assignment; one board or device with its last
  reading and error history (WEB-084–088).
  Progress: ADMIN can read active boards and devices with hardware and
  assignments, including shared pumps and disabled/no-board flags. Diagnostic
  error history is pageable by recorded board name, not stable board ID.
  Board inventory includes request-time live state when diagnostics identify
  the board and separately exposes the last reported configuration and
  initialization states and their times. Last readings, device-specific
  history, client grouping, and website/mobile indicators remain.
- [ ] **CT-037 Full History download.** Stream all retained history in bounded
  chunks from one consistent PostgreSQL snapshot when the page opens, releasing
  database resources after transfer or disconnect. The client stores and
  filters it locally; no server-held browsing session, date-range cap, or export.
  Test concurrent backdated inserts, interrupted transfers, and cleanup
  (API-036, WEB-052).
  Progress: authenticated version 1 NDJSON download covers the specified
  chart history types, with snapshot and disconnect tests. Website forwarding
  and client displays remain; metadata reflects current, not historical,
  assignments. Moisture rows include captured plant IDs when known.
- [x] **CT-038 Temperature unit setting.** Store, read, and change each
  user's own °F or °C display choice; every temperature in requests and
  responses stays in °F (API-034).
  ADMIN and USER can read and change only their own preference.
- [ ] **CT-039 Several zones on the dashboard.** Return each zone's current
  values and history separately, without combining zones into a greenhouse-wide
  average. Clients label each zone's line and can expand or collapse its
  history section.
  Progress: captured zone identities allow history to remain distinct when
  board names or zone numbers are reused. Separate current-reading and
  climate-history reads are available; client presentation remains.

## 5. Actions

Every action validates before saving, saves, then sends to the board, and
reports partial failures (API-015, API-019).

- [ ] **CT-040 Plants.** Add, rename, moisture range, add,
  change, or remove sensor, clear error, remove (soft delete, `rd;p;sensorId`,
  sensor released), and restore with the hardware conflict rules
  (WEB-032, WEB-034, WEB-037–039, API-029).
  Progress: ADMIN and USER can rename active plants and edit desired moisture
  ranges. Range edits reconcile alerts transactionally and request a guarded
  plant-board update when configured. Deletion now releases the sensor,
  closes open plant alerts transactionally, and waits for an identity-guarded
  board removal; add, restore, sensor editing, and real-board validation remain.
  Watering configuration is addressed by CT-053; client settings are not
  exposed yet.
- [ ] **CT-053 Automated watering and tank monitoring.** Build and send
  documented board configuration for explicitly configured pumps, valves,
  watering settings, and tank-level sensors. Do not invent or enable settings or
  hardware when none is configured. The website and mobile app do not expose
  controls to populate these settings yet. New plants default to watering
  disabled; existing values are preserved. Enabled tank-level sensors are
  included in plant-board snapshots using their stored locations and calibrations;
  incomplete sensor configuration fails explicitly. PostgreSQL-to-simulator
  reading persistence is tested. Enabled pumps with complete stored locations
  are registered and assigned to configured plants. Valve settings use the
  saved valve ID, pot and plant types, board, and relay. Each configured plant
  starts with watering disabled; the saved enabled setting is applied only
  when its pump and valve are available and complete and the Controller
  deployment opts in. Incomplete assignments or a disabled deployment setting
  produce notices. A guarded enable/disable API persists a pending flag before
  sending and inhibits reconnect enablement after an uncertain write; physical
  board validation and website/mobile controls remain.
  The confirmed `pv` format intentionally omits the serial bus and carries
  the moisture sensor and valve actuator database IDs. The website will enable
  watering, after which `pe` turns it on for the Arduino.
- [ ] **CT-054 Protocol and UTC reconciliation.** Update board snapshots,
  configuration planners, event attribution, command mapping, identity guards,
  clear-error and remove flows, and simulator/PostgreSQL integration for the
  updated database sensor/actuator/zone IDs. Preserve the plant association
  captured for each reading across reassignment and delayed delivery; never reinterpret old
  errors or readings as belonging to a new plant. Update existing plant add,
  removal, restore, and test flows rather than treating earlier tests as proof
  of new-protocol compatibility. Store, return, and send UTC timestamps and
  schedule times; support UTC `ts`, automatic `Tt` sunrise/sunset, and daily
  scheduling under PAR-022 and PAR-031. Test across UTC date boundaries and
  changes in the process time zone, plus error recovery and sensor reassignment. A
  schedule ending before its start crosses midnight, as confirmed for the board.
  Do not deploy until the updated simulator and physical board behavior are verified.
  Progress: command planners use database sensor, device, and zone IDs with
  safe integer checks. Migration 038 preserves legacy identities separately,
  and error-clear identity distinguishes new database targets from historical
  target numbers. Timestamp-free `sa` replies use Controller receive time.
  Pump error alerts and recent-history sensor and zone filters support
  protocol IDs above the former 32-bit limit.
  PostgreSQL and simulator tests pass, including UTC and overnight cases.
  Physical-board validation remains open.
- [B] **CT-041 Plant pictures.** Upload and serve plant pictures. Blocked on
  the "Plant images" decision (storage, file types, size, smaller copy for
  cards).
- [ ] **CT-042 Windows.** Open, close, and stop (switching to manual
  first), automatic/manual per window and for all windows confirmed with
  `sa`, and open and close temperatures (WEB-042).
  Progress: ADMIN and USER can request an identity-guarded `sa` reading and
  receive the board's six reported flags. Per-window automatic/manual changes
  are committed, refreshed in the configuration cache, and confirmed with
  `sa`; unconfirmed or uncertain operations report persisted partial failure.
  Open, close, and stop save manual mode and wait for confirmation before
  sending movement; a command acknowledgement does not prove movement
  completed. Temperature settings are saved and written to the board without
  claiming acknowledgement. All-window mode changes report each window's
  confirmation or failure independently. Physical-board validation remains.
- [ ] **CT-043 Zones.** Manual control, automatic flags, settings, and
  adding and removing zones and their equipment (WEB-043–045).
  Progress: ADMIN and USER can request manual cooling, heating stages, and
  humidifier control for an active zone. The Controller sends the expected
  board and zone IDs and the parser rejects a mismatch; a successful write is not board
  confirmation and manual actions are not staged during database outages.
  Automatic cooling, heating, humidity, and lighting flags are saved, cached,
  and sent with a zone identity guard; unavailable or uncertain writes report
  partial failure. Heating/cooling thresholds, humidity targets, light
  threshold, and reading intervals follow the same guarded flow. Zone and
  equipment management, confirmed results, and physical-board validation remain.
- [ ] **CT-044 Schedules.** Automatic or manual per temperature, humidity,
  and light schedule; manual times sent only in manual mode; switching to
  automatic sends today's sun times (WEB-046, PAR-031).
  Progress: edits persist retained manual times and apply a board-acknowledged
  schedule with board, zone, and day guards. Automatic edits require today's
  sun times; uncertain outcomes report persisted partial failure. Temperature
  observations gate window scheduling until persisted. Physical-board and
  website integration validation remain.
- [x] **CT-045 Alarms.** Create, edit, enable, disable, and soft delete
  alarms; check each new reading against enabled alarms; one open alert per
  alarm; re-check on create, edit, and enable; close on disable or delete
  (WEB-047, API-031).
  Progress: stored readings with captured zone IDs or plant IDs and calibration
  are checked transactionally against enabled alarms, including delayed-recovery
  ordering. Moisture readings are converted from volts to percentage using
  captured calibration. Older moisture alerts remain flagged unverified.
  ADMIN and USER can disable or soft-delete an alarm and atomically close its
  open alert, or enable an alarm and recheck its latest captured reading.
  Missing moisture calibration is exposed in configuration and does not change
  alert state.
  ADMIN and USER can also create and edit alarms, atomically rechecking the
  latest reading. Changes to measurement or resource close the old alert before
  checking the new target. Zone alarms use the board's averaged zone reading;
  temperature limits are user-defined rather than inferred sensor bounds.
- [ ] **CT-046 Return windows to automatic.** The on/off setting and the
  timer at each day/night change of the window board's zone temperature
  schedule (WEB-049, API-032).
  Progress: either role can save the on/off setting. Successful initialization and daily
  updates durably record acknowledged temperature schedule commands with
  board and zone identities. Identified success and failure statuses are also
  retained. A live generation token invalidates schedule knowledge on
  untracked changes and matches a persisted snapshot. The parser can guard an
  automatic-mode operation against that generation. A running scheduler uses
  matched snapshots, durable transition attempts, deferred known pre-write
  failures, and categorized alerts. PostgreSQL, real-parser, and simulated-board
  tests cover a transition and recovery. It does not infer a transition while
  the environmental schedule is unavailable. That limitation and physical-board
  verification remain.
- [ ] **CT-047 Alerts.** Acknowledge alerts and clear board errors, sending
  the board's clear-error command (WEB-061).
  Progress: either role can acknowledge an alert idempotently without closing
  it and signals the internal alert topic. The authenticated clear endpoint
  now resolves supported plant and environmental error targets, guards board
  and resource identity, waits for parser/board acknowledgement, persists the
  clear, and closes the matching alert. Parser and PostgreSQL simulator tests
  cover the successful and unsupported-target paths. Website/mobile controls
  and physical-board validation remain.
- [ ] **CT-048 Boards and devices.** Developers only: add, edit, enable,
  disable, and remove boards and devices; board disable and enable through
  the parser's maintenance operation; board removal flags its devices as
  having no board in the same database change; device disable sends the
  type's remove command and enable sends its add command; Test; calibration;
  board-wide settings (WEB-080–089, API-023, API-024, API-033).
  Progress: ADMIN can register a board for discovery, and can test an eligible moisture sensor through its assigned
  plant, or a humidity/temperature or luminosity sensor through its active zone,
  with reply, board-error, timeout, and disconnect outcomes. Tests reject
  incomplete sensor hardware locations before contacting the parser and send
  the expected board ID to guard against same-name replacements. Moisture
  tests also verify the plant ID against the initialized parser snapshot. ADMIN can
  soft-delete a board, atomically detach its devices and sensors, and request
  parser disconnection using its stable board ID. A failed or unconfirmed
  disconnection is reported as a partial failure. Other
  device-specific tests and management actions remain.
- [ ] **CT-049 Users.** Create, disable, and remove users and set their
  roles (WEB-091). A separate LAN-only username/password recovery account may
  add users and set other users' roles, but cannot disable or remove users or
  perform general ADMIN/USER operations (WEB-093). Its secure provisioning,
  LAN boundary, sign-in, and session integration must be coordinated with
  WT-017; do not grant recovery access based solely on a client-supplied role.
  Progress: ADMIN can list existing users, change their ADMIN/USER role, enable,
  disable, or soft-delete them. Changes recheck the acting ADMIN under a
  transaction lock and preserve at least one enabled ADMIN until the recovery
  account exists. User creation, Google identity onboarding, and the separate
  recovery account remain.
- [x] **CT-050 Notification preferences.** Read and change only your own
  per-category and closed-app preferences and the all-off switch (API-030).
  Done: ADMIN and USER can read and change their own master switch and
  category/closed-app choices. Unset choices are returned as null, not
  permission to notify. Alert categorization and delivery remain under CT-060
  and CT-061.
- [ ] **CT-051 Alarm alert rules.** Apply the existing immediate range checks;
  distinguish warnings from alerts, show alarms and alerts as in-app banners,
  and apply user-selected notification categories and closed-app preferences.
  Warnings may trigger a live refresh but never a notification.
  Progress: custom alarms and plant desired-range checks open and close
  separate persisted alerts from captured readings and publish refreshes after
  commit. Connection and inactivity reconciliation requires matching live board
  IDs and names; disconnection events predating board creation are ignored.
  Range edits and plant deletion reconcile these alerts transactionally.
  Notification delivery and client banners remain.
- [ ] **CT-052 Assignments when a board is removed.** Preserve all sensor
  settings in maintenance mode. On removal detach sensors from board and port,
  retain their plant or zone assignments, and indicate the missing hardware on
  Config and relevant plant or environment pages. Implement atomically with
  CT-048 without deleting sensor records or history.
  Progress: inventory and plant/environment configuration expose missing or
  mismatched sensor hardware without treating maintenance as detachment.
  Board removal now detaches devices and sensor locations while preserving
  assignments and calibration. Client indicators remain.

## 6. Mobile background notifications

- [ ] **CT-060 Alert categories.** Categorize alerts as plants, temperature,
  windows, custom alarms, or reading errors, with respective alert types and
  user notification preferences. Map individual alerts explicitly; currently
  unclassified alerts have no category. Board disconnections, output inactivity,
  documented moisture and environmental sensor read failures, and automatic
  control disabled for lack of valid sensor readings now use
  `reading_errors`; exceeded watering attempts use `plants`, invalid
  heating/cooling settings use `temperature`, and
  invalid window thresholds use `windows`. Other alert mappings remain.
- [ ] **CT-061 Background delivery.** Deliver user-enabled alerts to an
  authorized listening app, including while closed if it is listening and the
  user allows that category. Do not retry or spam absent listeners, and respect
  device notification/silent settings. No guaranteed background delivery or
  additional push service is assumed.

## 7. Deployment

- [ ] **CT-070 Linux service.** systemd unit and start-up order (PostgreSQL,
  parser, Controller/API, website).
  Progress: a controller unit template orders it after PostgreSQL and the
  parser when those services are started. Website ordering and Linux
  verification remain; do not enable for greenhouse hardware yet.
- [ ] **CT-071 Network check.** A script that confirms the Controller/API,
  parser API, and PostgreSQL are not reachable from another device on the
  network (API-002, API-004).
  Progress: a standalone TCP check uses a reachable website port as a control
  and reports exposed, refused, timed-out, and inconclusive probes. Run it from
  each relevant external network against every server address after confirming
  all three services are running. Actual deployment validation remains.

## 8. Unit tests

- [ ] **CT-080** Validation rules for every action, including moisture
  ranges, window temperatures (`W001`), and heating/cooling set points
  (`E022`, `E023`).
- [ ] **CT-081** Permissions: forged user IDs and roles are ignored, regular
  users are denied ADMIN actions, and a database outage denies protected
  execution while eligible changes may be staged under API-035.
  Progress: these cases are tested for `/internal/me`, including a disposable
  PostgreSQL role-revocation test. Future actions and subscriptions remain.
- [ ] **CT-082** Command mapping produces the exact command for each action.
- [ ] **CT-083** Result model: written is never reported as confirmed, and
  saved-but-not-sent is a partial failure.
- [ ] **CT-084** Alarm engine: one alert per excursion, closes on return,
  edit and enable re-check, disable and delete close.
- [ ] **CT-085** Topic mapping: a plant change signals the plant list and
  that plant only.
- [ ] **CT-086** Day/night split and the 06:00–18:00 fallback.
  Progress: PostgreSQL integration tests exercise separate day/night averages
  and the fallback. Dedicated unit coverage remains.

## 9. Integration tests (`ezgreen_e2e` + parser + simulator)

- [ ] **CT-090** With the real parser and simulated boards: an action
  reaches the right board, results are reported correctly, and a board
  disconnect is reported as a partial failure.
  Progress: manual zone controls are tested through the Controller, parser,
  and simulator, including unavailable and mismatched boards. Persistent window,
  plant-range, and zone-automatic actions cover writes and partial failures;
  other actions and real-board verification remain.
- [ ] **CT-091** Notifications: a stored reading signals its topics after
  the write; a failed write produces an alert; clients that reconnect can
  fetch everything they missed.
  Progress: committed plant-moisture, environmental measurement, equipment
  state, and window state notifications trigger broad refreshes; uncommitted
  or malformed notifications do not. Live moisture capture includes plant ID,
  and an unambiguous stored plant ID also triggers that plant's topic.
  Persistence failures produce alerts or a transient error. Other reading
  kinds, comprehensive failure coverage, and reconnect fetch remain.
- [ ] **CT-092** Soft delete: deleting and restoring keep all rows and
  history; no request removes rows.
- [x] **CT-093** Board removal flags its devices, detaches sensors from
  board and port while retaining plant or zone assignments, and prevents
  their initialization; maintenance retains sensor settings and assignments.
  Done: PostgreSQL and simulator tests exercise maintenance, removal,
  disconnection confirmation, retained assignments and calibration, registry
  exclusion, and rejection of the deleted board's initialization plan.
- [ ] **CT-094** Return to automatic fires at the day/night change and
  catches up when the window board reconnects.
  Progress: simulated-board and PostgreSQL tests cover a due transition,
  pre-write rejection, deferred retry, uncertain outcomes, and later manual
  changes. Physical-board verification and environmental-schedule outages remain.
- [ ] **CT-095** Database outage: previously authorized clients receive one
  emergency notice; manual physical actions are rejected, while queued
  configuration changes remain pending across restart, never reach
  boards before commit, and database changes replay once. Revoked or conflicting
  changes fail visibly; replay reconciles current alerts and synchronizes affected
  boards. Full disks and uncertain outcomes do not report success.

End-to-end tests through the website and app are in the
[website tasks](../website/tasks.md) and [mobile tasks](../mobile/tasks.md).

## Blocked decisions

| Decision | Blocks |
| --- | --- |
| Plant images (storage, file types, size, card copy) | CT-041 |
