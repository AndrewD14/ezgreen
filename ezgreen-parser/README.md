# ezgreen-parser

Standalone daemon that owns the greenhouse Arduino serial ports and submits
their events to the local Controller/API. It does not host WebSockets or open
a PostgreSQL connection.

**Protocol update in progress:** The current implementation and its tests
predate the revised [command reference](../.specs/GreenhouseCommands.md).
Board-facing sensor, actuator, and zone IDs, UTC clocks and schedules,
message formats, error handling, simulator behavior, and identity guards must
be reconciled before hardware deployment. See
[parser tasks](../.specs/parser/tasks.md) and
[Controller tasks](../.specs/controller-api/tasks.md).

## Layout

```
src/
  main.ts                 entry point: builds the collector and handles shutdown
  collector.ts            port discovery loop + per-device parsing, emits readings/events
  sinks/
    sink.ts               event record types and sink interface
    consoleSink.ts        echoes to stdout when LOG_READINGS=1
  controller/
    client.ts             authenticated board registry and event submission
    eventSink.ts          submits collector events to the Controller/API
  serial/
    commands.ts           typed board-command formatter
    serialProtocol.ts     board-reply parser
    serialUsb.ts          SerialDevice: one open port + ReadlineParser
  notifications/          loopback Controller/API notifications
  simulator/              loopback simulator and control API
scripts/
  serial-diag.mjs         raw-port diagnostic; run with the daemon stopped
```

## Running

```
npm install
npm run dev            # tsx watch
npm run build && npm start
npm test               # run parser unit tests
npm run test:watch     # rerun tests while developing
```

Parser tests cover serial protocol, transport, and Controller/API client
behavior. PostgreSQL-backed integration tests belong to `ezgreen-controller`.

## Controller/API boundary

The parser submits authenticated event records to
`POST /internal/parser/events`. The Controller/API validates and commits them,
or durably stages them when configured for database-outage recovery, before
acceptance. The Controller sends topic refreshes after commit; the parser sends
separate notifications only for compatibility with older Controllers.
Command outcomes use the same event envelope: writes report `written` or
`writeFailed`, and tests report `reply`, `boardError`, `timeout`, or
`disconnected`. Records include the board, optional database board ID, operation,
command, optional parsed reply/error, and timestamp. Outcome submission runs
asynchronously and uses the configured recovery journal; the Controller stores
accepted outcomes and publishes diagnostics refreshes.
PostgreSQL configuration, writes, and client notifications belong to
`ezgreen-controller`; see its README for database setup and commands.
On serial open the parser waits for `ready`, sets the board clock, obtains the
board's cached configuration, and sends it with acknowledgements before
accepting readings or user commands. Plant and environmental boards must also
acknowledge `dn` with `ok` and then return `cfgok`. Initialization failures close the connection for a later retry.
Initialization and daily-schedule status notifications follow the same
configured recovery path as parser records.
The current configuration snapshot binds plant and environmental zone numbers to
database identities. This is legacy behavior: the target protocol identifies
moisture readings by the sensor's database ID and zone readings by the zone's
database ID. The Controller associates sensors with plants. Readings retain their
captured identities through delayed recovery;
readings without an identity are not attributed using current assignments.
Plant readings also carry the dry and wet calibration sent during initialization,
when usable. Configuration-changing plant commands invalidate the affected
identity and calibration until reconnect; calibration commands invalidate known
calibrations. Older recovery records remain uncalibrated.
Deploy the Controller and parser updates together after applying the Controller
schema migrations.
The parser accepts `sim://127.0.0.1:PORT` (or loopback IPv6) only with
`SIMULATOR_ENABLED=1` and `NODE_ENV=development` or `test`; it refuses
simulator connections in production or when the environment is unspecified.

Build and run the simulator with `npm run build` and `npm run simulator`.
Set `SIMULATOR_ENABLED=1` and `NODE_ENV=development` or `test` first.
The default control API is `http://127.0.0.1:17600`. `GET /boards` lists
boards; `GET /boards/{name}/commands` returns up to the last 1,024 commands,
their connection numbers, and a count of older dropped entries.
`GET /boards/{name}/actuators` reports directly commanded relay states for a
plant or environmental simulator board. This simulated state resets on
connection and does not model actual hardware or validate relay existence.
`POST /boards/{name}/action` accepts JSON actions:
`{"action":"send","line":"P007;1"}`, `{"action":"disconnect"}`,
`{"action":"silent","enabled":true}`, and
`{"action":"skipCfgok","enabled":true}`. Board names in URLs must be
percent-encoded. Run `npm run simulator -- --help` for port and board options.
The simulator currently handles selected configuration and test commands;
plant, environmental equipment, and I2C sensor device-information requests
are also supported. Environmental temperature, humidity, and lighting
schedules, automatic-control flags, thresholds, and intervals are retained per
zone. Window temperature thresholds and zone configuration are retained for
the connection; invalid thresholds return `W001`. The simulator
does not yet use them to drive automatic window motion. DHT22 information
remains unsupported by the simulator; the updated reference specifies an empty
final I2C field. Unsupported commands and
information types return `U101` and are logged. Full command behavior
remains under development.

