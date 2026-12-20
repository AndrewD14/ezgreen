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
| PAR-001 | The parser shall run on the Raspberry Pi as a service separate from the website and Controller/API, and its code shall reside in `ezgreen-parser`. |
| PAR-002 | The parser shall be the only process that opens the Arduino serial ports. |
| PAR-003 | The parser shall support more than one Arduino board connected at the same time, including plant, environmental, and window controllers. |
| PAR-004 | USB serial is the initial board transport. Ethernet may replace it later; that transport is unconfirmed and out of scope until defined. Wi-Fi is not supported because it disconnected too often. |
| PAR-005 | Message formats shall follow [GreenhouseCommands.md](../GreenhouseCommands.md). |
| PAR-006 | The parser shall write persisted data to the local PostgreSQL database. The schema it depends on shall reside in `ezgreen-parser`. |
| PAR-007 | The parser's control and notification interface shall be reachable only from localhost and shall be used only by the Controller/API. |
| PAR-008 | The parser shall support disabling and releasing a selected board's serial connection for hardware replacement, and resuming it afterward, as defined in API-023 and API-024. |
| PAR-009 | Commands to the same board shall be written one at a time in order; boards shall be handled independently, as defined in API-028. |

## Connection management

| ID | Requirement | Acceptance condition |
| --- | --- | --- |
| PAR-010 | Each configured board shall have a stable name and a board type (plant, environmental, or window). Boards shall be identified by stable hardware attributes rather than by an operating-system port path that can change. | A board reconnected to a different USB port, or re-enumerated after reboot, keeps the same name and its data stays attributed to it. |
| PAR-011 | The parser shall detect when a configured board appears or disappears and open or close its connection automatically, except while the board is disabled for maintenance. | Unplugging and replugging a board restores communication without restarting the parser. Other boards keep operating. |
| PAR-012 | The parser shall report each board's connection state (for example connecting, connected, disconnected, error, disabled for maintenance) and record connect and disconnect events with timestamps. | The Controller/API can show current state for every configured board, including boards never seen since start-up. |
| PAR-013 | A failure on one board, or of the database, shall not stop the parser from reading other boards. | Database outage or a misbehaving board does not crash the parser or block other boards' serial reading. |
| PAR-021 | Board definitions (name, board type, identifying hardware attributes, serial settings, enabled state) shall be stored in PostgreSQL and managed by administrators through the website. The parser shall pick up added, changed, or removed boards without a restart. | An administrator can register a replacement board from the website and the parser connects to it without editing files or redeploying. |
| PAR-022 | When a board connects, the parser shall set the board's clock to the Pi's current time using the `ts` command. It shall not resynchronize periodically. | After every connect, including reconnects and replacements, the board receives a `ts` command before normal operation. A failed time set is reported as a board error, not ignored. |

## Receiving data

| ID | Requirement | Acceptance condition |
| --- | --- | --- |
| PAR-014 | The parser shall parse every reply and error code in the command reference, converting scaled integers to real values and recording both the board's timestamp and the time received. | Each documented reply type maps to a defined result; documented error codes resolve to the reference's description. |
| PAR-015 | Lines that cannot be parsed shall be stored with the reason, the board, and receive timing, without being treated as valid data. | Malformed input is visible for diagnostics and never produces a reading. |
| PAR-016 | Every parsed message type that a client page needs shall be persisted, including measurements, equipment states (fans, heating, humidifiers, windows), water levels, device information replies, and board errors. | No documented message type relevant to a client is silently discarded. |
| PAR-017 | After a persisted write succeeds, the parser shall emit a change notification identifying the affected data and board so the Controller/API can signal the matching client topics (API-025, API-026). No notification shall be sent for a failed write. | A client refresh triggered by a notification always finds the new data. |
| PAR-023 | To keep storage small, the parser shall store a measurement or equipment state only when its value differs from the last stored value for the same board and source. The board's timestamp alone does not count as a change. The first value after parser start-up or board reconnect shall always be stored. Board errors, device information replies, and unparsed lines are not deduplicated. | Hundreds of identical readings produce one row. A restart or reconnect always records a fresh starting value. |
| PAR-024 | Consumers shall treat the latest stored value as the current value while its board is connected, and as holding until the next stored change when drawing history and trends. The parser shall expose board connection state so consumers can tell a steady value from a board that stopped reporting. | A sensor that stays at 72 °F for hours shows as 72 °F now and as a flat line in charts; a disconnected board's last value is not presented as live. |

