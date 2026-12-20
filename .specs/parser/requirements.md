# Parser Requirements

Status: Draft for review. Confirmed constraints are separated from proposed
behavior and unresolved decisions. This is a target specification; the
"Current behavior gaps" section records where `ezgreen-parser` differs today.

## Purpose

Own every connection to the greenhouse Arduino boards: open and maintain the
serial links, turn board messages into stored data, send commands on behalf of
the Controller/API, and report connection health.

## Confirmed constraints

| ID | Requirement |
| --- | --- |
| PAR-001 | The parser shall run on the greenhouse server (GMKtec NucBox K5 mini PC, AMD Ryzen 7 7735HS) as a service separate from the website and Controller/API, and its code shall reside in `ezgreen-parser`. |
| PAR-002 | The parser shall be the only process that opens the Arduino serial ports. |
| PAR-003 | The parser shall support more than one Arduino board connected at the same time, including plant, environmental, and window controllers. |
| PAR-004 | USB serial is the initial board transport. Ethernet may replace it later; that transport is unconfirmed and out of scope until defined. Wi-Fi is not supported because it disconnected too often. |
| PAR-005 | Message formats shall follow [GreenhouseCommands.md](../GreenhouseCommands.md). |
| PAR-006 | The parser shall write persisted data to the local PostgreSQL database. The schema it depends on shall reside in `ezgreen-parser`. |
| PAR-007 | The parser shall expose a command and control API, reachable only from localhost and used only by the Controller/API. The parser shall send its notifications by calling a localhost endpoint on the Controller/API. The parser shall not host a WebSocket server; client WebSockets belong to the Controller/API (API-025). |
| PAR-008 | The parser shall support disabling and releasing a selected board's serial connection for hardware replacement, and resuming it afterward, as defined in API-023 and API-024. |
| PAR-009 | Commands to the same board shall be written one at a time in order; boards shall be handled independently, as defined in API-028. |

## Connection management

| ID | Requirement | Acceptance condition |
| --- | --- | --- |
| PAR-010 | Each configured board shall have a stable name and a board type (plant, environmental, or window). Boards shall be identified by stable hardware attributes rather than by an operating-system port path that can change. | A board reconnected to a different USB port, or re-enumerated after reboot, keeps the same name and its data stays attributed to it. |
| PAR-011 | The parser shall detect when a configured board appears or disappears and open or close its connection automatically, except while the board is disabled for maintenance. | Unplugging and replugging a board restores communication without restarting the parser. Other boards keep operating. |
| PAR-012 | The parser shall report each board's connection state (for example connecting, initializing, connected, disconnected, error, disabled for maintenance) and record connect and disconnect events with timestamps. | The Controller/API can show current state for every configured board, including boards never seen since start-up. |
| PAR-013 | A failure on one board, or of the database, shall not stop the parser from reading other boards. | Database outage or a misbehaving board does not crash the parser or block other boards' serial reading. |
| PAR-021 | Board definitions (name, board type, identifying hardware attributes, serial settings, enabled state) shall be stored in PostgreSQL and managed by administrators through the website. The parser shall pick up added, changed, or removed boards without a restart. | An administrator can register a replacement board from the website and the parser connects to it without editing files or redeploying. |
| PAR-022 | Every time the parser opens a board's serial connection, it shall set the board's clock to the server's current time using the `ts` command. It shall also resend `ts` to every connected board once a day at about 02:00 local time to correct drift. | After every connect, including reconnects and replacements, the board receives a `ts` command before normal operation, and each connected board receives one more every day near 02:00. A failed time set is reported as a board error, not ignored. |
| PAR-030 | After setting the clock on connect, the parser shall read the board's full configuration from PostgreSQL (zones, devices, sensors, set points, schedules, and so on) and send it to the board to initialize it, so a board that was disconnected, reset, or replaced matches what is configured. Only after initialization finishes shall the parser begin normal data collection from that board. Other boards keep operating during initialization. | A replaced or reset board operates with the configured setup without anyone re-entering it, and its readings are collected only after it is initialized. A configuration command that fails is reported as a board error. If the configuration cannot be read because the database is unavailable, the board stays uninitialized, an alert is sent, and initialization is retried. |
| PAR-031 | The parser shall send each environmental board the day's sunrise and sunset times (PAR-028) using `Tt;z#;dh;dm;nh;nm`, one command for each zone configured on that board. `dh`/`dm` is sunrise and `nh`/`nm` is sunset, as hour (`0`–`23`) and minute in the greenhouse's local time, the same clock the board is set to by `ts`. It shall do this once a day alongside the 02:00 clock sync, and during initialization on connect (PAR-030). | Every zone receives the new day's sun times daily and after every connect. If today's times are not available at 02:00, the parser reports this and the board keeps the times it already has. On connect without today's times, the parser sends the most recent stored day so a reset board is not left without a schedule, and reports that it did so. |

## Receiving data

