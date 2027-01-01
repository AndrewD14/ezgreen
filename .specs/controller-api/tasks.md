# Controller/API tasks

Implement Controller tasks in order; pause only for a required decision or a
blocker. Verify with `npm run typecheck` and existing integration tests.
Physical-board and client work is tracked in
[integration-checklist.md](../integration-checklist.md).

## Milestone 1: Identity, Permissions & Standard Error Wrapper

- [x] **CT-003 Database access.** Provide a PostgreSQL connection pool and
  query helpers; application deletes are soft deletes (API-029).
- [x] **CT-010 Result and error model.** Standardize validation, permission,
  database, parser, and board errors and distinguish written, confirmed,
  board-error, no-reply, and partial-failure results without exposing secrets.
- [x] **CT-012 Permission checks.** Check PostgreSQL roles for protected
  requests and subscriptions; enforce ADMIN and USER permissions.
- [x] **CT-013 USER permissions.** Provide approved USER access to normal
  pages and actions while denying ADMIN operations.
- [x] **CT-014 Google identity mapping.** Resolve approved Google identities
  to internal users; reject unapproved or disabled accounts and define ADMIN
  bootstrap and approval.
- [x] **CT-027 Data retention.** Move rows older than six months to
  `archive_<table>` tables on the first of each month; in January, May, and
  September export archive rows older than one year to
  `CONTROLLER_ARCHIVE_DIR/<table>/<YYYY>/` files, then remove them.

## Milestone 2: Command Mapping, Cache Refresh & UTC/Protocol Sync

- [x] **CT-021 Command mapping.** Map each application action to the
  documented plant, environmental, or window command.
- [x] **CT-026 Parser database gateway.** Authenticate parser registry,
  configuration, event, and command-outcome requests. Keep database access
  and post-commit notifications in the Controller.
- [x] **CT-028 Active board configuration cache.** Warm committed board
  snapshots, refresh them after configuration commits, and synchronize affected
  boards without sending uncommitted changes.
- [x] **CT-054 Protocol and UTC reconciliation.** Apply documented database
  sensor, actuator, and zone IDs across snapshots, events, commands, and
  guards. Preserve captured historical identities; use UTC for timestamps and
  schedules, including `ts`, `Tt`, and cross-midnight schedules.

## Milestone 3: Plant, Zone, Window, Alert & Watering Endpoints

- [x] **CT-040 Plants.** Add, rename, set moisture range, manage sensors,
  clear errors, soft-delete, and restore plants with hardware conflict checks.
- [x] **CT-043 Zones.** Provide manual controls, automatic flags, settings,
  and zone and equipment management.
- [x] **CT-046 Return windows to automatic.** Save the setting and return
  windows to automatic at each day/night transition of the assigned zone.
- [x] **CT-048 Boards and devices.** Provide ADMIN board and device
  management, enable/disable, removal, tests, calibration, and board settings.
- [x] **CT-051 Alarm alert rules.** Apply immediate range checks, distinguish
  warnings from alerts, and keep persisted/in-app alerts independent of
  notification preferences. Actual mobile delivery remains CT-061.

## Milestone 4: WebSocket Topics, Alert Categories & Linux Service

- [x] **CT-022 Notification endpoint.** Validate parser changes, alerts, and
  statuses; store alerts before signaling clients.
- [x] **CT-023 Topics and relay.** Authorize and revalidate subscriptions and
  relay broad and resource-specific refresh topics to the website server.
- [x] **CT-031 Plants.** Return active plants, filtered history, plant detail,
  30-day moisture summaries, watering summaries, and plant flags.
- [x] **CT-032 Environment.** Return zone readings, equipment states, settings,
  effective schedules, windows, and alarms.
- [x] **CT-033 History.** Provide rolling-week readings, equipment and window
  states, and alerts with source filters and disconnection gaps.
- [x] **CT-035 Diagnostics.** Provide board states, latest messages,
  connection events, unparsed lines, and database link status.
- [x] **CT-036 Devices and Config.** Return board and device inventory,
  assignments, last readings, and device-specific error history.
- [x] **CT-060 Alert categories.** Categorize alerts and apply user
  notification preferences.
