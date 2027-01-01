# Controller/API Design

Status: Draft for review. This design is derived from the
[Controller/API Requirements](requirements.md); it does not approve routes,
schemas, or implementation choices that remain open.

Tasks: [tasks.md](tasks.md).

**Protocol reconciliation required:** Endpoint and implementation descriptions
below document existing behavior where stated. They predate the revised command
reference and must not be treated as proof of compatibility. In particular,
replace board-facing plant/device/zone numbers with database sensor, actuator,
and zone IDs, preserve historical associations, and convert clock and schedule
handling to UTC before deployment (CT-054, PT-034, PT-055).

## Responsibilities and trust boundaries

The Controller/API is the internal application boundary for greenhouse data
and actions. It runs as a single process on the greenhouse server and binds
only to loopback.

```text
Browser / Android app
        |
        v  local network
Website server (client-facing routes)
        |
        v  localhost
Controller/API -----------------> PostgreSQL
        ^  localhost
        |
      Parser
        |
        v  USB serial
Arduino boards
```

- Browsers and the Android app use the website server's client-facing routes.
- The website server forwards authenticated identity and requests to the
  Controller/API; clients cannot choose their own trusted user identity or
  roles. The website server does not connect directly to PostgreSQL or the
  parser.
-   The Controller/API is the sole runtime service that connects to PostgreSQL.
  It validates and authorizes requests, maps business actions to board-specific
  operations, and invokes the parser. The parser requests registry and
  configuration snapshots and submits readings and diagnostics through
  authenticated internal endpoints; neither the parser nor client-facing
  services open PostgreSQL connections.
- The parser owns serial links and writes parsed data as specified by PAR.
- Neither clients nor the Controller/API access parser serial ports directly.

The Controller/API must not bind to a LAN interface. The website server is the
only client-facing service in the initial deployment.

The service uses Fastify with WebSocket support and listens only on
`127.0.0.1` (default port 8781). `GET /health` is an unauthenticated liveness
check, not a readiness check. Database configuration permits only local loopback or Unix
socket connections. `PARSER_API_URL` is restricted to HTTP loopback and
defaults provisionally to `http://127.0.0.1:8782`; the parser command API is
not implemented yet. Startup requires a random website shared secret of
32–256 printable ASCII characters without spaces.

The website server sends that secret in `x-ezgreen-secret` and the signed-in
user's positive PostgreSQL ID in `x-ezgreen-user-id`. It must discard any
client-supplied versions of these headers and set them from its own session.
The planned Better Auth Google sign-in must map an approved Google identity to
that internal ID through the Controller/API, not by connecting to PostgreSQL.
This identity-mapping operation and initial ADMIN bootstrap are not yet
implemented.
The user also requires at least one separate, username/password recovery
account restricted to the trusted LAN. Its only mutations are adding users and
setting other users' roles; it is not a general ADMIN or USER and cannot
disable or remove users. Provisioning, authentication, and trustworthy LAN
enforcement require website integration and are not implemented. A request
arriving from the loopback website server does not prove its client is local.
ADMIN can list existing non-deleted accounts using `GET /internal/admin/users`,
change a role with `PUT /internal/admin/users/{id}/role` and
`{"role":"ADMIN"}` or `{"role":"USER"}`, enable or disable using the
corresponding POST action, and soft-delete with DELETE. User and role changes
take effect on subsequent authorization checks. Mutations serialize and
recheck the acting ADMIN inside the transaction. Until recovery sign-in is
implemented, changes that would leave no enabled ADMIN are rejected. These
operations do not create or approve Google identities, and do not provide
recovery-account access.
The controller rejects missing, duplicate, or invalid headers and ignores
user IDs and roles supplied in query parameters or request bodies.
`GET /internal/me` returns the trusted ID only when the enabled, non-deleted
user currently has an active ADMIN or USER role. The shared check can require
ADMIN for restricted operations. A database migration renames active legacy
`developer` and `regular` roles without changing their IDs or assignments;
it stops if a corresponding ADMIN or USER role already exists.
Permission lookup failures deny access.
Error responses use `{ "error": { "code": "...", "message": "..." } }`
without internal database details.

## Request path

1. The website server authenticates the client and supplies the internal user
   identity to the Controller/API through a trusted server-to-server request.
2. The Controller/API reloads current permissions from PostgreSQL for each
   protected request and subscription.
3. It validates resource ownership, board identity, values, and operation
   support before side effects.
4. Reads return persisted values, timestamps, current connection status, and
   explicit unavailable/stale states.
5. Mutations persist configuration and invoke the parser as appropriate.
   Results distinguish rejected, accepted, written, confirmed, board error,
   timeout, and database/board partial failure. A successful serial write
   alone is not confirmation.

The Controller/API never silently retries non-idempotent board commands.
Same-board commands are sequenced; independent boards can proceed in parallel.

## Data ownership and consistency

PostgreSQL is the persisted source for application-visible configuration,
history, users, permissions, alerts, and notification preferences. The parser
owns serial collection and board I/O; it submits typed readings, diagnostics,
connection events, and command outcomes to the Controller/API. The Controller
validates and persists those events, and publishes client refreshes only after
commit. Configuration-changing requests report the database result and board
synchronization result separately.

The Controller/API keeps an in-memory cache of the last committed active
configuration for each board. It warms the cache from PostgreSQL during
startup. The cache is a fast serving copy, not a second source of truth.

For a user configuration change, the Controller/API commits the requested
mutation first, then reloads the complete configuration snapshot for the
affected board from PostgreSQL and replaces that board's cache entry. Only
after the reload succeeds does it ask the parser to apply the snapshot. Parser
initialization and reconnect requests may use the cached last-committed
snapshot. The parser serializes board commands and reports the result; it does
not read PostgreSQL or decide that a database mutation succeeded.

The current plant configuration includes soil-moisture sensing but excludes
watering enablement, pumps, valves, and tank-level sensors. The target planner
must include their documented settings and commands when explicitly configured
and enabled in committed database records; no settings or hardware are
invented or enabled when absent. Website and mobile controls for populating them remain out of scope.
This planner change has not yet been implemented or verified on hardware.
The target associates readings with plants in the Controller using the
assignment captured for the reading, not the assignment current at delayed
replay. A board sees the moisture sensor ID, not a plant ID. Removing or
reassigning a sensor must not make delayed or historical readings belong to
a different plant.

`plant_moisture.plant` remains the historical board-local plant number;
migration 038 adds nullable `sensor_id` for the database moisture-sensor ID.
New readings store the captured plant association in `plant_id` and sensor ID
in `sensor_id`. If the parser has no captured association, both `plant` and
`plant_id` remain null rather than inferring a plant from current assignments.
Existing rows are not backfilled or reinterpreted. The same migration adds
`device_errors.plant_sensor_id`; new plant-board errors store their wire sensor
ID there and leave the legacy `plant` field null. It also permits null
`window_automatic_readings.device_time` because `sa` has no board timestamp;
`received_at` remains the Controller-side observation time.
Environmental and window command IDs are database zone/device IDs; local zone
numbers remain separate for history and display. PostgreSQL `BIGINT` IDs are
converted only after checking that they fit the serial protocol's safe integer
range. New environment error targets are marked as database IDs, while the
migration defaults historical errors to unmarked so a legacy local number is
never treated as a current database identity.

The target stores and sends UTC timestamps and schedule times. The parser sends
UTC `ts` on connection and at 06:00 UTC; automatic temperature schedules use
`Tt` to send sunrise and sunset to each environmental zone. Website and
mobile clients convert displayed and entered times. Server-side dates and
schedule selection use UTC.

