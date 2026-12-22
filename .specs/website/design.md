# Website Design

Status: Draft for review. This design translates the
[Website Requirements](requirements.md) into a page and service structure.
It is not approval of implementation details that remain unresolved.

## Application boundary

The website is a Next.js App Router application using React, TypeScript, and
Tailwind CSS. Its server-side routes are the client-facing gateway for both
browser pages and the future Android app.

```text
Browser -> Next.js page/server routes -> localhost Controller/API
Android ---------------------------> Next.js client-facing routes
```

The website server does not connect directly to PostgreSQL or the parser.
All protected reads and mutations pass through the Controller/API, which
enforces authorization. The browser never treats a WebSocket refresh signal
as data; it re-fetches through the normal server routes.

## Rendering and authorization

Server-render or load the minimum data needed for each authorized page through
the website server. Determine permissions using trusted server-side identity
and Controller/API authorization. Omit unauthorized navigation, content, and
controls from the response; never rely on hidden or disabled UI for security.
Direct page, route, action, and topic access must still be rejected server-side.

Sign-in and session behavior depends on the still-open authentication decision.
Signing out invalidates the session and closes that browser tab's live
connection/subscriptions.

## Navigation and page composition

The pages are separate feature areas rather than one combined plants page:

- **Dashboard:** current temperature and humidity prominently above their
  respective charts; day/night summaries, sun times, and attention summary.
- **Plants:** active plants only, with each item opening a separate detail page.
- **Plant history:** all plants, including soft-deleted plants, with filters
  and restore actions for authorized users.
- **Plant detail:** readings, moisture target, state, assignments, history, and
  authorized edits; deleted plants show history and restore rather than active
  controls.
- **Environment:** zone readings, equipment and window state, controls, and
  independent manual/automatic temperature, humidity, and lighting schedules.
- **History:** type/resource/time filters, charts, and tables with held values
  between changes and gaps during disconnects.
- **Alerts:** open alerts and history, acknowledgement, board-error clearing,
  and authorized alarm management.
- **Developer diagnostics and administration:** separate restricted areas for
  board troubleshooting, registry, hardware, calibration, users, and settings.

Exact navigation labels, grouping, and mobile-versus-desktop layout remain
open. The user-facing pages must work at phone and computer widths.

## Live refresh lifecycle

Reuse one WebSocket per browser tab. The active page owns a set of subscriptions
matching exactly what it displays. List pages subscribe broadly and detail
pages narrowly; the alerts topic is shared across pages.

On route transition, remove the old page's subscriptions and add the new
page's. On socket reconnect, re-subscribe and fetch current data. Coalesce
near-simultaneous invalidation signals for the same view to avoid redundant
fetches. The socket relays Controller/API topics and must never bypass normal
authorization or data routes.

Topic names, permission revocation behavior for existing sockets, and event
mapping are open decisions shared with API design.

## Data presentation and actions

Show last-updated timestamps and distinguish connected/live readings from stale
values. Display service unavailability and failed loads explicitly, not as
empty data. Action feedback distinguishes validation rejection, transmission,
board confirmation, board error, no reply, and partial database/board failure.

Mutations that affect both persisted configuration and a board explain which
part succeeded. Destructive actions require confirmation. Every delete is a
soft delete; restore reuses retained history and rejects a conflicting
hardware assignment.

Dashboard day/night calculations use stored sun times and label the
06:00–18:00 fallback when a day's sun times are absent. Sun-time displays link
to sunrise-sunset.org. Current values remain independent of the selected
historical week.

## Responsive and accessible behavior

Use responsive layouts rather than a separate web application for phones.
On narrow screens, prioritize current conditions, status, and primary actions;
present broad tables as stacked records or contained horizontal charts. Follow
system light/dark appearance. Exact breakpoints and accessibility acceptance
details should be settled during visual design, while preserving the explicit
requirements.

## Unresolved design decisions

- Topic names and the mapping of persisted changes to broad/narrow topics.
- Authentication and session method.
- Regular-user page/action permissions.
- Alert categories, alarm rule behavior, and whether website alerts notify
  outside the app.
- Longest history range and export behavior.
- Temperature/light units, plant image upload/storage, and dashboard treatment
  of multiple zones.
- Final navigation labels and placement of restricted pages.

## Requirement traceability

Primary coverage: WEB-001–WEB-092. Android-native screen design belongs to
[Mobile Design](../mobile/design.md); shared data/actions remain governed by
the Controller/API.
