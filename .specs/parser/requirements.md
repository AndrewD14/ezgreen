# Parser Requirements

Status: Draft for review. Confirmed constraints are separated from proposed
behavior and unresolved decisions. This is a target specification; the
"Current behavior gaps" section records where `ezgreen-parser` differs today.

Companion design: [design.md](design.md). Tasks: [tasks.md](tasks.md).

## Purpose

Own every connection to the greenhouse Arduino boards: open and maintain the
serial links, decode board messages, send commands on behalf of the Controller/API,
and report connection health. The Controller/API is the sole runtime owner of
PostgreSQL access; the parser requests data and submits decoded events through
its authenticated localhost API.

Soil-moisture monitoring is in scope. The Controller and parser must support
the documented watering and tank-level configuration when it is explicitly
present in PostgreSQL; absent configuration must not produce invented hardware
or settings. The website and mobile app will not expose controls for populating
those settings yet. A tank-level sensor measures water in the supply tank, not
moisture in a plant's soil. Configured hardware and watering settings are
included in initialization plans; physical-board validation remains.

## Confirmed constraints

| ID | Requirement |
| --- | --- |
| PAR-001 | The parser shall run on the greenhouse server (GMKtec NucBox K5 mini PC, AMD Ryzen 7 7735HS) running Linux, as a service separate from the website and Controller/API, and its code shall reside in `ezgreen-parser`. |
| PAR-002 | The parser shall be the only process that opens the Arduino serial ports. |
| PAR-003 | The parser shall support more than one Arduino board connected at the same time, including plant, environmental, and window controllers. |
| PAR-004 | Boards shall connect over USB serial only, at the board's stored baud rate (PAR-021; 1,000,000 for current boards), with every command and reply ending in `\n`. Ethernet and Wi-Fi are not supported. |
| PAR-005 | Message formats shall follow [GreenhouseCommands.md](../GreenhouseCommands.md). |
| PAR-006 | The parser shall not connect to PostgreSQL. It shall request board registry and configuration data from the Controller/API and submit readings and diagnostics to it for persistence. The shared schema, migrations, seeds, and E2E database scripts shall reside in `ezgreen-controller`; only the Controller/API shall open runtime database connections. |
| PAR-007 | The parser shall expose a command and control API, reachable only from localhost and used only by the Controller/API. The parser shall call authenticated localhost Controller/API endpoints for registry/configuration requests and event submission. The parser shall not host a WebSocket server; client WebSockets belong to the Controller/API (API-025). |
| PAR-008 | The parser shall support disabling and releasing a selected board's serial connection for hardware replacement, and resuming it afterward, as defined in API-023 and API-024. |
| PAR-009 | Commands to the same board shall be written one at a time in order; boards shall be handled independently, as defined in API-028. |
| PAR-035 | The window controller has linked access to environmental information. The parser selects its zone using `sz` and shall not invent a separate temperature-forwarding serial command. |

## Connection management