The environmental configuration planner combines hardware, zone settings,
and schedules from one repeatable-read database snapshot. It rejects missing
set points, flags, schedules, or usable automatic sun times rather than
sending a partial plan. Hardware omissions and prior-day sun-time fallback
are returned as notices. Automatic controls are ordered after settings and
schedules. At startup the Controller warms active board plans independently;
one invalid board does not stop the others. Authenticated
`GET /internal/parser/boards/{id}/configuration` serves a copied cached plan
with board ID/type, commands, notices, moisture identities, planned UTC day,
and `staleSchedule`. On a new day, or while using prior-day sun times, the
Controller reloads environmental plans so newly fetched times take effect.
If a database connection failure prevents that reload, the previous plan is
returned with `staleSchedule: true`; other reload errors are reported as
unavailable instead of masked. Committed maintenance changes invalidate the
affected entry and prevent an in-flight load from restoring it. Per-change
mutations send their own board command after the snapshot reload. For changes
with no single board command, ADMIN `POST /internal/admin/boards/{id}/resync`
reloads the snapshot under the board lock and then asks the parser to
reinitialize the board by reopening its port (`POST /internal/resync`), so the
board re-fetches the committed snapshot; `accepted` means the reconnect was
initiated and the initialization outcome follows through status events.
Window-mode changes, maintenance, removal, and resync are
serialized per board in the Controller process, and configuration reads wait
for an active mutation. This coordination and the cache are process-local:
run only one Controller instance and do not edit active board configuration
outside it. Multiple Controller instances and external configuration writers
are not supported.

Authenticated `GET /internal/parser/boards/{id}/daily-schedules` returns the
board ID, planned UTC day, automatic schedule commands using today's sun times,
captured zone identities, and notices identifying any unavailable sun times.
The parser rejects the entire plan before sending if any command's zone
identity differs from the initialized board snapshot. Manual schedules and prior-day fallback
are excluded. The plan is read from a consistent database snapshot; an
unavailable database or board returns an error. Normal sun records may cross
UTC midnight; initialization may fall back to the most recent earlier usable day.
Daily updates never send a fallback. The parser requests and sends the plan
daily, then reports its result. The Controller records outcomes,
maintains one open alert per board for failures or missing-sun notices, and
signals alert topics after commit. Configured recovery journals retain outcomes
during outages; refresh delivery remains best-effort. Future schedule mutations need coordination with daily delivery
to prevent a stale automatic plan from overwriting a newly selected manual
schedule.
Deploy the updated Controller before the parser: the parser requires zone
identities in daily plans and rejects older responses without them.

The parser consumes these plans at initialization and sends status outcomes
and notices to the Controller. The Controller records the latest status,
deduplicates event IDs, and opens an initialization alert on failure or warning;
clean success closes it. Configured recovery journals retain statuses across
outages, but the recorded status is not a live guarantee.

When PostgreSQL is unavailable, the Controller sends one database-outage
notice to already-authorized website and mobile clients. This emergency notice
is an exception to store-before-signal: it cannot depend on a working database
and is not a claim that data was committed. Do not repeatedly signal the same
outage for each failed write.

For a non-connection parser-event persistence failure, notify clients as an
error or alert rather than a successful data refresh. A persistence-failure
alert closes automatically only after the same event is successfully
committed. The current implementation creates an alert for event or status
storage failures other than recognized connection failures, rejected events,
missing boards, or conflicting notification IDs. The alert says the event
could not be confirmed as saved; it does not assert that a write was attempted
or that a transaction definitely rolled back. Alerts are deduplicated by event
ID and payload fingerprint.
After a matching commit, it closes the alert and signals the alert topic. If
the alert cannot be stored, it logs the failure and sends an ephemeral
`parser_persistence_failed` message to currently authorized alert subscribers.
Errors during subsequent alert resolution or refresh publication are not
classified as persistence failures.
Alert and fallback message delivery are best-effort.

Parser events that cannot be committed are durably staged in Controller-owned
recovery files and are acknowledged to the parser only after durable staging.
On recovery, replay uses their stable event IDs and sends client refreshes only
after commit. Eligible user configuration changes are also durably staged with a pending
result. Reject manual physical actions during the outage; do not stage or
execute them later. Allow staging only for a valid session whose relevant permission was
verified before the outage; re-check the account, permissions, and current
constraints after recovery before applying a change. No queued user-initiated
board command is sent during the outage. Replayed configuration is committed
and its full snapshot reloaded before the parser is asked to apply it; board
write and confirmation remain distinct. Reconcile current alert state after
the pending work is processed, and synchronize affected board, sensor, and
environment configurations. Rejected or conflicting entries must have a visible
failure outcome.

Recovery files contain only required structured operation data rather than
executable SQL, and must be protected from unauthorized local access.
Durable identifiers and transactional deduplication are required for uncertain
commits or a crash during replay. Preserve retained work and report storage,
capacity, and replay errors explicitly. Delete a recovery file only after all
entries have been durably processed, including recording failures. The parser
does not create or manage database-outage recovery files.

Soft delete is the only application delete operation. Deleted resources leave
active configuration and views but retain rows and history. Restore is
rejected if required hardware conflicts with an active resource; otherwise its
configuration is sent to the board and any synchronization failure remains
visible.

The required ordering is fixed: commit the configuration mutation, reload the
complete board snapshot, update the cache, then ask the parser to apply it.
The exact transaction/outbox implementation for coordinating that sequence
and notifications remains open; the design must not present a partial
operation as entirely successful.

## Live refresh

The parser submits typed records and status notifications to the Controller/API;
separate change and alert notifications remain for older Controller versions.
The Controller/API validates and persists records; after
a successful database commit it maps the changed resource to relevant topics
and relays refresh-only signals through the website server to authorized
subscribers. Client payloads do not carry authoritative readings; clients
re-fetch via normal routes.

The internal endpoint is `POST /internal/parser/events`, on the loopback
Controller/API listener (default parser URL `http://127.0.0.1:8781/internal/parser/events`).
Record submissions use `{ eventId, type, record }` for `reading`, `unparsed`,
or `connection`. The Controller commits the record and handles its mapped
notifications, then responds with `{ accepted: true, changed,
notificationsHandled: true, persistence: "committed" }`. With a Controller
recovery directory configured, a recognized database connection failure
instead returns `persistence: "staged"` only after the journal is flushed; no
change is claimed until replay. An updated parser sends a separate notification
only when an older Controller omits `notificationsHandled`. `change` carries `board`,
`kind`, `key`, `item`, and `at`; `alert` carries
`source`, `board`, `kind`, `key`, `message`, `at`, and optional board-error
`detail`; `status` carries a board or Controller/API link state or an
initialization or daily-schedule outcome. Those outcomes use the same
Controller recovery queue and stable-ID receipt handling as other parser
events, with a staged response after durable acceptance. The endpoint must
validate these payloads, handle duplicate or missed notifications safely,
and return a successful HTTP status after accepting an event. The current
record route decodes events with the shared parser protocol and persists them
through `src/parser/eventStore.ts`. If Controller recovery storage is not
configured or staging fails, the failure is returned to the parser. Its local
retry journal retains unaccepted events during Controller outages. Controller
recovery currently covers parser records and these outcome statuses; user changes and subsequent
configuration reconciliation remain CT-025.
The parser sends a separate `PARSER_NOTIFICATION_SECRET` in
`x-ezgreen-parser-secret` and refuses redirects. The controller endpoint and
verification of this secret now reject invalid identities and malformed event
envelopes. Committed board, serial, and database alerts are persisted with
their notification receipt in one transaction; the alert refresh is published
only after commit. Exact retries are no-ops, and reuse of an ID with different
content is rejected. Serial alerts use the `reading_errors` category; database
alerts remain uncategorized. Committed board errors can create grouped alerts.
Plant-moisture, water-level, and environmental sensor/zone measurements,
equipment states, and window states signal their broad page topics after the
record is stored;
zone temperature and humidity also signal the dashboard. Board and Controller
status notifications are accepted without persistence and signal the ADMIN-only
`diagnostics` topic. Committed readings, connection and unparsed records, and
initialization and daily-schedule statuses also signal that topic; unchanged
readings still refresh the latest-message view. Other diagnostic changes lack
a client topic refresh mapping.
Parser, parser API, and website secrets must be independently generated.
Each parser event carries a stable ID reused when the parser retries an
uncertain submission. Controller-owned recovery files preserve that ID during
database replay; transactional receipts deduplicate it and reject reuse with
different content. The parser may own a recovery journal for unaccepted events,
but does not own database receipts.
The board-error database monitor reconciles eligible stored reports
independently.