- [x] **CT-090 Simulator integration.** Verify actions reach the correct board
  and disconnected boards report partial failures.
- [x] **CT-091 Notification integration.** Verify committed changes signal
  topics and failed writes do not signal successful changes.
- [x] **CT-092 Soft-delete integration.** Verify deletion and restoration
  retain records and history.
- [x] **CT-094 Window schedule integration.** Verify automatic transitions
  and catch-up after a window board reconnects.

## Completed

- [x] **CT-001 Project.** Create the localhost Controller service and tooling.
- [x] **CT-002 Configuration.** Configure PostgreSQL, parser, secret, and port.
- [x] **CT-004 Database tooling ownership.** Keep database runtime, migrations,
  seeds, and scripts in the Controller.
- [x] **CT-011 Trusted identity.** Accept the internal user ID from the trusted
  website server over authenticated loopback.
- [x] **CT-020 Parser client.** Forward commands, tests, and maintenance
  requests with truthful outcomes.
- [x] **CT-024 Board initialization status.** Expose parser connection and
  initialization status and persisted outcomes.
- [x] **CT-030 Dashboard.** Return current zone readings, daily climate
  averages, sun times, and attention summary.
- [x] **CT-034 Alerts.** Return open alerts and filterable alert history.
- [x] **CT-037 Full History download.** Stream retained history from a
  consistent PostgreSQL snapshot.
- [x] **CT-038 Temperature unit setting.** Store and return each user's
  display preference while keeping API temperatures in Fahrenheit.
- [x] **CT-039 Several zones on the dashboard.** Return current values and
  history separately by zone.
- [x] **CT-042 Windows.** Provide movement, automatic/manual controls, and
  temperature settings with truthful board outcomes.
- [x] **CT-044 Schedules.** Save and apply manual or sun-time-based
  temperature, humidity, and light schedules.
- [x] **CT-045 Alarms.** Manage alarms and reconcile alerts against readings.
- [x] **CT-047 Alerts.** Acknowledge alerts and clear supported board errors.
- [x] **CT-050 Notification preferences.** Manage each user's own preferences.
- [x] **CT-052 Assignments when a board is removed.** Preserve sensor
  assignments and settings while detaching removed-board hardware.
- [x] **CT-053 Automated watering and tank monitoring.** Configure saved
  pumps, valves, watering, and tank sensors; provide guarded watering controls.
  Default to disabled and require complete configuration and deployment opt-in.
- [x] **CT-093 Board removal integration.** Verify retained assignments and
  sensor settings during maintenance and board removal.

## Blocked

- [B] **CT-041 Plant pictures.** Decide storage, file types, size limits,
  and card-sized copies before implementing upload and serving.
- [B] **CT-061 Background delivery.** Provide an active app listener contract
  for alert payloads, preference enforcement, and closed-app behavior.
- [B] **CT-070 Linux service validation.** Install and verify startup ordering
  on the target Linux host before enabling the unit.
- [B] **CT-071 Network check.** Run the existing check from a different device
  after a deployment, with all four services reachable locally and their
  actual ports known; this workspace has no deployed server or second device.

## Deferred (Post-MVP)

- [ ] **CT-015 Emergency passkeys.** Provide emergency credential storage and
  lifecycle with the required local-network and session protections.
- [ ] **CT-025 Database outage recovery.** Stage and replay eligible events
  and user changes with durable, authorized recovery.
- [ ] **CT-025A Parser persistence-failure alerts.** Report and reconcile
  parser-event persistence failures.
- [ ] **CT-049 Users.** Manage users and roles, and implement the LAN-only
  recovery account with its access boundaries.
- [ ] **CT-080 Validation unit tests.** Frozen.
- [ ] **CT-081 Permission unit tests.** Frozen.
- [ ] **CT-082 Command-mapping unit tests.** Frozen.
- [ ] **CT-083 Result-model unit tests.** Frozen.
- [ ] **CT-084 Alarm-engine unit tests.** Frozen.
- [ ] **CT-085 Topic-mapping unit tests.** Frozen.
- [ ] **CT-086 Day/night split unit tests.** Frozen.
- [ ] **CT-095 Outage recovery integration.** Verify durable staging,
  replay, authorization, reconciliation, and uncertain outcomes.
