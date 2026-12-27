# Parser Requirements

Status: Draft for review. Confirmed constraints are separated from proposed
behavior and unresolved decisions. This is a target specification; the
"Current behavior gaps" section records where `ezgreen-parser` differs today.

Companion design: [design.md](design.md). Tasks: [tasks.md](tasks.md).

## Purpose

Own every connection to the greenhouse Arduino boards: open and maintain the
serial links, turn board messages into stored data, send commands on behalf of
the Controller/API, and report connection health.

## Confirmed constraints

| ID | Requirement |
| --- | --- |
| PAR-001 | The parser shall run on the greenhouse server (GMKtec NucBox K5 mini PC, AMD Ryzen 7 7735HS) running Linux, as a service separate from the website and Controller/API, and its code shall reside in `ezgreen-parser`. |
| PAR-002 | The parser shall be the only process that opens the Arduino serial ports. |
| PAR-003 | The parser shall support more than one Arduino board connected at the same time, including plant, environmental, and window controllers. |
| PAR-004 | Boards shall connect over USB serial only, at the board's stored baud rate (PAR-021; 1,000,000 for current boards), with every command and reply ending in `\n`. Ethernet and Wi-Fi are not supported. |
| PAR-005 | Message formats shall follow [GreenhouseCommands.md](../GreenhouseCommands.md). |
| PAR-006 | The parser shall write persisted data to the local PostgreSQL database. The schema it depends on shall reside in `ezgreen-parser`. |
| PAR-007 | The parser shall expose a command and control API, reachable only from localhost and used only by the Controller/API. The parser shall send its notifications by calling a localhost endpoint on the Controller/API. The parser shall not host a WebSocket server; client WebSockets belong to the Controller/API (API-025). |
| PAR-008 | The parser shall support disabling and releasing a selected board's serial connection for hardware replacement, and resuming it afterward, as defined in API-023 and API-024. |
| PAR-009 | Commands to the same board shall be written one at a time in order; boards shall be handled independently, as defined in API-028. |

## Connection management

| ID | Requirement | Acceptance condition |
| --- | --- | --- |
| PAR-010 | Each configured board shall have a stable name and a board type (plant, environmental, or window). Boards shall be identified only by their udev symlink (for example `/dev/ttyP1MCU`), never by a kernel port path such as `/dev/ttyUSB0` that can change. | A board reconnected to a different USB port, or re-enumerated after reboot, keeps the same name and its data stays attributed to it. A replacement board is picked up once its udev rule points the same symlink at it. |
| PAR-011 | The parser shall detect when a configured board appears or disappears and open or close its connection automatically, except while the board is disabled for maintenance. | Unplugging and replugging a board restores communication without restarting the parser. Other boards keep operating. |
| PAR-012 | The parser shall report each board's connection state (for example connecting, initializing, connected, disconnected, error, disabled for maintenance) and record connect and disconnect events with timestamps. | The Controller/API can show current state for every configured board, including boards never seen since start-up. |
| PAR-013 | A failure on one board, or of the database, shall not stop the parser from reading other boards. | Database outage or a misbehaving board does not crash the parser or block other boards' serial reading. |
| PAR-021 | Board definitions (name, board type, udev symlink, baud rate, enabled state) shall be stored in PostgreSQL and managed by developers through the website's Config page (WEB-080). The parser shall pick up added, changed, or soft-deleted boards without a restart. A soft-deleted board (API-029) shall no longer be treated as configured. | A developer can register a board from the website and the parser connects to it without editing files or redeploying. A soft-deleted board is no longer connected even if its udev symlink still exists. |
| PAR-022 | Every time the parser opens a board's serial connection, it shall set the board's clock to the server's current time using the `ts` command. It shall also resend `ts` to every connected board once a day at about 02:00 local time to correct drift. | After every connect, including reconnects and replacements, the board receives a `ts` command before normal operation, and each connected board receives one more every day near 02:00. A failed time set is reported as a board error, not ignored. |
| PAR-030 | On every serial connection, including the first connection and every reconnect regardless of why the board was offline, the parser shall set the clock (PAR-022), read the board's current full configuration from PostgreSQL (zones, devices, sensors, set points, schedules, and so on), and send all applicable settings to the board. Configuration commands may be sent in any order, one at a time (PAR-009). For plant and environmental boards, the parser shall send `dn\n` after the last configuration command to tell the board it can begin normal operation. The parser shall wait for `cfgok\n` from that board before beginning normal data collection and reporting successful initialization to the Controller/API. Other boards keep operating during initialization. | Even a brief disconnect triggers a full resend of the current stored configuration, not just changed settings. Sending `dn` does not complete initialization on the parser side; the board must reply with `cfgok`. A configuration command that fails is reported as a board error. If the configuration cannot be read because the database is unavailable, or the expected `cfgok` does not arrive, the board stays uninitialized, an alert is sent, and initialization is retried. |
| PAR-031 | Each zone's temperature, humidity, and light schedules are each set to automatic or manual (WEB-046), stored in PostgreSQL. For each schedule set to automatic, the parser shall send the day's sunrise and sunset times (PAR-028) to the zone's environmental board: `Tt;z#;dh;dm;nh;nm` (temperature), `Ht;z#;dh;dm;nh;nm` (humidity), and `sL;z#;eh;em;dh;dm` (light, enabled at sunrise and disabled at sunset). For `Tt`/`Ht`, `dh`/`dm` is sunrise and `nh`/`nm` is sunset. Times are hour (`0`–`23`) and minute in the greenhouse's local time, the same clock the board is set to by `ts`. It shall do this once a day alongside the 02:00 clock sync, and during initialization on connect (PAR-030). Schedules set to manual are sent with their stored manual times instead of sun times, during initialization and when changed, and are never overwritten by sun times. Stored manual times for a schedule set to automatic are never sent. | Every automatic schedule follows the new day's sun times daily and after every connect, and every manual schedule keeps its configured times. Each schedule receives only the times for its selected mode. If today's times are not available at 02:00, the parser reports this and the board keeps the times it already has. On connect without today's times, the parser sends the most recent stored day for automatic schedules so a reset board is not left without a schedule, and reports that it did so. |

