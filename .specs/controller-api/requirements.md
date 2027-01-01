# Controller/API Requirements

Status: Draft for review. Confirmed constraints are separated from proposed
behavior and unresolved decisions. This is a target specification, not a claim
about the current implementation.

Companion design: [design.md](design.md). Tasks: [tasks.md](tasks.md).

## Purpose

Provide a common application boundary for the website and future Android client
to read greenhouse data and request permitted actions.

Soil-moisture monitoring is in scope. The Controller and parser must support
documented watering and tank-level settings when explicitly configured in
PostgreSQL, and must not invent configuration when none exists. The website
and mobile app will not expose controls to populate those settings yet. A
tank-level sensor measures the water supply, not soil moisture. The current
configuration planner does not yet include this hardware. New plants default
to watering disabled; changing the database default does not overwrite existing
plants' saved values.

## Confirmed constraints

| ID | Requirement |
| --- | --- |
| API-001 | All server services and PostgreSQL shall run locally on the same physical server, a GMKtec NucBox K5 mini PC (AMD Ryzen 7 7735HS). Internet access is permitted for sun times (PAR-028) and Google sign-in (API-021); Google is an external authentication dependency. Sensor collection and automatic board operations shall continue without internet. Approved users retain access during an outage through valid sessions or pre-enrolled local emergency passkeys (API-021). |
| API-002 | The Controller/API shall be accessible only through localhost on that server. |
| API-003 | The website server shall provide client-facing routes for browsers and the future mobile client, forwarding requests to the internal Controller/API. |
| API-004 | Client devices shall not connect directly to PostgreSQL or the parser's internal interface. |
| API-005 | Client access shall initially be limited to the local network. Remote access is a later phase, pending authentication, authorization, and secure exposure decisions. |
| API-006 | The parser shall own Arduino connections, data collection, and command transmission. Boards connect over USB only. |
| API-007 | PostgreSQL shall hold persisted greenhouse data, and the Controller/API shall be its sole runtime client. The parser, website server, and mobile app shall request database-backed operations through the Controller/API. The shared schema, migrations, seeds, and E2E database scripts shall reside in `ezgreen-controller`. |
| API-008 | Website implementation, including its client-facing server routes, shall reside in `ezgreen-web`. The parser shall reside in `ezgreen-parser`. The Controller/API shall reside in `ezgreen-controller` as its own Node.js and TypeScript service. |
| API-009 | The website shall support phones and computers. The [mobile app](../mobile/requirements.md) shall initially target Android. React Native is the proposed app framework; iOS remains a separate decision. |
| API-010 | The application shall have two roles: ADMIN and USER. ADMIN can use all application capabilities, including ADMIN pages and user management. USER can view and use normal application pages and controls, including managing plants, windows, and alarms, but cannot access ADMIN pages or their operations. Former developer-only functionality is ADMIN-only. |
| API-011 | The supported board operations shall be derived from [GreenhouseCommands.md](../GreenhouseCommands.md). Protocol coverage does not automatically grant regular users access to an operation. |
| API-038 | The Controller/API and PostgreSQL shall use UTC for timestamps and saved schedule times. Board clocks and schedule commands use UTC; the website and mobile app convert between UTC and the user's displayed local time (PAR-022, PAR-031). |
| API-039 | Board protocol sensor, actuator, and zone identifiers shall be their database IDs. The Controller/API associates a moisture sensor and its readings with a plant; boards have no plant identity or separate plant number. Captured historical associations must not be reassigned to a different plant after a sensor is moved. |
| API-029 | Every delete requested by the website or mobile app shall be a soft delete. The Controller/API shall mark the record as deleted, exclude it from active use, and retain its row and historical data. This applies to all roles, including administrators. No application endpoint shall perform a hard delete; permanent removal requires cleanup directly in PostgreSQL. Removing an item from active board configuration, where applicable, does not delete its database records. Restoring a soft-deleted record shall clear its deleted mark, return it to active use with its retained history, and re-send any board configuration it requires; it shall be rejected if it would conflict with an active record (for example, hardware already assigned to another plant). |

## Identity and permissions

| ID | Requirement | Acceptance condition |
| --- | --- | --- |
| API-021 | PostgreSQL shall store user identities and role assignments. Users normally sign in with Google; only accounts approved or invited by an ADMIN may access the application. During an internet outage an existing valid session remains usable; if no valid session exists, an approved user on the trusted local network can sign in with a separate application emergency passkey enrolled before the outage. Emergency sign-in is available to wired and Wi-Fi clients on the trusted network, not remote clients. The same account status and role checks apply to either method. The Controller/API shall receive the authenticated user's internal ID from the website server, not from an ID supplied in a client request. | Changing a user ID in browser or mobile request data cannot impersonate another user; unapproved, disabled, or deleted accounts cannot sign in, including by emergency passkey. An enrolled user can sign in locally without internet. |
| API-022 | The Controller/API shall look up the user's assigned roles in PostgreSQL before authorizing a protected operation or topic subscription. It shall ignore client-supplied roles and deny access if the identity or permissions cannot be verified. During a database outage, staging an eligible configuration change for later recovery is allowed only for a valid session whose permission was verified before the outage; it is not authorization to apply the change. The account and permission must be rechecked against PostgreSQL before the queued change is applied (API-035). | Editing a role on the client, using an unknown account, or losing access to PostgreSQL does not grant permission to read protected data, subscribe, or send a command. Revoked users' queued changes are not applied. |