The core topic names are `dashboard`, `plant`, `environment`, and `alert`,
with resource-specific topics such as `plant/{id}`. Plant changes signal
both `plant` and the matching `plant/{id}`; the broad invalidation carries the
affected plant ID when known. Clients fetch the changed item through normal
routes and retain other list data and page state. History and ADMIN-view
mapping remains to be finalized.

Subscriptions are authorized when created and must be ended or re-evaluated
when permissions change. On reconnect, clients re-fetch current state rather
than depending on replay of missed signals.

The trusted website server can open a loopback WebSocket at
`/internal/subscriptions` using the same secret and internal user ID headers as
protected HTTP requests. It must not expose those headers to clients. Send
`{"type":"subscribe","topics":["plant","plant/123"]}` or `unsubscribe`;
acknowledgements are `subscribed` or `unsubscribed` with the affected topics.
The implemented topics are `dashboard`, `plant`, `environment`, `alert`,
`plant/{id}`, and ADMIN-only `diagnostics`. Invalid requests receive an `error`
with code `validation`; a denied diagnostics subscription receives `forbidden`
and does not subscribe any topic in that request.
There are at most 64 topics per connection and 8 KiB per message.

The controller checks the current USER or ADMIN role at connection,
subscription, before each refresh, and normally approximately every five
seconds; revocation of USER access closes the connection. ADMIN is checked
separately before subscribing to or delivering `diagnostics` and on periodic
revalidation. Losing ADMIN removes that topic and reports `forbidden` without
removing other USER topics. Subscription checks use a
separate pool with a two-second PostgreSQL `statement_timeout`, and periodic
checks run concurrently so one stalled check does not serialize all others.
The pool's two-second acquisition timeout is separate; server-side statement
timeout does not guarantee a deadline for every network failure. Refreshes have
`{"type":"refresh","topic":"plant","resourceId":"123"}` when an affected
resource is known. A detected database connection outage sends
`{"type":"database_unavailable"}` once to each existing connection until
authorization succeeds again. Parser-event writes also trigger this notice
immediately on a recognized database connection failure; a constraint or other
non-connection error is not classified as an outage. If the persistence
alert cannot be stored, authorized alert subscribers can instead receive
`{"type":"parser_persistence_failed","board":"board-name","eventId":"uuid"}`;
it does not assert that an alert was persisted. Authorization failures prevent new
subscriptions and refresh delivery. Reconnecting clients must re-fetch; no
missed refresh replay is provided.

This WebSocket is only an internal server-to-server channel. The Controller's
authorization, revalidation, and refresh delivery contract to the trusted
website server is implemented; the website-to-browser relay and mobile
forwarding remain website/mobile work. Successful plant renames signal
`plant` and `plant/{id}`; alert acknowledgements and newly opened board alerts
signal `alert`. Refresh delivery is best-effort and does not change the result
of a committed database operation. Remaining parser-event topic mappings and
other mutation producers are not yet wired. A moisture refresh names a plant
only when all matching committed rows contain the same captured plant ID.
Otherwise it signals the broad `plant` topic only; detail subscribers must
also subscribe to that topic. The live parser does not yet capture plant IDs.
Refresh-only notifications can repeat.

Stored `dfcfg` and `cfgok` transitions open and close a default-configuration
alert. The notification handler verifies the committed event, while a
serialized database monitor reconciles missed notifications and retains each
transition's processing receipt. Refreshes are best-effort.

The remaining event-to-topic mapping, WebSocket ownership details, and
coalescing are still open.

## Plant history list

`GET /internal/plants/config` allows ADMIN and USER to read stored active
plant settings and registry sensor, valve, and pump assignments in one
snapshot. A legacy sensor ID is reported separately from the registry sensor.
Device enabled flags are configured values, not confirmation of effective
operation. `lastStoredMoisture` is the latest nonfuture reading with a captured
plant ID, including its original board and plant number, raw voltage, nullable
captured percentage, and timestamps. It may be from an earlier assignment and
does not by itself establish that the sensor is live or recently sampled.
When a stored reading exists, `live` is true only if matching parser diagnostics
show the same plant, board, voltage, and captured calibration during the
current initialized connection; false indicates a known unavailable source and
null means unknown. `lastObservedAt` and the over-one-day `stale` flag are set
only for matching live observations. Unchanged readings may update observation
time without a new database row or a refresh; output watchdog changes also may
not trigger a plant refresh. Clients displaying this status should refetch on
plant refresh and reconnection, and every 30 seconds while visible.
`diagnosticsState` distinguishes unavailable and unconfigured parser
diagnostics. Each plant includes flags for an open board error, missing sensor,
disabled assigned sensor, missing stored reading, and a reading older than one
day. Staleness uses the live observation time when available, otherwise the
stored reading time. The matching open plant error is included when present;
direct board connection state remains unknown. A stored image URL is a
reference only and does not implement image upload or serving.

`GET /internal/plants/history` allows ADMIN and USER to list current and
soft-deleted plants. It accepts `status=all|active|deleted` (default `all`)
and `before` for ID-descending pages of at most 50, returning `items` and
`nextBefore`. Items include name, current board ID and name if assigned,
recorded board name, plant number, creation time, and deletion time. This
list reflects current database state rather than a fixed browsing snapshot.
`GET /internal/plants/{id}` returns the same current configuration and
diagnostic view for either an active or deleted plant, including its image,
desired moisture range, watering settings, assignments, last stored reading,
error details, and plant flags.
`PUT /internal/plants/{id}/name` allows either role to rename an active
plant, trims its nonempty name, and saves it without a board command.
Deleted and missing plants return 404. A successful rename produces internal
plant-list and plant-detail refresh signals.

`DELETE /internal/plants/{id}` soft-deletes an active plant, releases its
moisture-sensor assignment, and closes its open plant alerts in one transaction.
For a configured board, the Controller then asks the parser to send `rd;p;#`
and waits for acknowledgement under the board's configuration lock. The parser
checks the initialized plant identity and removes its diagnostic errors after
confirmation. If the board cannot confirm, the plant remains deleted and the
response reports a persisted partial failure; the next initialization omits the
deleted plant. Plant-list, plant-detail, dashboard, and changed-alert topics
refresh after commit.

`POST /internal/plants` creates a plant with a free calibrated sensor, desired
moisture range, and optional pump and valve setup. Watering starts disabled.
`PUT /internal/plants/{id}/sensor` assigns or replaces the sensor, including
across boards, without changing historical reading associations. Board locks
are acquired in stable order, database changes commit before board commands,
and failures are reported as persisted partial failures.

`DELETE /internal/plants/{id}/sensor` releases the moisture sensor without
deleting the plant or its history. It reports an unconfirmed board removal as
a persisted partial failure. If watering was enabled, synchronization remains
pending until explicitly reapplied.

`POST /internal/plants/{id}/restore` accepts a free calibrated sensor ID or
`{"sensorId":null}`, retaining settings and history. A selected sensor can
belong to another board; it is assigned transactionally and configured after
commit. Board failures are reported as partial failures. The sensor is
initialized with watering disabled. Available saved pump and valve assignments
are applied; unavailable equipment and a previously enabled watering setting
are reported as needing further synchronization.
Restoration without a sensor sends no board command.
Reinitialize the board before explicitly reapplying a previously enabled
watering setting.