| ID | Requirement | Acceptance condition |
| --- | --- | --- |
| PAR-010 | Each configured board shall have a stable name and a board type (plant, environmental, or window). Boards shall be identified only by their udev symlink (for example `/dev/ttyP1MCU`), never by a kernel port path such as `/dev/ttyUSB0` that can change. | A board reconnected to a different USB port, or re-enumerated after reboot, keeps the same name and its data stays attributed to it. A replacement board is picked up once its udev rule points the same symlink at it. |
| PAR-011 | The parser shall detect when a configured board appears or disappears and open or close its connection automatically, except while the board is disabled for maintenance. | Unplugging and replugging a board restores communication without restarting the parser. Other boards keep operating. |
| PAR-012 | The parser shall report each board's connection state (for example connecting, initializing, connected, disconnected, error, disabled for maintenance) and record connect and disconnect events with timestamps. | The Controller/API can show current state for every configured board, including boards never seen since start-up. |
| PAR-013 | A failure on one board, or of the Controller/API or database, shall not stop the parser from reading other boards. | Controller/API or database outage or a misbehaving board does not crash the parser or block other boards' serial reading. |
| PAR-021 | Board definitions (name, board type, udev symlink, baud rate, enabled state) shall be stored in PostgreSQL and managed by developers through the website's Config page (WEB-080). The parser shall request the current registry from the Controller/API and pick up added, changed, disabled, or soft-deleted boards without a restart. A soft-deleted board (API-029) shall no longer be treated as configured. | A developer can register a board from the website and the parser connects to it without editing files or redeploying. A soft-deleted board is no longer connected even if its udev symlink still exists. |
| PAR-022 | Every time the parser opens a board's serial connection, it shall wait for `ready`, then set the board's clock to the current UTC time using `ts`. It shall also resend `ts` to every connected board once a day at 06:00 UTC to correct drift. | After every connect, including reconnects and replacements, the board receives a UTC `ts` command after `ready` and before normal operation, and each connected board receives one more every day at 06:00 UTC. A failed time set is reported as a board error, not ignored. |
| PAR-030 | On every serial connection, including the first connection and every reconnect regardless of why the board was offline, the parser shall wait for `ready`, set the clock (PAR-022), request the board's current full configuration snapshot from the Controller/API (zones, devices, sensors, set points, schedules, and so on), and send all applicable settings to the board. Configuration commands may be sent in any order, one at a time, waiting for each `ok` or error (PAR-009). For plant and environmental boards, the parser shall send `dn\n` after the last configuration command and wait for `ok\n` followed by `cfgok\n` before beginning normal data collection and reporting successful initialization. Window boards finish after their settings are acknowledged and do not receive `dn`. Other boards keep operating during initialization. | Every connection produces `ready` and triggers a full resend of the current stored configuration, not just changed settings. Sending `dn` does not complete plant or environmental initialization; the board must reply with `ok` followed by `cfgok`. A configuration command that fails is reported as a board error. If the configuration cannot be read because the Controller/API is unavailable, or the expected responses do not arrive, the board stays uninitialized, an alert is sent, and initialization is retried. |
| PAR-031 | Each zone's temperature, humidity, and light schedules are each set to automatic or manual (WEB-046), stored in PostgreSQL managed by the Controller/API. For each schedule set to automatic, the parser shall send the day's sunrise and sunset times (PAR-028) to the zone's environmental board: `Tt;z#;dh;dm;nh;nm` (temperature), `Ht;z#;dh;dm;nh;nm` (humidity), and `sL;z#;eh;em;dh;dm` (light, enabled at sunrise and disabled at sunset). For `Tt`/`Ht`, `dh`/`dm` is sunrise and `nh`/`nm` is sunset. Times are UTC hour (`0`–`23`) and minute, matching `ts`. It shall do this once a day alongside the 06:00 UTC clock sync, and during initialization on connect (PAR-030). Schedules set to manual are sent with their stored UTC times instead of sun times, during initialization and when changed, and are never overwritten by sun times. Stored manual times for a schedule set to automatic are never sent. | Every automatic schedule follows the relevant day's sun times daily and after every connect, and every manual schedule keeps its configured times. Each schedule receives only the times for its selected mode. If the required day's times are not available at 06:00 UTC, the parser reports this and the board keeps the times it already has. On connect without those times, the parser sends the most recent stored day for automatic schedules so a reset board is not left without a schedule, and reports that it did so. |

## Receiving data