## Receiving data

| ID | Requirement | Acceptance condition |
| --- | --- | --- |
| PAR-014 | The parser shall parse every reply and error code in the command reference (`P###`, `E###`, `W###`, and `U###`), converting scaled integers to real values and recording both the board's timestamp and the time received. Error parameters shall be read according to each code's parameter column (plant, sensor, pump, zone, and so on). | Each documented reply type maps to a defined result; documented error codes resolve to the reference's description, with their parameters attributed correctly. |
| PAR-015 | Lines that cannot be parsed shall be stored with the reason, the board, and receive timing, without being treated as valid data. | Malformed input is visible for diagnostics and never produces a reading. |
| PAR-016 | Every parsed message type that a client page needs shall be persisted, including measurements, equipment states (fans, heating, humidifiers, windows), water levels, device information replies, and board errors. | No documented message type relevant to a client is silently discarded. |
| PAR-017 | After a persisted write succeeds, the parser shall send a change notification to the Controller/API identifying the board, the kind of data, and the specific item it belongs to (for example plant, zone, window, or sensor number), so the Controller/API can signal both the page-wide and the item-specific client topics (API-025, API-026). When a write fails, the parser shall instead send an alert notification identifying the board and the failure, so the Controller/API can push an error or alert to clients. A failed write shall never produce a change notification. The parser shall also send notifications for board connection-state changes (PAR-012) and database link status changes (PAR-027). | A client refresh triggered by a change notification always finds the new data. A database failure reaches clients as an alert, not a silent gap. |
| PAR-032 | Notifications shall not block serial reading or database writes. If the Controller/API is unreachable or slow, the parser shall drop the notification after a short timeout and keep running; it shall not queue or replay missed notifications. | Stopping the Controller/API does not stop data collection. Clients catch up by re-fetching on reconnect (API-026). |
| PAR-033 | When PostgreSQL is unavailable, the parser shall durably retain pending reading and diagnostic inserts in local recovery file storage, then replay them after the database recovers. It shall not claim the inserts were committed or send their change notifications before they actually commit. Recovery must survive process restart and avoid duplicate records if a commit's result is uncertain. Remove a recovery file only after all of its retained entries are committed. Storage or replay failures shall be reported explicitly. | After a database outage and parser restart, retained readings are inserted once and become visible; a failed write never triggers a committed-data refresh. |
| PAR-023 | To keep storage small, the parser shall store a measurement or equipment state only when its value differs from the last stored value for the same board and source. The board's timestamp alone does not count as a change. The first value after parser start-up or board reconnect shall always be stored. Board errors, device information replies, and unparsed lines are not deduplicated. | Hundreds of identical readings produce one row. A restart or reconnect always records a fresh starting value. |
| PAR-024 | Consumers shall treat the latest stored value as the current value while its board is connected, and as holding until the next stored change when drawing history and trends. The parser shall expose board connection state so consumers can tell a steady value from a board that stopped reporting. | A sensor that stays at 72 °F for hours shows as 72 °F now and as a flat line in charts; a disconnected board's last value is not presented as live. |

## Developer diagnostics