`PUT /internal/plants/{id}/moisture-range` accepts finite `low` and `high`
percentages from either role, ordered after PostgreSQL REAL rounding and within
0–100. It saves the range and reconciles the latest calibrated reading's plant
alert in one transaction. An unassigned plant returns `unconfigured`; an
assigned plant reloads its board snapshot and requests a guarded `up` command.
`written` means only that the serial write drained, not board confirmation.
If snapshot refresh or board application fails, the response reports the saved
range as a partial failure; uncertain writes are not automatically repeated.
The mutation signals plant, plant-detail, dashboard, and changed-alert topics.

`PUT /internal/plants/{id}/watering` saves an explicit enable or disable under
the board configuration lock. Enabling requires deployment opt-in, complete
sensor, pump and valve configuration, and a parser-side match with the
initialized plant and configuration. A pending synchronization flag is saved
before the write and cleared only after the parser reports the serial write
drained. Pending enabled settings are not applied on reconnect; the client
must explicitly request the change again. A failed or uncertain write reports
a persisted partial failure and does not claim physical confirmation.

## ADMIN diagnostics

`GET /internal/admin/diagnostics/connections`, `/unparsed`, and `/errors` require ADMIN
and return pages of up to 50 records ordered by event time descending, then ID
descending. An optional exact `board` filter matches the recorded board name,
not a historical board ID. Connection events include serial paths; unparsed
lines include display text and stored line bytes as base64 alongside their
reason, gap, chunk size, and receipt time. A `nextBefore` ID locates the next
page using the cursor record's full database timestamp; it must exist and
match the optional board filter. Stored bytes are UTF-8 of the
parser's decoded line, not necessarily original serial bytes.
Error records contain stored clear timestamps; null does not confirm an error
is still active. A clear timestamp is written only after the parser confirms
the board command. This recent view does not provide complete error-history
pagination.

`GET /internal/admin/diagnostics/live` checks ADMIN on each request and
retrieves the parser's opt-in read-only snapshot with a separate
`PARSER_API_SECRET`. It rejects invalid, unavailable, redirected, oversized
(over 1 MiB), or slow (over two seconds) responses rather than returning stale
or success-shaped data. Board connection does not imply initialization;
retained errors can be stale. `controllerState` is the parser-to-Controller
link, and `databaseState` is a fresh Controller-to-PostgreSQL probe, reported
as `connected` or `unavailable`. If the database cannot authorize the request,
the route returns the explicit authorization/database failure instead of
bypassing role checks. This route is a snapshot, not a subscription.

`POST /internal/admin/parser/test` checks ADMIN on every request and forwards
an exact `{ board, command }` sensor-test request to the authenticated parser
loopback API. `POST /internal/admin/parser/command` forwards a canonical board
command and returns `written` only after serial write/drain.
`POST /internal/zones/{id}/control` accepts `{target: "cooling" | "humidity",
enabled: boolean}` or `{target: "heating", stage: 0 | 1 | 2}` for ADMIN and
USER. It checks the active zone and environmental board in PostgreSQL and
sends the corresponding manual command with the expected board and zone IDs.
The parser checks them against the initialized snapshot before accepting and
again before writing the queued command. Zone add/remove commands and
default-configuration reports invalidate affected captured identities.
These transient physical actions are not staged during an outage and return
`written`, not confirmation. Board reports provide subsequent state.
The updated Controller and parser must be deployed together for this operation.
`POST /internal/zones/{id}/automatic` accepts `target` (`cooling`, `heating`,
`humidity`, or `lighting`) and a boolean `enabled`. It saves the selected flag,
refreshes the full board snapshot under the board lock, and sends the matching
command guarded by board and initialized zone IDs. An unassigned zone returns
`unconfigured`; a failed snapshot refresh or board write reports persisted
partial failure. A drained write is not board confirmation and an uncertain
write is not automatically repeated. Environment and dashboard topics refresh.
`PUT /internal/zones/{id}/settings` uses the same commit, snapshot, identity
guard, and partial-failure rules. It accepts one setting per request:

- `target: cooling` with `dayOn`, `dayOff`, `nightOn`, and `nightOff`.
- `target: heating` with the same four temperatures plus
  `stage2Differential` and integer `stage2DelaySeconds`.
- `target: humidity` with `day` and `night` percentages.
- `target: lightThreshold` with `value`.
- `target: lightInterval` or `climateInterval` with integer `milliseconds`.

Cooling on must exceed off; heating on must be below off, after REAL rounding.
Humidity is 0–100; the differential and light threshold are nonnegative.
The updated protocol permits intervals of 0–4294967295 ms; the current
implementation must be checked against this bound. The command uses values reloaded from the
committed snapshot and returns `written` only after serial drain.
`PUT /internal/zones/{id}/schedule` accepts a `type` of `temperature`,
`humidity`, or `light`, a `mode` of `manual` or `automatic`, and optional
paired `dayStart` and `nightStart` values in 24-hour `HH:mm` format. Manual
times are retained across mode changes and required when no previous manual
times exist. The saved schedule is applied using the refreshed configuration;
automatic mode requires today's sun times, not an earlier fallback. The parser
checks the board, zone, and UTC day before writing, waits for acknowledgement,
and reports uncertain outcomes as persisted partial failures without retrying.
Temperature updates publish a new schedule generation; window automation
defers until the matching observation has been persisted. `confirmed` denotes
board acknowledgement, not independent verification of the resulting state.
`POST /internal/admin/parser/maintenance` accepts `{ board, disabled }` and
updates `boards.maintenance_disabled` before forwarding. It reports success
only after the parser confirms disable/resume; if that confirmation fails, it
returns `partial_failure` with `persisted: true`, and the parser will reconcile
the database state on its next registry refresh. The saved maintenance change
refreshes the plant and dashboard topics for plant boards, or the environment
and dashboard topics for environmental/window boards. These routes never
accept a caller-supplied role or parser credential. Test reply, board-error,
timeout, and disconnect outcomes are forwarded with their corresponding HTTP
status; unavailable parser calls return sanitized errors. The parser validates
commands by board type and allows only its supported test-request commands on
the test route.
The current `POST /internal/admin/devices/{id}/test` supports moisture,
water-level, humidity/temperature, and luminosity sensors. For moisture, it checks the
stored device, board, and active plant assignment, derives `sp;sensorId` without
accepting a caller-supplied command, and forwards the parser's reply, board
error, timeout, or disconnect. For water-level sensors, it sends `cs;w` with
the stored hardware location and sensor ID. For environmental sensors, the request selects
`temperature`, `humidity`, or `luminosity` in a `measurement` field; the
Controller checks the active zone and board and sends `st`, `sh`, or `sl` with
the configured sensor number and database row ID. IDs that cannot be
represented as safe command integers are rejected rather than rounded. A disabled device or
board, missing board or hardware location, unassigned sensor, or mismatched assignment is rejected
before sending. The Controller includes the saved board ID and, for moisture
tests, plant ID; the parser independently rejects an identity mismatch,
disconnected, or uninitialized board. These guards do not identify a reassigned
sensor on the same board and plant. This read-only test
does not stage commands during an outage. Other
device test actions, other action-to-command mapping, and the developer UI remain
unimplemented.

`POST /internal/windows/{boardId}/read-automatic` allows ADMIN and USER to
request `sa` from an active configured window board. It returns the board's
six reported automatic flags and Controller receive time (the `sa` reply has
no board timestamp), or the parser's board-error,
timeout, or disconnect outcome. The expected board ID is checked by the parser.
The response describes the board's reply at that moment, not a persisted
setting or a guarantee of later state. This read does not change window mode.