## Access boundary

```text
Browser / Android client
          |
          | Local network initially
          v
Website server: client-facing routes
          |
          | Localhost only
          v
Controller/API
     |          |
     v          v
PostgreSQL    Parser
                |
                | USB initially
                v
          Arduino board(s)
```

The Controller/API shall run as a single process with a loopback-only listener.

| ID | Requirement | Acceptance condition |
| --- | --- | --- |
| API-027 | The single Controller/API process shall serve concurrent requests and live-refresh connections from multiple clients without one slow request blocking others. | Several clients can read data, subscribe to topics, and submit actions at the same time; a slow database query or board reply does not stall unrelated requests. |
| API-028 | Commands to the same Arduino board shall be sent one at a time in a defined order, while commands to different boards may proceed independently. | Concurrent commands to one board never interleave on its serial connection; a slow or disconnected board does not delay commands to other boards. |

## Proposed functional requirements

These requirements are recommendations awaiting review.

| ID | Requirement | Acceptance condition |
| --- | --- | --- |
| API-012 | Web and mobile requests shall use the same server-side validation, authorization, and business rules. | Equivalent authorized requests from either client produce equivalent outcomes. |
| API-013 | Reads shall expose available stored measurements, history, configuration, and reported equipment state, along with current connection status. Exact queries shall be defined with each client feature. | Responses identify their device/resource and expose timestamps where applicable; unavailable or stale information is not presented as current. |
| API-014 | Actions shall identify the target Arduino board as well as the target database resource. | An outdated assignment or wrong board cannot cause a request to reach a different sensor, actuator, or zone. |
| API-015 | The server shall reject unauthorized, malformed, unsupported, or invalid-target actions before sending them to the parser. | Rejected actions produce an explicit error and no board command is transmitted. |
| API-016 | The server shall map application actions to controller-specific protocol operations, preserving command case, field order, types, and state encodings. | Plant and environmental operations with the same prefix are not treated as interchangeable when their formats differ. |
| API-017 | Command results shall distinguish request acceptance, transmission, and confirmed board-reported outcomes where confirmation is available. The Controller/API shall also receive and expose board initialization status reported by the parser (PAR-030). | A successful serial write alone never reports that equipment reached the requested state. Missing confirmation remains explicitly unconfirmed. For plant and environmental boards, sending `dn` does not report initialization complete; the parser must receive the board's `ok` followed by `cfgok`. |
| API-018 | Failures shall distinguish validation, permission, database, parser connection, board connection, and board-reported errors. | Clients receive actionable errors without secrets, and operators can diagnose the failure from server logs. |
| API-019 | Actions that affect both stored configuration and a board shall expose partial failure or unconfirmed synchronization. | A successful database update and failed board command are not returned as an entirely successful operation. |
| API-020 | Active clients shall be able to obtain updated readings, connection status, and action outcomes through the client-facing server. | Clients can recover current information after reconnecting without direct access to the parser or database. |

## Serial connection maintenance

| ID | Requirement | Acceptance condition |
| --- | --- | --- |
| API-023 | The Controller/API shall offer an authorized maintenance action that tells the parser to disable a selected Arduino's server-side serial connection and release its port. This is a parser operation, not an Arduino firmware command. | Success is reported only after the parser has closed the port and will not automatically reopen it while disabled. Other boards continue operating. Failure to release the port is reported explicitly. |
| API-024 | The parser shall report the connection as disabled for maintenance, reject new board commands to it, and allow an authorized user to resume normal connection handling after replacement. | The client can distinguish a maintenance pause from an unexpected disconnect and verify when the replacement board is connected. Resuming connection handling does not itself mean a board is connected. |
| API-033 | Board and device management (WEB-080–089) shall be developers only. Disabling a device shall keep it in PostgreSQL, ask the parser to send that type's remove command with its database ID (for example `rd;h;sensorId`, `rd;F;actuatorId`, or `rd;p;sensorId`), and exclude it from board initialization (PAR-030) until it is enabled, which sends its add command again. Maintenance mode retains sensor settings and assignments. Removing a board shall soft delete it and, in the same database change, flag every device on it as having no board and detach its sensors from that board and port while retaining their plant or zone assignments. Such devices shall not be sent to any board, and the parser and Controller/API shall not request readings from them. Reads shall mark each reading whose device is disabled, has no board, or is on a disabled board, so every client can show it as disabled. | A disabled sensor is not configured on its board after the board reconnects. After a board is removed, its sensors have no board or port but retain plant or zone assignments, its devices report "no board", and none are sent during initialization. Maintenance preserves configuration. |