Database integration tests run in `ezgreen-controller`.

Environment: see `.env.example`. The intended design sends typed events and
command outcomes to the Controller/API using a randomly generated
`PARSER_NOTIFICATION_SECRET` of 32-256 printable ASCII characters without
spaces. Keep it private and separate from the website secret. Requests use
`x-ezgreen-parser-secret` and refuse redirects. The Controller/API owns
database persistence, recovery of accepted events, and client notifications.

The optional command and diagnostics API is enabled with `PARSER_API_ENABLED=1`,
`PARSER_API_PORT` (default 8782), and a random `PARSER_API_SECRET` of 32-256
printable ASCII characters without spaces, distinct from the notification
secret. It binds only to `127.0.0.1`. The trusted controller can use
`GET /internal/diagnostics` with `x-ezgreen-parser-api-secret`; it must
authorize its own callers before forwarding this information. Board status
does not imply initialization; a separate field reports its initialization
phase. Snapshots include the configured database board ID, or null when it is
not configured, and the current connection's start time, or null when
disconnected. Error reports may have cleared. The
Controller/API's ADMIN diagnostics route can fetch this snapshot using the
same API secret. Its command and test routes are also available to the
Controller/API. A test is rejected as busy while an earlier command reply is
pending. If an earlier reply times out or cannot be attributed, reconnect the
board before testing again.

`POST /internal/resync` with `{ "board", "boardId" }` re-applies the
Controller's committed configuration to a connected board by closing and
reopening its port; the board resets, sends `ready`, and the normal
initialization path fetches a fresh snapshot. It is rejected for unknown,
disconnected, disabled, or maintenance-disabled boards and is busy while a
test is in progress. A `202 { "status": "accepted" }` means the port was
reopened, not that initialization completed; the outcome is reported through
the usual initialization status events.

**Outage recovery:** When configured with its
own recovery directory, the Controller can durably stage parser events during
a PostgreSQL connection outage, including initialization and daily-schedule
statuses. `PARSER_RECOVERY_DIR` enables parser-owned retry files when
the Controller itself is unreachable; without it those submissions are
best-effort. Replay preserves each board's event order while submitting
different boards independently, retaining original timestamps and captured
identities. Recovery deployment validation remains. WebSocket refresh delivery
itself remains best-effort.

## Shared protocol

After building the parser, another local project can depend on it with
`"ezgreen-parser": "file:../ezgreen-parser"` and import
`formatCommand` and `parseMessage` from `ezgreen-parser/protocol`.
Importing the protocol does not start the parser. For example:

```ts
import { formatCommand } from "ezgreen-parser/protocol";

const command = formatCommand("plant.readPlant", 1); // "sp;1\n"
```

## Readings policy

A reading is stored and notified only when its value changes for that board and source.
The Arduino's timestamp is ignored for this comparison. The first reading after startup
or reconnect is stored, and failed writes do not update the comparison cache.

## Sun times

The Controller/API fetches and stores sun times when configured. The parser
does not fetch them. The target uses UTC `ts` on connection and at 06:00 UTC,
and sends sunrise and sunset to environmental zones with `Tt` when their
temperature schedules are automatic. UTC conversion and updated protocol
compatibility are not yet verified.

sunrise-sunset.org requires a visible attribution link wherever the data is shown.

## Linux service preparation

**Do not enable the service for greenhouse hardware yet.** Initialization,
`cfgok`, and schedule delivery exist for the previous protocol, but they and
the simulator must be updated and verified against the revised command
reference and the actual hardware.

`deploy/ezgreen-parser.service` is an example systemd unit for a dedicated
`ezgreen` user and group, an installation at `/opt/ezgreen/ezgreen-parser`,
and Node at `/usr/bin/node`. Adjust those paths and identities for the server.
Build the project there and put the environment settings from `.env.example`
in `/etc/ezgreen/parser.env`, readable only by the service account and system
administrator. Do not enable the simulator in production.

Give the service account access to the serial device group used by the Linux
distribution (often `dialout`). Configure stable, unique udev symlinks for
the boards using their actual hardware serial numbers. For example, replace
the placeholder with the serial reported by `udevadm info`:

```
SUBSYSTEM=="tty", ATTRS{serial}=="REPLACE_WITH_UNIQUE_SERIAL", SYMLINK+="ttyP1MCU", GROUP="dialout", MODE="0660"
```

Use a different serial and symlink for each board; confirm the target and
permissions after applying the rules. Once initialization is complete and
tested on the server, install the unit under `/etc/systemd/system`, run
`systemd-analyze verify` against it, reload systemd, and start the service.
Verify logs and hardware behavior before enabling it at boot. This unit has
not yet been verified on the target Linux server.