`POST /internal/windows/{boardId}/mode` accepts `position` (`front`, `side`,
or `top`) and a boolean `automatic` from either role. It saves both automatic
flags, invalidates and reloads the full committed board plan, then asks the
parser to write both flags and confirm them with `sa`. A successful response
includes the board's confirmed flags. If reloading or confirmation fails, the
response reports a persisted partial failure; uncertain serial writes are not
retried. A database write with an unknown outcome invalidates the cache and
reports `persisted: null` without sending a command. Maintenance-disabled
boards reject mode changes. `POST /internal/windows/{boardId}/move` accepts a
position and `action` (`open`, `close`, or `stop`). It saves manual mode and
refreshes the plan, then asks the parser to confirm manual mode and send the
movement under one board reservation. `accepted` means the board acknowledged
the command, not that physical movement completed. If the movement outcome is
unknown, callers must not automatically retry it.
`POST /internal/windows/{boardId}/temperatures` accepts a position and
`openTemperature` and `closeTemperature` in Fahrenheit. The values must
remain finite and ordered after conversion to the database's single-precision
format. It saves the settings, refreshes the full plan, and sends the stored
values to the parser. `written` means the serial write drained; it does not
confirm board acceptance. Failed or uncertain sends report a persisted partial
failure and are not retried automatically. `POST /internal/windows/mode-all`
accepts `automatic` and processes every configured window on active board
records, returning each board ID, position, HTTP status, and result. It returns
207 if any result fails and `no_windows` if there are none. Each window is
committed and confirmed separately; this is not an atomic global change.

Zone creation requires complete settings and schedules and can assign free
registered equipment transactionally. Automatic controls initially remain
disabled. Zone equipment assignment, release, and deletion use the board
configuration lock; deletion retains history, disables alarms, closes open
zone alerts, and releases equipment. A window board must be reassigned to
another active zone before its previous zone can be deleted. Window-zone
reassignment commits and refreshes the window board before writing `sz`.
Zone hardware changes reinitialize the entire environmental board from its
committed snapshot. The response reports acceptance rather than confirmed
initialization, and unavailable boards produce persisted partial failures.

`GET /internal/admin/inventory` returns active boards and devices from one
database read, with hardware details, direct plant or zone assignments, and
all active shared-pump assignments. A deleted or missing board sets `noBoard`
and `disabled`; device, board, and maintenance disablement also set
`disabled`. Sensors expose `hardwareUnassigned` when the board or sensor
location is missing, the board was deleted, or it disagrees with the assigned
plant or zone. Other devices return null for this flag. At request time, the
Controller also fetches parser diagnostics;
`parserDiagnosticsState` is `available`, `unavailable`, or `not_configured`.
Live board connection, initialization, output, previous-connection, and
parser-maintenance fields are populated only when the parser's stable board
ID and name both match the stored board. Otherwise these fields are null
(unknown), including with older parser snapshots lacking IDs. Failure to fetch
diagnostics is logged and leaves the database inventory available without
claiming boards are disconnected. The database and parser snapshots are
separate and can reflect different instants.
Each board has `lastConfigurationState` (`default`, `configured`, or null)
and `lastConfigurationAt`; this is the last stored report, not a live
connection or initialization guarantee. `lastInitializationState` and
`lastInitializationAt` expose the last stored parser outcome, which may be
stale or null when no outcome has been received. ADMIN diagnostics
invalidations prompt clients to fetch another snapshot; delivery is
best-effort. Each readable sensor device includes its latest nonfuture stored
reading when the reading has an explicit sensor identity: captured database
sensor ID for moisture, or board ID/name plus configured device number for
water-level, temperature, humidity, and luminosity. Zone averages are not
attributed to individual sensors; devices without a protocol-reported
individual reading return null. `GET /internal/admin/devices/{id}/errors`
returns paginated errors matched to that device's captured database identity.
Legacy errors without such an identity remain available through the
board-filtered diagnostics history rather than being guessed onto a device.

`PUT /internal/admin/boards/{id}/settings` saves a plant reading interval or
a plant/environment relay-expander count. It commits under the board lock,
reloads the snapshot, and sends the matching command. A serial write is
reported as `written`, not confirmed; a failed write is a persisted partial
failure. Inventory includes these stored settings. Plant board setting changes
invalidate the watering-enable fingerprint until reinitialization.

## Dashboard zones

The dashboard read must provide each zone's current measurements and history
separately, with its identity and name; it must not combine them into a
greenhouse-wide average. Clients label each zone's line and can expand or
collapse history. The combined dashboard read and client presentation remain.

`GET /internal/dashboard/zones` returns each active zone's latest stored
temperature, humidity, and luminosity with separate climate- and luminosity-
sensor disabled flags. `live` is
true only when parser diagnostics confirm an initialized active connection,
the stored value arrived after that connection began, and the parser's latest
observed value matches. It is false for unavailable sources and null when
diagnostics or the value cannot establish live status. It exposes neither the
parser cache nor uncommitted values.

`GET /internal/zones/{id}/climate-history` provides one zone's 30 UTC
calendar days of temperature and humidity stored-reading sample averages.
Each day's split uses that date's sunrise and sunset for the configured
location, or 06:00–18:00 UTC with `fallback: true` when unavailable.
It excludes readings without a captured zone ID and reports null for periods
without readings. These are sample averages, not time-weighted values or live
status. Current readings, the combined dashboard response, and clients remain.

`GET /internal/dashboard/sun` returns the server timestamp, UTC date, time
zone, and the configured location's stored sunrise and sunset for that date.
Status distinguishes normal, midnight sun, polar night, missing, invalid, and
unconfigured data. Invalid normal times are not returned as actual sun times;
the climate-history fallback is not presented as sunrise or sunset. Clients
refetch when the UTC date changes.

`GET /internal/dashboard/attention` returns counts of open alerts, their
board-error subset, and active plants whose last stored calibrated reading is
out of range or whose range/reading is unknown. Plant counts do not imply
liveness. Enabled non-maintenance boards are counted as connected, disconnected,
or unknown from parser diagnostics. Missing or mismatched board identities,
transitional states, and unavailable diagnostics are unknown. Database counts
and parser diagnostics are sampled separately. Alert details use the existing
paginated alert routes; clients refetch attention on both alert and dashboard
refreshes.

## Environment configuration

`GET /internal/environment/config` returns stored active zone settings and
schedules, window-board settings, and alarms in one database read to ADMIN
and USER. Zones include active assigned sensors and their `hardwareUnassigned`
flags; plant configuration exposes the same flag for its registry moisture
sensor. This flag concerns assignment, not enabled state or live operation;
maintenance alone does not clear an assignment. Board connection,
initialization, and maintenance states come from request-time parser
diagnostics only when board ID and name both match; they are null when
diagnostics are unavailable or the identity cannot be verified. The response
includes `diagnosticsState` to distinguish unavailable and unconfigured
diagnostics. These states do not establish that a stored reading is live. Schedule
mode and retained manual times describe configuration, not the times confirmed
in effect. `effectiveSchedules` resolves each schedule for the current UTC
date: manual schedules use their retained times, while automatic schedules use
that date's usable sunrise and sunset. It includes the source and a resolved or
unavailable status; it does not claim that the board confirmed those times.
Window settings describe desired configuration. `lastReported`
separately contains the latest stored automatic flags and position per window,
with board and receive timestamps; it excludes reports predating board creation.
Its `live` value is null because connectivity and current attribution are not
verified. An unchanged value's timestamp need not be its latest observation.
Each zone's `lastReportedEquipment` lists the latest stored state per equipment
type with captured zone identity, source board, receive and device timestamps,
and heater stage. Future-dated and unassigned historical records are excluded;
`live` remains null and a previous board may be the source.
The documented protocol has no zone-light on/off report; a light's mode or
schedule is not evidence that it is currently on.
`lastReportedMeasurements` similarly provides the latest stored temperature,
humidity, and luminosity for each captured zone, or null when unavailable.
The separate `/internal/dashboard/zones` response provides current zone
measurements with live status when parser diagnostics can verify them.
`hasOpenAlert` reports stored open alerts rather than an evaluated current
reading. Window position and equipment state remain last-reported database
values; a window movement report does not confirm physical completion.