## Developer diagnostics

Supports the developer troubleshooting page (previously the `testsite-old` Monitor page).

| ID | Requirement | Acceptance condition |
| --- | --- | --- |
| PAR-025 | The parser shall make available, for every configured board: connection state, the current port path, whether it has connected since start-up, and the latest message received from each source on that board (including errors). | Developers can see at a glance which boards are connected, which lost their connection, and what each last reported. |
| PAR-026 | The parser shall store connect and disconnect events, and unparsed lines with the raw text (control characters preserved), the reason, the port path, the time since the previous serial read, and the size of the read chunk. | Developers can see when boards dropped and diagnose garbled lines or the Pi falling behind on serial reads. |
| PAR-027 | The parser shall report whether its own link to the database is working. | The troubleshooting page can distinguish "board disconnected" from "parser cannot write to the database". |

## Sending commands

| ID | Requirement | Acceptance condition |
| --- | --- | --- |
| PAR-018 | The parser shall accept commands only from the Controller/API, addressed to a named board, and report whether the command was written to that board's serial connection. | Commands to an unknown, disconnected, or disabled board are rejected with a specific reason and nothing is written. |
| PAR-019 | Where the command reference defines a reply or error for a command, the parser shall report that outcome back to the Controller/API, or report that no reply arrived within a defined time. | The Controller/API can distinguish "written", "board confirmed", "board reported an error", and "no reply" (API-017). |
| PAR-020 | The parser shall not retry board commands automatically unless a command is designated safe to repeat. | Equipment commands are never sent twice because of a parser retry. |

## Sun times

| ID | Requirement | Acceptance condition |
| --- | --- | --- |
| PAR-028 | The parser shall fetch sunrise and sunset times for the greenhouse location from api.sunrise-sunset.org and store them. This is the only permitted outbound internet use; the rest of the system shall keep working without internet. | Losing internet access does not stop data collection or commands; only sun times stop updating, and missing days are fetched once access returns. |
| PAR-029 | Wherever sun times are shown, the website shall display the attribution link required by sunrise-sunset.org. | Every view using sun times links to sunrise-sunset.org. |

## Current behavior gaps

Recorded from `ezgreen-parser` for later tasks; not requirements by themselves.

- The parser's WebSocket server listens on all network interfaces by default; PAR-007 requires localhost only.
- After a failed database write, the parser still sends a change notification (conflicts with PAR-017).
- Only moisture, temperature, humidity, luminosity, and error messages are stored. Fan, heating, humidifier, window, water-level, and device information messages are dropped (PAR-016).
- The error descriptions in `serialProtocol.ts` do not match the current command reference: several plant codes are offset, and environmental codes E002–E028 have different meanings.
- Readings are stored only when a value changes (matches PAR-023), but the change check uses an in-memory cache that the website cannot inspect.
- Board definitions are hard-coded in `devices.config.ts`; there is no board type, maintenance state, or database registry (PAR-021).
- Board clocks are never set on connect (PAR-022).
- Commands are written without a per-board queue, and replies are not matched to the commands that triggered them.
- A `dn` "ready" message is parsed but is not in the command reference.
- The parser does not report its database link status (PAR-027).

## Open decisions

| Topic | Decision still needed |
| --- | --- |
| Board identity | Which hardware attribute identifies a board (USB serial number, udev symlink, or both) and what happens when a replacement board has a different serial number. |
| Reply correlation | Which replies confirm which commands and the reply timeout per command (shared with Controller/API). |
| Serial settings | Baud rate per board (currently 1,000,000 for production boards) and line terminator. |
| Diagnostics retention | How long connection events, unparsed lines, and board errors are kept. |
| Ethernet transport | Protocol and discovery if boards move to Ethernet. |

## Verification expectations

- Unit tests: parsing every documented reply and error code, scaled-value
  conversion, malformed-line handling, and command formatting.
- Integration tests with simulated serial devices: multiple boards, hot-plug
  and reconnect, maintenance disable/resume, per-board command ordering, reply
  timeouts, database outage, and notification only after committed writes.
- Tests for change-only storage: identical values produce one row, a changed
  value or a reconnect produces a new row, and errors are never suppressed.
- Tests that a `ts` command is sent on every connect, and that registry
  changes in PostgreSQL take effect without restarting the parser.
- A diagnostic tool for raw serial inspection with the parser stopped (the
  existing `serial-diag.mjs`).