| ID | Requirement | Acceptance condition |
| --- | --- | --- |
| PAR-014 | The parser shall parse every reply and error code in the command reference (`P###`, `E###`, `W###`, and `U###`), converting scaled integers to real values and recording both the board's timestamp and the time received. Error parameters shall be read according to each code's parameter column (plant, sensor, pump, zone, and so on). | Each documented reply type maps to a defined result; documented error codes resolve to the reference's description, with their parameters attributed correctly. |
| PAR-015 | Lines that cannot be parsed shall be stored with the reason, the board, and receive timing, without being treated as valid data. | Malformed input is visible for diagnostics and never produces a reading. |
| PAR-016 | Every parsed message type that a client page needs shall be persisted, including measurements, equipment states (fans, heating, humidifiers, windows), water levels, device information replies, and board errors. | No documented message type relevant to a client is silently discarded. |
| PAR-017 | After a persisted write succeeds, the parser shall send a change notification to the Controller/API identifying the affected data and board, so the Controller/API can signal the matching client topics (API-025, API-026). When a write fails, the parser shall instead send an alert notification identifying the board and the failure, so the Controller/API can push an error or alert to clients. A failed write shall never produce a change notification. The parser shall also send notifications for board connection-state changes (PAR-012) and database link status changes (PAR-027). | A client refresh triggered by a change notification always finds the new data. A database failure reaches clients as an alert, not a silent gap. |
| PAR-032 | Notifications shall not block serial reading or database writes. If the Controller/API is unreachable or slow, the parser shall drop the notification after a short timeout and keep running; it shall not queue or replay missed notifications. | Stopping the Controller/API does not stop data collection. Clients catch up by re-fetching on reconnect (API-026). |
| PAR-023 | To keep storage small, the parser shall store a measurement or equipment state only when its value differs from the last stored value for the same board and source. The board's timestamp alone does not count as a change. The first value after parser start-up or board reconnect shall always be stored. Board errors, device information replies, and unparsed lines are not deduplicated. | Hundreds of identical readings produce one row. A restart or reconnect always records a fresh starting value. |
| PAR-024 | Consumers shall treat the latest stored value as the current value while its board is connected, and as holding until the next stored change when drawing history and trends. The parser shall expose board connection state so consumers can tell a steady value from a board that stopped reporting. | A sensor that stays at 72 °F for hours shows as 72 °F now and as a flat line in charts; a disconnected board's last value is not presented as live. |

## Developer diagnostics

Supports the developer troubleshooting page (previously the `testsite-old` Monitor page).

| ID | Requirement | Acceptance condition |
| --- | --- | --- |
| PAR-025 | The parser shall make available, for every configured board: connection state, the current port path, whether it has connected since start-up, and the latest message received from each source on that board (including errors). | Developers can see at a glance which boards are connected, which lost their connection, and what each last reported. |
| PAR-026 | The parser shall store connect and disconnect events, and unparsed lines with the raw text (control characters preserved), the reason, the port path, the time since the previous serial read, and the size of the read chunk. | Developers can see when boards dropped and diagnose garbled lines or the server falling behind on serial reads. |
| PAR-027 | The parser shall report whether its own link to the database is working. | The troubleshooting page can distinguish "board disconnected" from "parser cannot write to the database". |

## Sending commands

| ID | Requirement | Acceptance condition |
| --- | --- | --- |
| PAR-018 | The parser shall accept commands only from the Controller/API, addressed to a named board, and report whether the command was written to that board's serial connection. | Commands to an unknown, disconnected, or disabled board are rejected with a specific reason and nothing is written. |
| PAR-019 | For on-demand test requests from the developer page (for example `sh`, `st`, `sl`, `sp`, `sw`, and `di`), the parser shall return the board's reply or error to that request, or report that no reply arrived within a defined time. For other commands, the parser reports whether the command was written; replies and errors that arrive later are stored and notified like any other board message. | A developer testing a specific sensor sees that sensor's reply in response to the request. The Controller/API can distinguish "written", "board replied", "board reported an error", and "no reply" for test requests (API-017). |
| PAR-020 | The parser shall not retry board commands automatically unless a command is designated safe to repeat. | Equipment commands are never sent twice because of a parser retry. |

## Sun times

| ID | Requirement | Acceptance condition |
| --- | --- | --- |
| PAR-028 | The parser shall fetch sunrise and sunset times for the greenhouse location from api.sunrise-sunset.org and store them, keeping a rolling 30 days starting today stored. It shall check once a day, fetch only days not already stored, and retry days that fail. This is the only permitted outbound internet use; the rest of the system shall keep working without internet. | A new database gets the next 30 days on first start-up, and each day the newest day is added. Losing internet access does not stop data collection or commands; only sun-time fetching stops, and missing days are fetched once access returns. |
| PAR-029 | Wherever sun times are shown, the website shall display the attribution link required by sunrise-sunset.org. | Every view using sun times links to sunrise-sunset.org. |