## Alerts and mobile notifications

`GET` and `PUT /internal/me/notifications-enabled` read and change the
authenticated user's master notification switch as `{ "enabled": boolean }`.
Category-specific preferences and notification delivery are not implemented.

`GET /internal/alerts/open` returns open alerts to ADMIN and USER through the
trusted website server. It returns up to 50 per page ordered by descending
alert ID, with `nextBefore` as the cursor for the next request or `null` at
the end. Fields include the affected resources, alarm measurement and range,
opening time, acknowledgement time, and `boardError` identifying a reported
board-error source when present. `GET /internal/alerts/history` uses
the same authorization and pagination and includes open and closed alerts,
with closing time, closing reason, and acknowledging user ID. Optional `from`
and `to` UTC timestamps select alerts overlapping the half-open interval
`[from, to)`; optional `plantId`, `zoneId`, and `deviceId` filters match the
alert's recorded resources. Timestamps use ISO 8601 UTC with seconds and
optional milliseconds. Alternatively, `recent=true` selects the rolling last
seven days and returns the interval as `range`; it cannot be combined with
`from` or `to`. All supplied filters are combined, and clients retain them
when requesting a subsequent page. A new recent request computes a new rolling
interval. No maximum history range is required.
This current endpoint does not provide the consistent opening snapshot needed
by Full History. These PostgreSQL-backed reads do not implement the database-outage
emergency notice; live relay remains to be implemented.

History reads must support a live rolling seven-day view and a separate,
consistent Full History download at page or screen opening. Stream the
download in bounded chunks from one PostgreSQL repeatable-read transaction,
then release its connection; do not hold a server snapshot for the duration
of browsing. The client stores the downloaded data, filters and paginates it
locally, and discards it on navigation. Backdated records committed after the
snapshot and later changes to alerts must not leak into that download; an ID
or event-time cutoff alone is insufficient. Report an interrupted download
explicitly and release database resources on disconnect; never present a
partial download as complete. Do not impose a maximum historical range.
`GET /internal/history/full` implements this as version 1 NDJSON for ADMIN and
USER, with `begin`, typed `row`, and `end` records. The website must forward
the stream without buffering it, and clients must reject an incomplete or
malformed transfer. A separate pool limits concurrent history transactions to
seven without consuming the ordinary request pool. Connection events omit
serial paths; resource metadata reflects the snapshot's current configuration,
not historical assignment changes. Moisture rows expose their captured
`plant_id` and zone measurements their captured `zone_id`, or null when
unknown; a current assignment must not be used to invent an association.
Moisture rows include the reported `sensor_id`, raw `value` in volts, and
nullable `moisture_percent` captured with the reading. Older rows may lack
the sensor ID. Alert rows include `moisture_verified`; for a
moisture alarm, false identifies an older unverified evaluation rather than a
trusted percentage comparison.
Website and mobile integration remain.
No export is planned.

`GET /internal/history/recent` shares that streaming format and adds a
half-open seven-day `range` ending at `asOf` to its begin record. It includes
each measurement, equipment, window, and connection change in the interval and
the last earlier row for each source; overlapping alerts are included. Use
receipt time for readings and event time for connections, with ID breaking
timestamp ties. These predecessor rows allow clients to reconstruct held
values and connection gaps; an unknown connection state or a reconnect without
a subsequent reading must not be presented as live. An optional `kind` filter
selects one history kind while retaining metadata and connection events.
Moisture predecessors are grouped by board and sensor ID, falling back to
the legacy plant number when no sensor ID was captured.
With `kind=moisture`, an optional `plantId` selects only readings whose
captured plant identity matches, including the latest reading before the
interval across that plant's former sources. Rows with unknown identity are
not attributed to a plant. Connection events and metadata remain unfiltered;
clients must match each reading's recorded board to its connection events.
With `kind=window`, `boardId` selects a board's window positions and optional
`position` selects `front`, `side`, or `top`; each selected position retains
its own predecessor. With `kind=equipment`, `zoneId` selects states with
that captured identity, including the latest predecessor for each equipment
type across former sources. Alternatively, `boardId` selects recorded
equipment sources and optional `zoneNumber` narrows the results; `equipment`
can narrow either selection. Unknown historical identities remain unassigned.
With `kind=temperature`, `humidity`, or `luminosity`, `zoneId`
selects readings with that captured identity and the latest predecessor across
former sources. Alternatively, `boardName` selects the recorded board name and
optional `zoneNumber` or `sensorNumber` selects the reported source.
Unidentified historical rows are never attributed to a zone. Source numbers
are nonnegative safe integers.
These source identifiers are not historical device or zone assignments;
names and numbers can be reused. Every selected source retains its predecessor
and unknown sources return an empty reading set. These are snapshot reads,
not the live relay; stable device history filters remain open.

Migration 032 must be applied and the Controller updated before deploying a
parser that sends zone identities for equipment states; older Controller
versions reject those events. Existing equipment rows retain null identities.

`POST /internal/alerts/{id}/acknowledge` records the trusted user's
acknowledgement without closing the alert or sending a board command. Either
role may acknowledge an open or closed alert. Repeating the operation retains
the first acknowledgement's time and user. The response includes the alert
ID, acknowledgement time and user, and closing time. A successful
acknowledgement produces an internal alert refresh signal.

Repeated reports of the same error code from the same board and affected
sensor or device share one open alert until it is cleared; retain each report
in error history. Close a board-disconnection alert when the serial connection
is re-established, without waiting for board initialization. Processing must
handle duplicate and out-of-order notifications without reopening an alert
for an older disconnection after a reconnection.

The board-error handler creates one open alert per source and does not reopen
one for a report dated before its recorded closure. A new plant error signals
`alert`, `plant`, and `dashboard`; a new environment or window error signals
`alert` and `environment`. Narrow plant-error topics remain unimplemented
because historical board assignments are not reliably identifiable.
`POST /internal/device-errors/{id}/clear` is available to either role for a
supported plant or environment device error. The Controller rechecks the
current board and target under its per-board configuration lock, asks the
parser to clear the matching board error, then transactionally records the
clear timestamp and closes only the matching open board alert. The parser
requires the initialized board and plant/zone identity to match and waits for
board acknowledgement before removing matching reported errors from its
diagnostic snapshot. A parser rejection leaves the database unchanged; a
database failure after board acknowledgement returns an explicit partial
failure. Concurrent and repeated clears are idempotent. User-facing controls
remain a website/mobile integration task.

When reconciliation is first enabled, begin generating board-error alerts
from new reports; leave older reports in diagnostic history rather than
assuming uncleared reports are still active. If the controller misses an
entire disconnection and reconnection, do not backfill an alert for that
outage; alert if the board is still disconnected when reconciliation runs.

Migration `016` locks error writes while recording the existing maximum ID as
the initial baseline. The controller scans post-baseline reports independently
of parser diagnostics, in batches of at most 50 approximately every five
seconds. It locks each selected row and commits its reconciliation receipt and
any grouped alert together. Per-report receipts, rather than a moving cursor,
allow lower-ID transactions that commit late to be processed. Reports already
marked cleared do not open alerts. Invalid reports get a persistent failure
receipt, appear in ADMIN diagnostics, and are logged without preventing later
reports from being processed; they require operator intervention. Database
failures are logged and retried on later checks. Newly opened alerts emit the
same best-effort topic refreshes as the notification handler. Database scanning
can become more expensive as retained reports and receipts grow.