| ID | Requirement | Acceptance condition |
| --- | --- | --- |
| PAR-014 | The parser shall parse every reply and error code in the command reference (`P###`, `E###`, `W###`, and `U###`), converting only documented scaled values to real values and recording the receive time and the board timestamp when supplied. Sensor, actuator, and zone fields are database IDs; a plant moisture sensor ID is not a plant ID. Error parameters shall be read according to each code's format. | Each documented reply type maps to a defined result; documented error codes resolve to the reference's description, with their parameters attributed correctly. The `cs` reply has no timestamp; IDs, flags, counters, ports, and timestamps are not scaled. |
| PAR-015 | Lines that cannot be parsed shall be stored with the reason, the board, and receive timing, without being treated as valid data. | Malformed input is visible for diagnostics and never produces a reading. |
| PAR-016 | Every parsed message type that an in-scope client page needs shall be persisted, including soil moisture and environmental measurements, tank levels from configured sensors, equipment states (fans, heating, humidifiers, lights, windows), device information replies, and board errors. Window movement reports indicate movement started, not verified completion. Pump and valve state monitoring is not currently provided by the board protocol. | No documented in-scope message type relevant to a client is silently discarded or presented as a verified physical outcome it cannot establish. |
| PAR-017 | The parser shall submit each parsed event to the Controller/API for validation and persistence. The Controller/API shall send a change signal only after the database commit, identifying the board, data kind, and item for broad and item-specific topics (API-025, API-026). If persistence fails, the Controller/API shall handle and notify the failure; no change signal shall be sent. A persistence-failure alert closes automatically when that same event is later successfully committed. The parser shall submit board connection-state changes and its Controller/API link status. | A client refresh triggered by a change signal always finds the new data. A failed persistence operation reaches clients as an error/alert, not a successful data refresh; committing the same event closes its failure alert. |
| PAR-032 | Controller/API calls shall not block serial reading or board commands. The parser shall submit readings and command outcomes asynchronously. The Controller/API shall accept parser events while PostgreSQL is unavailable by durably staging them, then persist them after recovery. | A database outage does not stop serial collection or board control; staged events are committed once and client refreshes follow commit. |
| PAR-033 | The Controller/API owns durable recovery files for accepted parser events and eligible user changes during a database outage. If the Controller/API cannot accept an event, the parser may retain it in its own durable journal and retry it with the original event ID, board timestamp, receive time, and captured identities. The Controller acknowledges an event only after commit or durable staging and deduplicates uncertain retries. The parser shall not claim database persistence or publish client changes. | Pending events survive parser restart, are sent when the Controller/API is reachable again, and are committed once. Controller/API restart replays accepted staged events once; failed persistence never triggers a committed-data refresh. |
| PAR-023 | To keep storage small, the parser shall store a measurement or equipment state only when its value differs from the last stored value for the same board and source. The board's timestamp alone does not count as a change. The first value after parser start-up or board reconnect shall always be stored. Board errors, device information replies, and unparsed lines are not deduplicated. | Hundreds of identical readings produce one row. A restart or reconnect always records a fresh starting value. |
| PAR-024 | Consumers shall treat the latest stored value as the current value while its board is connected, and as holding until the next stored change when drawing history and trends. The parser shall expose board connection state so consumers can tell a steady value from a board that stopped reporting. | A sensor that stays at 72 °F for hours shows as 72 °F now and as a flat line in charts; a disconnected board's last value is not presented as live. |

## Developer diagnostics

Supports the developer troubleshooting page (previously the `testsite-old` Monitor page).

| ID | Requirement | Acceptance condition |
| --- | --- | --- |
| PAR-025 | The parser shall make available, for every configured board: connection state, the current port path, whether it has connected since start-up, and the latest message received from each source on that board. A source's latest error shall stay shown until that source no longer has the error, rather than being replaced by the next normal message. | Developers can see at a glance which boards are connected, which lost their connection, what each last reported, and which sources are still in error. |
| PAR-026 | The parser shall store connect and disconnect events, and unparsed lines with the raw text (control characters preserved), the reason, the port path, the time since the previous serial read, and the size of the read chunk. | Developers can see when boards dropped and diagnose garbled lines or the server falling behind on serial reads. |
| PAR-027 | The parser shall report whether its link to the Controller/API is working; the Controller/API shall report its own database link status. | The troubleshooting page can distinguish "board disconnected", "parser cannot reach the Controller/API", and "Controller/API cannot reach the database". |
| PAR-034 | For a connected, initialized board with at least one enabled, in-scope sensor, monitor board-wide output activity, not an individual sensor. If the board produces no output and no developer test is initiated for 30 seconds, show a board-status warning without sending a notification popup, sound, or vibration; a live refresh may update connected pages. If another 30 seconds pass without output or test initiation, raise a full alert. Suppress this watchdog while a test is pending; a test timeout is reported only to its requester. Include configured, enabled tank-level sensors when tank monitoring is implemented. | A quiet eligible board shows a status-only warning 30 seconds after its last output and produces a full alert after 60 seconds; boards without enabled in-scope sensors do not. Initialization completion, any board output, or test initiation resets the inactivity period. A test request is not treated as an unresponsive-board alert. |