## Current behavior gaps

Recorded from `ezgreen-parser` for later tasks; not requirements by themselves.

- The parser runs a WebSocket server (`wsSink.ts`) that listens on all network interfaces. Under PAR-007 it should be replaced by a localhost command API, with notifications sent to the Controller/API.
- After a failed database write, the parser still sends a change notification. PAR-017 requires an alert notification instead.
- Only moisture, temperature, humidity, luminosity, and error messages are stored, because that was the test scope. Fan, heating, humidifier, window, water-level, and device information messages must also be stored (PAR-016).
- Board definitions are hard-coded in `devices.config.ts`; there is no board type, maintenance state, or database registry (PAR-021).
- Board clocks are never set, neither on connect nor daily (PAR-022), and no configuration or sun times (`Tt`) are sent to boards (PAR-030, PAR-031).
- Commands are written without a per-board queue (PAR-009), and test-request replies are not returned to the request that triggered them (PAR-019).
- A `dn` "ready" message is parsed but is not in the command reference.
- The parser does not report its database link status (PAR-027).

### Error code changes applied

`serialProtocol.ts` now follows the command reference for every `P###`, `E###`, `W###`, and `U###` code. Each code's parameters are stored in `device_errors` as `plant`, `pump`, or `target_type`/`target`, and the message echoed by U101–U104 is stored in `detail`. The old tables were written before the reference added a "number already exists" code after each "maximum count reached" code, so later codes shifted. Error rows stored before this change use the old meanings:

| Code | Old meaning | Command reference |
| --- | --- | --- |
| P002 | Water valve not found | Water-level sensor not found |
| P012 | Unable to add water-level sensor; max reached | Unable to add plant; plant number already exists |
| P013 | Unable to add water pump; max reached | Unable to add water-level sensor; max reached |
| P014 | Failed to update plant; plant not found | Unable to add water-level sensor; number already exists |
| P015 | Failed to assign water valve; plant not found | Unable to add water pump; max reached |
| P016 | Water-level sensor not found | Unable to add water pump; number already exists |
| P017–P019 | Missing | Update plant failed; assign valve failed; water-level sensor not found |
| E003–E014 | Device "not found" / "max reached" pairs | E004–E021: "not found" / "max reached" / "already exists" triples |
| E015–E018 | Sensor read failures and zone control disabled | Now E024–E027 |
| E022, E023, E028 | Missing | Invalid heating or cooling set points; invalid sensor type |
| W001, U100–U104 | Not recognized; stored as unparsed lines | Window temperature error; shared communication errors |

P001, P003–P011 match apart from wording. In the reference, both P002 and P019 read "Water-level sensor not found"; confirm whether one of them should be different, possibly "Water valve not found" as the old code had for P002.

## Open decisions

| Topic | Decision still needed |
| --- | --- |
| Board identity | Which hardware attribute identifies a board (USB serial number, udev symlink, or both) and what happens when a replacement board has a different serial number. |
| Reply correlation | Which reply answers each developer test request (PAR-019), and the reply timeout. |
| Configuration commands | The order and pacing of the commands that initialize a board from its PostgreSQL configuration (PAR-030), and how the parser knows initialization finished. |
| Humidity schedule | Whether `Ht;z#;dh;dm;nh;nm` (day/night humidity schedule) should also follow sunrise and sunset, or stay a user-configured schedule. |
| Notification endpoint | The Controller/API endpoint and payload for change, alert, and status notifications (PAR-017). |
| P002/P019 duplicate | Both read "Water-level sensor not found" in the command reference. |
| Serial settings | Baud rate per board (currently 1,000,000 for production boards) and line terminator. |
| Diagnostics retention | How long connection events, unparsed lines, and board errors are kept. |
| Ethernet transport | Protocol and discovery if boards move to Ethernet. |

## Verification expectations

- Unit tests: parsing every documented reply and error code, scaled-value
  conversion, malformed-line handling, and command formatting.
- Integration tests with simulated serial devices: multiple boards, hot-plug
  and reconnect, maintenance disable/resume, per-board command ordering, test
  request replies and timeouts, database outage, change notification only after
  committed writes, alert notification after failed writes, and continued
  operation while the Controller/API is unreachable.
- Tests for change-only storage: identical values produce one row, a changed
  value or a reconnect produces a new row, and errors are never suppressed.
- Tests that `ts` and the board's full configuration from PostgreSQL are sent
  on every connect before data collection starts, that `ts` and a `Tt` for
  each zone are sent daily near 02:00, that `Tt` times are local sunrise and
  sunset, and that registry changes in PostgreSQL take effect
  without restarting the parser.
- Tests for sun-time fetching: a new database fetches the next 30 days, each
  daily check adds only missing days, and failed days are retried.
- A diagnostic tool for raw serial inspection with the parser stopped (the
  existing `serial-diag.mjs`).