When parser diagnostics are configured, a monitor checks them approximately
every five seconds. It opens a disconnection alert only when the live snapshot
reports an active non-maintenance board disconnected and its latest stored
connection event is a disconnect. It closes an existing alert when the live
snapshot reports connected, without waiting for initialization. Closure time
is the monitor's detection time. Other live states do not imply reconnection.
The monitor logs failures and cannot reconcile when diagnostics are unavailable;
it does not infer a live state from old database events.
It also reconciles board-output inactivity: a status-only warning creates no
alert, while the alert state opens one inactivity alert per board. A monitored
reset, disconnect, or maintenance state closes it. Alert topic refreshes follow
the database write. A snapshot from an older parser without output status does
not clear an existing inactivity alert.
Both reconciliations require the snapshot's board ID and name to match the
stored board; older snapshots without an ID are unknown. Disconnection events
predating the current board's creation are ignored so a reused name cannot
inherit an earlier board's event. Clock rollback can therefore leave a
disconnection unknown until a subsequent valid event.

Persist alerts independently from notification delivery. Connected website and
mobile clients receive authorized refresh signals; the database-outage notice
above is the exception while persistence is unavailable. Warnings can signal a
refresh but never generate notification popups, sounds, or vibrations. All
alarms and alerts appear as in-app banners, independent of notification
preferences. Initial categories are plants, temperature, windows, custom
alarms, and reading errors such as unresponsive boards or out-of-spec sensors.
Disconnection and output-inactivity alerts, sensor errors P006–P009 and
E024–E025, and E026 (control disabled for lack of valid readings), use
`reading_errors`. Exceeded plant watering attempts P010 use `plants`.
Invalid heating/cooling settings E022–E023 use `temperature`;
invalid window thresholds W001 use `windows`. Existing matching alerts are
backfilled only when their category is null; remaining board error codes use
`reading_errors`. A status-only output warning can refresh clients but does not
open an alert. Notification preferences do not suppress stored alerts or
in-app banners.

Users choose notification categories and which may notify when the app is
closed. Send only to an authorized app that is listening; an absent listener
does not cause retry or repeated delivery. Respect device notification and
silent settings, including Android force-stop, without altering saved alerts.
No independent push service or guaranteed closed-app delivery is assumed.
The Controller currently publishes authorized WebSocket refresh signals, not
operating-system notifications. CT-061 requires an active client listener that
can receive alert payloads and apply the user's preferences and device
notification settings; closed-app delivery additionally requires that client's
background-listening behavior. Implementing this safely needs the active
client's notification contract and cannot be completed by the Controller
alone.
`GET /internal/me/notification-preferences` returns the five categories with
their saved `enabled` and `whileClosed` values. A null value means no choice
was saved and is not permission to notify. `PUT` on
`/internal/me/notification-preferences/:category` saves both booleans for
the authenticated user. Category keys are `plants`, `temperature`, `windows`,
`custom_alarms`, and `reading_errors`. Existing category choices are retained
when the nullable closed-app preference is added. The master switch remains
independent. Actual mobile/background delivery remains CT-061.

## Temperature unit (API-034)

All temperatures in PostgreSQL, Controller/API requests and responses, and
board commands are °F, because the boards only report °F. The user's chosen
display unit is stored with their account; the website and app use it to
convert for display and to convert entered values back to °F. The
Controller/API never converts.

The trusted website server uses `GET /internal/me/temperature-unit` to read
the current account's preference and `PUT` on the same path with
`{"unit":"F"}` or `{"unit":"C"}` to change it. Both use the trusted
identity headers and require ADMIN or USER. A supplied body user ID is ignored;
the authenticated identity determines the account.

## Plant moisture history

`GET /internal/plants/:id/moisture-history` returns up to 100 stored readings
per page, newest first, for an active or deleted plant. `nextBefore` is a
reading ID cursor; the cursor must belong to this plant and the current rolling
30-day window. Each request is its own database snapshot. The response includes
the latest reading before the window, if known, and daily minimum, sample
average, maximum, and count grouped by the UTC calendar
day. Summaries count stored changes, not all sensor samples or time-weighted
values. Readings lacking a captured plant ID are not attributed to any plant.
Each reading's `value` is volts; `moisturePercent` is its captured calibrated
percentage or null. Daily `minimum`, `average`, and `maximum` are in volts.
The separate `calibratedReadings`, `percentMinimum`, `percentAverage`, and
`percentMaximum` fields summarize only readings with captured percentages;
the three percentage statistics are null when no such readings exist.
Each daily summary also includes `waterings`, calculated as the board watering
counter delta across stored readings. The latest counter before the rolling
window seeds the first delta; with no baseline the first delta is zero, and a
decreased counter is treated as a reset whose current value is the delta.
Summaries use all readings in the window, independently of the paged reading
list, and do not claim that a reading is live or enumerate individual watering
events.

## Alarms (API-031)

When the parser notifies the Controller/API of a newly stored reading, the
Controller/API looks up the enabled alarms for that measurement and compares
the reading with each range. Each alarm has at most one open alert: leaving
the range opens it, returning to the range closes it, and readings in between
change nothing. The alert is stored before its refresh signal and mobile
notification are sent, and notification preferences apply as for any other
alert. Because readings are stored only when they change (PAR-023), the latest
stored reading is the current value. Creating, editing, or enabling an alarm
checks it against that latest reading right away. An edit that changes the
measurement closes any open alert for the old measurement before checking the
new one.

`POST /internal/alarms` creates an enabled alarm, and
`PUT /internal/alarms/{id}` replaces its settings without changing its enabled
state. Both accept `name`, `measurement`, `low`, `high`, and either `zoneId`
for temperature, humidity, or luminosity or `plantId` for moisture. Values are
finite and must remain ordered at database precision. Humidity and moisture
are 0–100 percent, luminosity is nonnegative, and temperature has no assumed
sensor-model bounds. The user chooses the acceptable temperature range, and
zone readings are the board's averages. Active resources are required. The
latest captured reading is rechecked transactionally; changing the target
closes its old alert as `alarm_target_changed`. Historical alerts retain their
original measurement (migration 031).

`DELETE /internal/alarms/{id}` allows ADMIN and USER to soft-delete an active
alarm and close its open alert in the same database transaction, with closing
reason `alarm_deleted`. `POST /internal/alarms/{id}/disable` similarly disables
an active alarm and closes its open alert with reason `alarm_disabled`.
`POST /internal/alarms/{id}/enable` enables an active alarm and atomically
checks its latest captured reading, opening or closing its alert as needed;
no reading means no new alert. Each signals the environment topic and, if an
alert changed, the alert topic. A
missing or deleted alarm returns 404; no board command is sent. Reading checks
serialize with alarm mutations and recheck that the alarm is enabled and not
deleted before opening an alert. Captured zone temperature, humidity,
luminosity, and calibrated plant-moisture readings update custom-alarm alerts in the same
transaction as the reading and ingestion receipt. A per-resource measurement
lock and the alarm row lock serialize concurrent readings and disable/delete.
Delayed readings are checked against the latest stored value, so they cannot
reverse a newer alert state. Unidentified readings do not trigger resource
alarms. New alerts use category `custom_alarms`; matching readings publish
alert refreshes after commit. Mobile notification delivery remains.

`POST /internal/admin/boards` lets an ADMIN register a board with `name`,
`type` (`plant`, `environment`, or `window`), `portPath`, and `baudRate`.
Names and active ports must be unique. Hardware ports must be stable udev
symlinks under `/dev`; the Controller rejects kernel `ttyUSB` and `ttyACM`
paths but cannot verify that an unplugged board's symlink exists. Loopback
`sim://` ports are accepted for development, but the parser independently
disables simulator transport in production. A 201 response reports a registered
board and pending connection, not successful initialization. The parser picks
it up through its normal registry polling; a window board still requires its
saved window configuration before it can initialize.

