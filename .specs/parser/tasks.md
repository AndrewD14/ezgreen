# Parser Tasks

Implement [requirements.md](requirements.md) and [design.md](design.md) in
`ezgreen-parser`. The Controller owns PostgreSQL; the parser owns the shared
protocol and board simulator.

Tasks are complete when parser behavior works against mocks, the simulator, or
the local Controller API. Physical and full-stack checks are in the
[integration checklist](../integration-checklist.md).

## Milestone 1: Protocol and simulator

- [x] **PT-030 Protocol module.** Format every command and parse every reply in [GreenhouseCommands.md](../GreenhouseCommands.md), including scaling, receive time, and board timestamps; export the module for the Controller (PAR-005, PAR-014, API-016).
- [x] **PT-031 Error codes.** Parse documented `P###`, `E###`, `W###`, and `U###` codes with their parameters and current descriptions, including E026/E027 recovery, without reinterpreting historical errors (PAR-014).
- [x] **PT-034 Protocol identity.** Use database sensor, actuator, and zone IDs throughout initialization, event submission, test correlation, error clearing, removal, and diagnostic caches. Handle stale assignments, reassignment, reconnects, and delayed events without inferring plant associations from old identities.
- [x] **PT-041 Simulator.** Simulate plant, environmental, and window boards and their documented commands, configuration, replies, readings, and equipment states. Provide a local control API for injected readings/errors, disconnects, silence, and missing `cfgok`.

## Milestone 2: Board operation

- [x] **PT-058 Board output watchdog.** For connected, initialized boards with enabled in-scope sensors, warn after 30 seconds without output or test initiation and alert after another 30 seconds. Reset on initialization, output, or test initiation; suppress the watchdog during tests, keep test timeouts requester-only, and refresh eligibility when configuration changes (PAR-034).
- [x] **PT-059 Watering and tank configuration.** Support documented commands and readings for explicitly configured tank sensors, pumps, assignments, and valves without inventing settings; retain the safeguards for watering enablement and uncertain configuration.
- [x] **PT-072 Test-request replies.** Return the matching reply, board error, disconnect, or 30-second timeout to the requesting test after `ok`; serialize tests per board without a timeout alert or automatic reconnect (PAR-019). Correlate documented device-specific tests by board and database identity.

## Milestone 3: Controller events and integration checks

- [x] **PT-073 Controller event client.** Submit readings, diagnostics, connection changes, board errors, and command outcomes to the Controller without blocking serial operations. Document the payloads and leave persistence and client notifications to the Controller (PAR-017, PAR-027, PAR-032, PAR-033).
- [x] **PT-097 Command API integration.** Verify per-board ordering, rejection of unknown, disconnected, or disabled boards, and maintenance disable and resume.

## Completed

- [x] **PT-001 Earlier code review.** Review the partial initialization code against PAR-021, PAR-022, and PAR-030.
- [x] **PT-002 Test setup.** Add Vitest scripts and the test folder layout.
- [x] **PT-003 Configuration.** Read Controller URL, shared secret, loopback command API port, and simulator switch from the environment; document them without parser PostgreSQL or WebSocket settings.
- [x] **PT-032 Zone configuration reply.** Parse `dZ` with documented IDs, fields, scaling, times, modes, and flags while preserving existing recovery records.
- [x] **PT-033 Line framing.** Assemble serial lines and submit unparsed lines with their diagnostic context (PAR-015, PAR-026).
- [x] **PT-040 Serial transport switch.** Allow `sim://` TCP transport only when the simulator switch is enabled.
- [x] **PT-050 Registry sync.** Reconcile added, changed, disabled, and deleted boards from the Controller without restarting (PAR-021).
- [x] **PT-051 Connection supervisor.** Independently discover, connect, report, and reconnect boards without one board or Controller outage stopping others (PAR-010–013).
- [x] **PT-052 Command sequencer.** Serialize each board's commands independently and retry only commands explicitly safe to repeat (PAR-009, PAR-020).
- [x] **PT-053 Board initialization.** After serial open, wait for `ready`, set UTC time, fetch and send the full configuration, and wait for `ok` and `cfgok` before collecting data on plant and environmental boards. Report failures and retry (PAR-022, PAR-030, API-033).
- [x] **PT-054 Window initialization.** On `ready`, send saved window settings and handle each `ok` or error without requiring `dn` or `cfgok`.
- [x] **PT-055 Daily 06:00 UTC update.** Send UTC `ts` and automatic `Tt`, `Ht`, and `sL` schedule updates, preserving manual schedules and the missing-sun-times fallback (PAR-031).
- [x] **PT-056 Sun times.** Request needed sun-time plans from the Controller, which owns fetching, storage, and retries (PAR-028).
- [x] **PT-057 Maintenance disable and resume.** Close and keep the port closed until resumed, reporting maintenance separately from disconnection (PAR-008, API-023, API-024).
- [x] **PT-060 Submit message types.** Submit readings, equipment and window states, device information, diagnostics, and board errors to the Controller for validation and persistence (PAR-016, PAR-017).
- [x] **PT-070 Remove WebSocket server.** Remove the parser WebSocket server and dependency (PAR-007).
- [x] **PT-071 Local command API.** Provide the authenticated, loopback-only command, test, maintenance, status, and diagnostics API; reject unavailable boards and distinguish a serial write from board confirmation (PAR-007, PAR-018, PAR-025).
- [x] **PT-072A Window mode sequencing.** Reserve an initialized window board, acknowledge mode writes in order, and verify flags with `sa`, leaving failures unconfirmed.
- [x] **PT-074 Diagnostics state.** Expose board connection and initialization state, port, connection history, latest messages and retained source errors, and Controller link status (PAR-025, PAR-027).
- [x] **PT-080 Linux service.** Provide build output, a systemd unit example, and documented udev rules for board symlinks (PAR-001, PAR-010).
- [x] **PT-095 Multi-board integration.** Verify disconnect and reconnect of one simulated board while another remains available.
- [x] **PT-096 Initialization integration.** Verify first-connect and reconnect configuration ordering, `cfgok` gating, and failure and retry behavior against a simulator and Controller stub.
- [x] **PT-099 Controller outage behavior.** Continue serial reads and board commands while reporting failed event submissions without blocking other boards.
- [x] **PT-100 Registry change integration.** Apply Controller registry additions and changes without restarting.

## Deferred (Post-MVP)

- [ ] **PT-075 Parser event recovery.** Journal unaccepted events durably and replay their original identities and timestamps until accepted or staged (PAR-033; CT-025).
- [ ] **PT-090 Protocol unit tests.** Verify every documented reply and error, including scaled values and malformed lines.
- [x] **PT-091 Command format tests.** Verify documented command formats, case, and field order.
- [x] **PT-093 Schedule tests.** Verify automatic and manual schedules and missing-sun-time fallback.
- [x] **PT-094 Controller client tests.** Verify authentication, timeouts, and failed delivery.
- [ ] **PT-098 Outage recovery integration.** Verify recovery files survive restart, replay without duplicate acceptance, and report file or replay failures.