## Sending commands

| ID | Requirement | Acceptance condition |
| --- | --- | --- |
| PAR-018 | The parser shall accept commands only from the Controller/API, addressed to a named board, and report whether the command was written to that board's serial connection. | Commands to an unknown, disconnected, or disabled board are rejected with a specific reason and nothing is written. |
| PAR-019 | For on-demand test requests from the developer page (for example `sh`, `st`, `sl`, `sp`, `sw`, and `di`), the parser shall return the board's reply or error to that request, or report that no reply arrived within 30 seconds only to the requester. The board pauses normal buffer-filling while processing a command, so the data reply after that request's `ok` is its response; an error is the request's result. The parser must not mistake a different command's `ok` for the test's acknowledgement. For other commands, the parser reports whether the command was written; replies and errors that arrive later are stored and notified like any other board message. | A developer testing a specific sensor sees that sensor's reply in response to the request. The Controller/API can distinguish "written", "board replied", "board reported an error", and "no reply" for test requests (API-017). |
| PAR-020 | The parser shall not retry board commands automatically unless a command is designated safe to repeat. | Equipment commands are never sent twice because of a parser retry. |
| PAR-036 | Environmental errors E026 and E027 shall be reported with their documented zone IDs. Clear an affected sensor's error using `ce` with that sensor's ID. E027 switches the board to timer mode automatically; re-enabling `eL` restores sensor-and-timer automatic lighting. | A zone error is not mistaken for a sensor ID, and lighting is not shown as sensor-controlled while it remains in timer mode. |

## Sun times

| ID | Requirement | Acceptance condition |
| --- | --- | --- |
| PAR-028 | The Controller/API shall fetch sunrise and sunset times for the greenhouse location from api.sunrise-sunset.org, convert them to UTC, and store them, keeping a rolling 30 UTC days starting today. It shall check once a day, fetch only days not already stored, and retry days that fail. The parser shall request required sun-time data through the Controller/API. Google sign-in is a separate permitted internet use (API-021). Parser collection and board operation shall keep working without internet; local user access follows API-021. | A new database gets the next 30 days on first start-up, and each day the newest day is added. Losing internet access does not stop data collection or board operation; sun-time fetching resumes when access returns. |
| PAR-029 | Wherever sun times are shown, the website shall display the attribution link required by sunrise-sunset.org. | Every view using sun times links to sunrise-sunset.org. |

## Current behavior gaps

Recorded from `ezgreen-parser` for later tasks; not requirements by themselves.

- Parser database access and sun-time work have moved to the Controller/API; Controller-owned recovery remains incomplete (CT-025, CT-026).
- The Controller handles persistence and post-commit notifications for parser events. The parser retains its own retry journal for events not yet accepted by the Controller. Command-outcome submission and Controller-owned user-change recovery remain incomplete (PAR-017, PAR-033).
- The parser submits reading, diagnostic, and connection records; complete message coverage and Controller-owned post-commit notifications remain to be verified (PAR-016, PAR-017).
- Initialization waits for `ready`, sends the clock, configuration, and schedules, and waits for `cfgok` where specified. Daily automatic schedule updates and Controller alerts are connected. Configured recovery journals retain initialization and daily-schedule statuses during outages; coordination with future schedule mutations remains incomplete (PAR-030, PAR-031).
- The developer view keeps only the latest message per source, so an error is replaced by the next normal message (PAR-025).
- The parser reports its Controller/API link; Controller/API database-health reporting remains incomplete (PAR-027).
- Existing protocol parsing, command formatting, board plans, identity guards,
  simulator behavior, and error handling were built against earlier command
  semantics and require reconciliation with the updated reference before
  deployment. Clock commands, solar-day selection, and schedule times use UTC.