Maintenance requests also carry the saved board ID to the parser, which
rejects a same-name identity mismatch. If it cannot confirm the request, the
Controller reports a persisted partial failure rather than claiming success.

`DELETE /internal/admin/boards/{id}` soft-deletes an active board and
atomically clears its devices' board assignments and its sensors' bus,
expander, and port. Sensor calibration and plant/zone assignments, other device
settings, and history remain. Open board disconnection and inactivity alerts
close as `board_removed`. The Controller invalidates its configuration cache
and publishes affected topics after commit, then requests parser disconnection
with the expected board ID. The parser refuses an identity mismatch, including
a same-name replacement encountered while the operation is queued. A failed
or unavailable parser returns a persisted partial failure; disconnection is
not claimed until confirmed. The parser's normal registry reconciliation also
removes deleted boards.

Moisture readings are volts, whereas moisture-alarm ranges are percentages.
The parser captures the initialized dry/wet calibration with identified
readings; the Controller stores both and the clamped 0–100 percent. Older or
uncalibrated readings are retained without a percentage. If the latest
identified reading lacks calibration, evaluation leaves alert state unchanged
and environment configuration reports `moisture_calibration_unavailable`.
This status describes the latest stored reading, not live sensor availability.
Earlier moisture alerts remain unverified in alert responses; a calibrated
recheck closes any open one as `superseded_unverified` before evaluating the
latest reading. Plant-configuration changes invalidate captured provenance
until reconnection rather than guessing new assignments. Guarded range-only
updates preserve provenance only when the initialized plant, sensor location,
and calibration all match.

Each active plant with a valid desired moisture range has a separate `plants`
alert for an out-of-range calibrated reading. It opens once per excursion and
closes on return in the reading transaction, independent of custom alarms.
Unknown identity or calibration does not change its state. Plant range
mutations take the plant moisture advisory lock before the plant row lock and
recheck the alert in the same transaction. Plant deletion must use the same lock
ordering and close the alert transactionally; deletion is not yet implemented.
Identified plant readings refresh `alert` and `dashboard` after commit;
refreshes are not mobile pings.

## Board and device management (API-033)

Only developers may call these operations. Disabling or removing a device
stores the change first and then asks the parser to send that type's remove
command; enabling sends its add command again. A failed command is reported
as a partial failure (API-019), and the board catches up on its next
initialization because only enabled devices with a board are sent (PAR-030).
Removing a board soft deletes it and flags its devices as having no board in
one database change. Sensors are detached from their board and port but retain
their plant or zone assignments. Maintenance mode instead retains all sensor
settings and assignments. The parser drops a removed board from its configured
list (PAR-021). Config and the relevant plant or environment page show the
unconfigured indicator. Every reading returned to a client carries a disabled flag
computed from the device's state and its board's maintenance or removal
state, so the website and app show the same indicator. Board and device
changes signal `boards` or `hardware`, the narrow topic for that board or
device, and the topics of pages showing affected readings.

`PUT /internal/admin/boards/{id}` edits the stored name, type, port path, and
baud rate. A type change is rejected while the board has device or board
configuration; renaming a plant board also updates its legacy plant device
identity. The board registry cache is invalidated after commit so subsequent
configuration reads use the committed registration. The parser applies
registration changes through its normal registry reconciliation.

`POST /internal/admin/devices` and `PUT /internal/admin/devices/{id}` validate
board compatibility and physical port/relay conflicts (including both heater
stages), then refresh the committed board snapshot. Device tests use the
sensor's database ID and location; moisture sensors can be tested before
assignment using `cs;m`. Calibration stores the selected dry/wet or
low/high values and refreshes the board configuration. Enable, disable, and
remove persist first; disabling and removal send a type-specific remove
command only when that device is present in the current snapshot.

## Window return to automatic (API-032)

The Controller/API keeps a timer for the next day/night change of the window
board's zone temperature schedule, recalculated when the daily sun times or
the schedule change. When it fires and the setting is on, it stores the manual
windows as automatic and sends their automatic `am` pair, then `sa`, through
the parser in the board's normal command order (API-028).
`POST /internal/windows/{boardId}/return-to-automatic` saves the boolean
`enabled` setting and refreshes the environment topic. Its `scheduling` field
is `running` when the Controller's scheduler is configured and `unavailable`
when the parser API is not configured.
Successful environmental initialization and daily-schedule status events now
record the temperature schedule commands acknowledged during that operation,
with captured board and zone identities. The record is durable and duplicate
event submissions do not duplicate it. Initialization and daily outcomes
carrying a board ID are also recorded, including failures; delayed events
for a deleted board remain associated with that board and do not open alerts
on its replacement. The parser orders these statuses within one process.
For a known initialized environmental configuration, it exposes a random
schedule generation in live diagnostics and persists the matching snapshot
of known temperature schedules. A daily update carries forward unaffected
known zones; an untracked temperature command, zone change, uncertain schedule write,
default configuration, or reconnect invalidates the live generation.
Older observations and unavailable diagnostics must not be used as evidence
of the live generation.
An acknowledgement is not proof of
physical operation, and these observations alone are not a complete current
schedule: failures, partial writes, reconnects, and other commands can change
what is known. A timer must not assume the latest desired database schedule is in effect:
initialization can use older sun times, and a daily update can fail after
partially sending commands. The scheduler checks live generations against
durable snapshots, processes the latest known local transition and stores a
durable per-window attempt before applying it. A later manual change is not
overwritten. Known pre-write rejections may be retried; interrupted or
otherwise uncertain operations are alerted and not automatically repeated.
Offline windows retain their automatic setting for initialization and known
pre-write failures can be retried once the board reconnects. A missing live
schedule raises a categorized window alert after 30 seconds; it does not
invent a transition during the period when the schedule cannot be verified.
The parser can reserve an environmental board and guard a window's
automatic-mode operation against a changed live generation.
It rejects the request while earlier environmental commands await responses or
their outcomes are uncertain. A `schedule-guard-rejected` response identifies
this pre-operation rejection separately from an unavailable window board or an
uncertain transport failure; it does not mean a partially written operation was
rolled back.
Disconnects, maintenance, and partial writes can still leave the operation
unconfirmed. Transitions that occurred while the environmental schedule could
not be verified are not reconstructed from a later generation.

## Failure handling and observability

Return explicit, non-secret errors for validation, permission, database,
parser, board, and board-reported failures. Keep internal diagnostics detailed
enough for operators without exposing credentials or sensitive internals to
clients. A database outage must deny permission-sensitive execution when
authorization cannot be verified; staging and later revalidation follow
API-035.

The service should keep unrelated requests and boards progressing when one
board is slow. Limits for request concurrency, WebSocket clients, pools, and
timeouts remain deployment decisions.

## Unresolved design decisions

- Google identity mapping, initial ADMIN bootstrap, approved-account onboarding,
  session mechanism, local passkey lifecycle, trusted-network enforcement,
  and reliable outage detection.
- Subscription revocation behavior after an account or role change.
- Remaining route and payload contracts and API versioning.
- Command confirmation, reply correlation, timeout, ordering, and safe retry
  rules.
- Remaining event/topic mapping, relay placement, and WebSocket fallback.
- Individual alert-to-category mappings and notification presentation details.
- Database transaction strategy for persisted configuration and board sync.
- Deployment limits, startup dependencies, and listener verification.

## Requirement traceability

Primary coverage: API-001–API-034. Board protocol operations are defined by
[GreenhouseCommands.md](../GreenhouseCommands.md); client screen behavior is
specified in the website and mobile requirement documents.