## Live refresh notifications

| ID | Requirement | Acceptance condition |
| --- | --- | --- |
| API-025 | When the parser submits a change relevant to a client view, connected browser and Android clients shall receive a refresh signal through the website server for the authorized topics they subscribe to. Topics shall follow what each page displays: broad topics for page-wide views (such as the plant list) and narrow topics for detail views (such as an individual plant). A change shall signal every topic that displays it, broad and narrow. Clients shall subscribe when they open a page and unsubscribe when they leave it. WebSocket is preferred if feasible. | An update to one plant refreshes the plant list and that plant's detail view without refreshing other plants' detail views. A client that left a page stops receiving its signals. Clients cannot subscribe to topics for data they are not allowed to read. |
| API-026 | Refresh signals shall tell clients to re-fetch through the normal client-facing routes. For persisted data, the signal shall follow a successful database write. Clients shall re-fetch relevant data on reconnect without relying on missed signals being replayed. | A client reacting to a signal can fetch the committed update, and a client that missed changes while disconnected catches up after reconnecting. This mechanism is for connected clients, not Android background alerts. |
| API-030 | The Controller/API shall store each user's notification preferences in PostgreSQL by authorized alert category, including which categories may notify while the app is closed, plus an all-notifications switch. Warnings never generate notification popups, sounds, or vibrations; live refresh is allowed. All alarms and alerts appear as in-app banners and in history, regardless of notification preferences. Deliver notifications only to a listening, authorized app when allowed by the user's preferences and device settings; do not retry or spam an absent listener. Preferences shall not affect stored alerts. | Preferences apply on every phone the user signs in to; a user cannot change another user's preferences. An absent listener or silent device does not cause repeated delivery attempts. |
| API-034 | The Controller/API shall store each user's temperature display unit (°F or °C) in PostgreSQL and let users read and change only their own (WEB-017, MOB-043). Every temperature it stores, returns, accepts, or sends to the parser shall be in °F; conversion to and from °C is done only by the website and mobile app. | A user's unit choice is the same on the website and in the app. A request carrying a temperature is always treated as °F, whatever unit the user has chosen. |
| API-035 | During a PostgreSQL outage, the Controller/API shall send a database-unavailable emergency notice to already-authorized live website and mobile clients, without opening new subscriptions that cannot be authorized. It shall durably stage accepted parser events and eligible user configuration changes in Controller-owned recovery files and report pending changes as pending, not completed. The parser may retain unaccepted events in its own durable journal until the Controller is reachable. Manual physical actions, such as watering or opening a window, shall be rejected during the outage rather than queued for later execution. After recovery it shall replay parser events idempotently and revalidate identity, permissions, and current data before applying each queued configuration change. It shall reconcile current alert state after replay and synchronize affected boards with committed configuration. Configuration must commit before any dependent board command is sent. Retained work survives restart and is removed only after successful processing. Spool failure, rejected replay, and uncertain board outcomes shall be handled explicitly; an uncertain board command shall not be silently retried. | Connected website and mobile users receive the outage notice; parser events are durably staged and later committed once. Manual physical actions are rejected, not queued or sent. After recovery an authorized, still-valid configuration change is applied once, affected boards receive committed configuration, current alerts are reconciled, and a revoked or conflicting change fails visibly. |
| API-036 | History reads shall support the live rolling seven-day view and one consistent, unrestricted Full History download when the page or screen opens (WEB-050–052, MOB-015, MOB-018). The client keeps and filters that download until navigation; no server-held browsing session or history export is required. | A backdated reading committed after the Full History download starts does not appear in that download; reopening includes it. |
| API-037 | The Controller/API shall keep an in-memory cache of each board's last committed configuration, load it from PostgreSQL at startup, and refresh it by re-reading the full board snapshot after each configuration change commits. The Controller/API shall provide the cached snapshot for parser initialization/reconnect and send the refreshed snapshot to the parser after user changes. The parser shall execute serial commands and return write/confirmation/error results; the cache is not authoritative over PostgreSQL and uncommitted changes shall never be sent to a board. | After restart, the cache is rebuilt from PostgreSQL. A committed user change reloads the full snapshot before the parser is asked to apply it; a failed commit does not change the cache or board configuration. |

## Alarms and scheduled window actions