Supports the developer troubleshooting page (previously the `testsite-old` Monitor page).

| ID | Requirement | Acceptance condition |
| --- | --- | --- |
| PAR-025 | The parser shall make available, for every configured board: connection state, the current port path, whether it has connected since start-up, and the latest message received from each source on that board. A source's latest error shall stay shown until that source no longer has the error, rather than being replaced by the next normal message. | Developers can see at a glance which boards are connected, which lost their connection, what each last reported, and which sources are still in error. |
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
| PAR-028 | The parser shall fetch sunrise and sunset times for the greenhouse location from api.sunrise-sunset.org and store them, keeping a rolling 30 days starting today stored. It shall check once a day, fetch only days not already stored, and retry days that fail. Google sign-in is a separate permitted internet use (API-021). Parser collection and board operation shall keep working without internet; local user access follows API-021. | A new database gets the next 30 days on first start-up, and each day the newest day is added. Losing internet access does not stop data collection or board operation; sun-time fetching resumes when access returns. |
| PAR-029 | Wherever sun times are shown, the website shall display the attribution link required by sunrise-sunset.org. | Every view using sun times links to sunrise-sunset.org. |

## Current behavior gaps

Recorded from `ezgreen-parser` for later tasks; not requirements by themselves.

- The parser runs a WebSocket server (`wsSink.ts`) that listens on all network interfaces. Under PAR-007 it should be replaced by a localhost command API, with notifications sent to the Controller/API.
- After a failed database write, the parser still sends a change notification. PAR-017 requires an alert notification instead.
- Only moisture, temperature, humidity, luminosity, and error messages are stored, because that was the test scope. Fan, heating, humidifier, window, water-level, and device information messages must also be stored (PAR-016).
- Board definitions are hard-coded in `devices.config.ts`; there is no board type, maintenance state, or database registry (PAR-021).
- Board clocks are never set, neither on connect nor daily (PAR-022), and no configuration or schedules (`Tt`, `Ht`, `sL`) are sent to boards (PAR-030, PAR-031).
- Commands are written without a per-board queue (PAR-009), and test-request replies are not returned to the request that triggered them (PAR-019).
- The parser does not yet send `dn` after configuration, wait for the board's `cfgok` before starting normal data collection, or report successful initialization to the Controller/API (PAR-030).
- Production board symlinks (`/dev/ttyP1MCU`, ...) are hard-coded in `devices.config.ts` rather than read from the database, and the test entries are matched by Windows COM port and USB serial number (PAR-010, PAR-021).
- The developer view keeps only the latest message per source, so an error is replaced by the next normal message (PAR-025).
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
| P017–P018 | Missing | Update plant failed; assign valve failed |
| E003–E014 | Device "not found" / "max reached" pairs | E004–E021: "not found" / "max reached" / "already exists" triples |
| E015–E018 | Sensor read failures and zone control disabled | Now E024–E027 |
| E022, E023, E028 | Missing | Invalid heating or cooling set points; invalid sensor type |
| W001, U100–U104 | Not recognized; stored as unparsed lines | Window temperature error; shared communication errors |

P001, P003–P011 match apart from wording. P016 "Water-level sensor not found" in the old code is P002 in the reference.

## Open decisions

| Topic | Decision still needed |
| --- | --- |
| Window board initialization | The command reference does not document the `dn`/`cfgok` exchange for window boards. Confirm how window boards signal that configuration is complete (PAR-030). |
| Reply correlation | Which reply answers each developer test request (PAR-019), and the reply timeout. |
| Notification endpoint | The Controller/API endpoint and payload for change, alert, and status notifications (PAR-017). |
| Database retention | No cleanup policy is defined yet for any database table, including connection events, unparsed lines, and board errors. Until it is, rows are kept indefinitely. Hard deletes are reserved for cleanup directly in PostgreSQL (API-029). |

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
  on the first connection and resent after a disconnect even when no settings
  changed. For plant and environmental boards, test that the parser
  sends `dn\n` after the last configuration command and only starts normal data
  collection and reports success to the Controller/API after receiving `cfgok\n`
  from that same board. A missing `cfgok` leaves the board uninitialized.
- Tests that `ts` is sent daily near 02:00 along with `Tt`, `Ht`, or `sL` for each zone
  schedule set to automatic (using local sunrise and sunset), that schedules
  set to manual are sent with their stored times on connect and are not
  changed by the daily update, and that registry changes in
  PostgreSQL take effect without restarting the parser.
- Tests for sun-time fetching: a new database fetches the next 30 days, each
  daily check adds only missing days, and failed days are retried.
- A diagnostic tool for raw serial inspection with the parser stopped (the
  existing `serial-diag.mjs`).