### Historical error-code migration

An earlier implementation aligned error codes with the then-current reference.
The following table records that migration, not verification against the updated
sensor/actuator/zone ID formats. Stored historical rows must not be silently
reinterpreted under changed meanings. The old tables preceded the addition of
"number already exists" codes, so later codes shifted:

| Code | Old meaning | Command reference |
| --- | --- | --- |
| P002 | Water valve not found | Water-level sensor not found |
| P012 | Unable to add water-level sensor; max reached | Unable to add moisture sensor; sensor ID already exists |
| P013 | Unable to add water pump; max reached | Unable to add water-level sensor; max reached |
| P014 | Failed to update plant; plant not found | Unable to add water-level sensor; number already exists |
| P015 | Failed to assign water valve; plant not found | Unable to add water pump; max reached |
| P016 | Water-level sensor not found | Unable to add water pump; number already exists |
| P017–P018 | Missing | Update plant failed; assign valve failed |
| E003–E014 | Device "not found" / "max reached" pairs | E004–E021: "not found" / "max reached" / "already exists" triples |
| E015–E018 | Sensor read failures and zone control disabled | Now E024–E027 |
| E022, E023, E028 | Missing | Invalid heating or cooling set points; invalid sensor type |
| W001, U100–U104 | Not recognized; stored as unparsed lines | Window temperature error; shared communication errors |

P001, P003–P011 match apart from wording. P016 "Water-level sensor not found" in the old code is P002 in the reference.

## Open decisions

| Topic | Decision still needed |
| --- | --- |
| Event submission endpoint | Final Controller/API routes and payloads for configuration snapshots and durable event submission (PAR-017, PAR-032, PAR-033); tracked by CT-026. |
| Database retention | Table-specific retention periods and cleanup are owned by the Controller/API (CT-027). Until approved, rows are retained; parser code performs no database cleanup. |

The board treats a schedule whose end is earlier than its start as crossing
midnight. Physical-board verification remains necessary.

## Verification expectations

- Unit tests: parsing every documented reply and error code, scaled-value
  conversion, malformed-line handling, and command formatting.
- Parser integration tests with simulated serial devices: multiple boards,
  hot-plug and reconnect, maintenance disable/resume, per-board command
  ordering, test request replies and timeouts, and continued serial operation
  while the Controller/API is unreachable.
- Controller/API database tests: change-only storage, durable event receipts,
  change notification only after commit, alert handling after failed writes,
  database outages, and migrations/seeds/E2E tooling.
- Tests that `ts` and the board's full configuration from the Controller/API are sent
  on the first connection and resent after a disconnect even when no settings
  changed. For plant and environmental boards, test that the parser
  sends `dn\n` after the last configuration command and only starts normal data
  collection and reports success to the Controller/API after receiving `cfgok\n`
  from that same board. A missing `cfgok` leaves the board uninitialized.
- Tests that UTC `ts` is sent daily at 06:00 UTC along with `Tt`, `Ht`, or `sL` for each zone
  schedule set to automatic (using sun times returned by the Controller/API), that schedules
  set to manual are sent with their stored times on connect and are not
  changed by the daily update, and registry changes returned by the Controller/API
  take effect without restarting the parser.
- Controller/API tests for sun-time fetching: a new database fetches the next
  30 days, each daily check adds only missing days, and failed days are retried.
- A diagnostic tool for raw serial inspection with the parser stopped (the
  existing `serial-diag.mjs`).