| ID | Requirement | Acceptance condition |
| --- | --- | --- |
| API-031 | The Controller/API shall store alarms (WEB-047) in PostgreSQL and check every enabled alarm for a measurement each time the parser reports a newly stored reading of that measurement. When a reading is outside an alarm's range and the alarm has no open alert, it shall store a new alert and signal the `alert` topic and any mobile notification (API-030). When a reading is back inside the range, it shall close that alert. Disabling or deleting an alarm shall close its open alert. Editing an alarm shall re-check it against the latest stored reading, closing or opening its alert to match; if its measurement changed, any open alert for the old measurement shall close first. Alarms are never sent to a board. | An out-of-range zone temperature opens exactly one alert, even across many further out-of-range readings, and the next in-range reading closes it. Alarm checks work whether or not any client is connected. |
| API-032 | When returning windows to automatic is turned on (WEB-049), at each day/night change of the window board's zone temperature schedule, the Controller/API shall store every manual window as automatic and ask the parser to send `am;wp;o;1` and `am;wp;c;1` for each such window (`wp` is `f`, `s`, or `t`), followed by `sa`. Results shall be logged and failures raised as alerts. If the window board is not connected, the stored automatic mode is sent when it next initializes (PAR-030). | With the setting on, a manual window is automatic within a minute after sunset. A disconnected window board receives automatic mode when it reconnects. |

## Board-operation coverage

This is a capability inventory, not an endpoint design or a permission matrix.
Exact payloads and replies remain in the command reference.

| Controller | Capability groups |
| --- | --- |
| Plant | Add/update/remove moisture sensor configuration using sensor IDs; associate sensors with plants in the Controller/API; calibrate and read sensors; read device information; clear errors; set reading intervals and time; configure relay expanders; initialize configuration. Include documented watering and tank settings only when explicitly configured; client controls for populating them are not yet in scope. |
| Environmental | Add/remove zones, sensors, fans, humidifiers, lights, and heaters; manually control cooling/heating/humidity and actuators; configure automatic modes, thresholds, schedules, and reading intervals; request measurements and device information; clear errors; set time and relay-expander counts. |
| Window | Open/close/stop windows; configure automatic/manual opening and closing; set temperature thresholds and zone assignment; request automatic configuration; set time. |

Destructive operations such as plant initialization require an explicit
permission and confirmation policy before being exposed to clients.

## Open decisions

| Topic | Decision still needed |
| --- | --- |
| Authentication | Google sign-in and local emergency passkeys are selected. Work out secure outage detection, session and passkey lifecycle, initial ADMIN bootstrap, Google setup and identity mapping, LAN HTTPS, and future remote access. LAN or localhost access is not itself a user identity. |
| Authorization | ADMIN and USER capabilities are defined in API-010. Implementation details for revoking existing subscriptions when access changes remain to be worked out. |
| Process layout | Concurrency limits for the target server (database pool size, maximum client connections) and whether any CPU-heavy work needs worker threads. |
| API contracts | Remaining routes, request/response shapes, and versioning. |
| Serial maintenance | Handling commands already in flight and how a replacement board is matched to the configuration. Maintenance state persistence across restarts is resolved: the database flag is authoritative. |
| Live refresh | The core topics are dashboard, plant, environment, alert, and per-resource topics such as plant/{id}. Finish the mapping for every event and view, WebSocket fallback, latency, and coalescing. |
| Command completion | Which firmware replies confirm each action, how replies correlate with requests, and timeout behavior. |
| Retry and concurrency | Duplicate submissions, ordering, simultaneous actions, and whether any commands may be queued or retried. Do not assume retries are safe. |
| Configuration consistency | Database/board source-of-truth rules and recovery after partial failure or server restart. |
| Protocol verification | Verify formats, numeric limits, units, and error mappings against firmware and the corrected command reference. The `dZ` field order and encodings have been clarified. |
| Alerts | Define individual alert-to-category mappings and notification settings. Delivery is best-effort to listening apps only; no cloud push service, guaranteed delivery, or retry spam is assumed. |
| Deployment | Confirm server OS, runtime requirements, internal ports, service startup, and network binding verification. |

## Verification expectations

- Unit tests for application validation, permissions, controller-specific command
  mapping, and error/result behavior, including forged user IDs and roles.
- Integration tests using a controlled database and simulated parser/board
  responses, including disconnects, partial failures, maintenance without
  automatic reconnection, and notification ordering after database writes.
- Tests that website and mobile delete requests retain the affected rows and
  historical data, and that no client request can permanently delete them.
- Playwright coverage for client-facing flows once page requirements exist,
  including topic isolation and refresh after reconnect.
- Deployment checks proving the internal API, parser interface, and PostgreSQL
  are not accessible from another LAN device while permitted website routes are.

Exact test scenarios and measurable timing limits shall be defined with the
design and task files after requirements review. No design or implementation
tasks are approved by this draft.
