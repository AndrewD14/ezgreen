# Controller/API Design

Status: Draft for review. This design is derived from the
[Controller/API Requirements](requirements.md); it does not approve routes,
schemas, or implementation choices that remain open.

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
        |                              ^
        v  localhost                   |
      Parser --------------------------+
        |
        v  USB serial
Arduino boards
```

- Browsers and the Android app use the website server's client-facing routes.
- The website server forwards authenticated identity and requests to the
  Controller/API; clients cannot choose their own trusted user identity or
  roles. The website server does not connect directly to PostgreSQL or the
  parser.
- The Controller/API reads PostgreSQL, validates and authorizes requests,
  maps business actions to board-specific operations, and invokes the parser.
- The parser owns serial links and writes parsed data as specified by PAR.
- Neither clients nor the Controller/API access parser serial ports directly.

The Controller/API must not bind to a LAN interface. The website server is the
only client-facing service in the initial deployment.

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
records sensor and diagnostic data and notifies the Controller/API after
committed writes. Configuration-changing requests must make the database
result and board synchronization status separately visible.

Soft delete is the only application delete operation. Deleted resources leave
active configuration and views but retain rows and history. Restore is
rejected if required hardware conflicts with an active resource; otherwise its
configuration is sent to the board and any synchronization failure remains
visible.

The exact transaction/outbox approach for coordinating saved configuration,
board commands, and notifications is unresolved. The design must not present a
partial operation as entirely successful.

## Live refresh

The parser sends internal change, alert, and status events to the
Controller/API. After a successful write, the Controller/API maps the changed
resource to every relevant broad and narrow topic and relays refresh-only
signals through the website server to authorized subscribers. Client payloads
do not carry authoritative readings; clients re-fetch via normal routes.

Subscriptions are authorized when created and must be ended or re-evaluated
when permissions change. On reconnect, clients re-fetch current state rather
than depending on replay of missed signals.

Final topic names, event-to-topic mapping, WebSocket ownership details, and
coalescing are still open.

## Alerts and mobile notifications

Persist alerts independently from notification delivery. Connected clients
receive authorized alert refresh signals. A mobile notification is a separate
delivery path and follows all three constraints:

1. Only categories designated important may be delivered while the app is
   backgrounded or closed.
2. The account's per-category preference and all-notifications switch suppress
   delivery when disabled, without removing alerts from history.
3. Android force-stop behavior must not be bypassed by scheduled work or a
   self-restarting background service.

Notification delivery mechanism and offline/remote behavior are unresolved.
The current deployment remains local-network-first with no cloud dependency
unless separately approved.

## Failure handling and observability

Return explicit, non-secret errors for validation, permission, database,
parser, board, and board-reported failures. Keep internal diagnostics detailed
enough for operators without exposing credentials or sensitive internals to
clients. A database outage must deny permission-sensitive operations when
authorization cannot be verified.

The service should keep unrelated requests and boards progressing when one
board is slow. Limits for request concurrency, WebSocket clients, pools, and
timeouts remain deployment decisions.

## Unresolved design decisions

- Authentication/session mechanism and trusted identity propagation.
- Per-feature permission matrix and subscription revocation behavior.
- Route and payload contracts, API versioning, and history limits.
- Command confirmation, reply correlation, timeout, ordering, and safe retry
  rules.
- Parser notification endpoint and event schema.
- Topic names, authorization model, relay placement, and WebSocket fallback.
- Alert taxonomy, important categories, background delivery mechanism, delay,
  and whether alerts should work away from the LAN.
- Database transaction strategy for persisted configuration and board sync.
- Deployment limits, startup dependencies, and listener verification.

## Requirement traceability

Primary coverage: API-001–API-030. Board protocol operations are defined by
[GreenhouseCommands.md](../GreenhouseCommands.md); client screen behavior is
specified in the website and mobile requirement documents.
