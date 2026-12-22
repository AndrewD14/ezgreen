# Mobile App Design

Status: Draft for review. This design is based on the
[Mobile App Requirements](requirements.md); unresolved delivery and platform
choices are not treated as approved.

## Application shape and trust boundary

The proposed client is a React Native application written in TypeScript,
initially for Android. It uses native mobile navigation, controls, and
notifications; it is not a WebView around the Next.js site.

```text
React Native Android app
   | HTTPS/API requests and foreground live refresh
   v
Next.js client-facing routes on the greenhouse server
   |
   v
localhost Controller/API -> PostgreSQL and parser
```

The app never connects directly to PostgreSQL, the parser, or the loopback-only
Controller/API. It shares business behavior and authorized data with the
website through the same server-side routes, but uses layouts suited to a
phone. Framework-independent TypeScript types and API client logic may be
shared if that can be done without coupling the native UI to web components.

## Navigation and screens

Use a persistent, thumb-reachable primary navigation for high-frequency areas
such as Dashboard, Plants, Environment, and Alerts; place History, Plant
history, Developer diagnostics, and Administration in appropriate secondary
navigation according to role. Exact labels and navigation placement remain
open.

Screen behavior mirrors authorized website features:

- Dashboard: prominent current temperature/humidity, history charts, sun times,
  and attention summary.
- Plants and Plant history: distinct active and historical lists, with a
  separate plant detail screen.
- Environment: zone/window state and authorized controls/settings.
- History: mobile-friendly filters, chart, and record layouts.
- Alerts: open alerts and history; acknowledge and clear actions when
  authorized.
- Developer and administration screens: available only to authorized users.

Use stacked cards/rows for wide tables, compact but readable charts, clear
loading/error/stale states, and explicit confirmation for destructive actions.
System text scaling, TalkBack labels, light/dark themes, and minimum touch
targets are part of the design, not optional polish.

## Session, API, and local state

Keep the authenticated session in platform-appropriate secure storage; exact
session technology awaits the shared authentication decision. Attach identity
only through the server-recognized session, never a client-supplied user ID or
role.

Cache only what improves screen continuity and responsiveness. Cached readings
must carry timestamps and must be marked stale when disconnected. On sign-out,
clear user-specific data, pending screen state, and subscriptions. Never queue
control actions for later transmission.

## Foreground live refresh and battery

While foregrounded, reuse a single WebSocket connection to the website server.
The current screen subscribes only to its displayed data plus alerts. Signals
invalidate cached screen data and trigger normal route fetches; short bursts
for one view are coalesced. Avoid periodic polling while the socket works.
Choose heartbeat behavior and interval from Android device measurements.

On screen-off/background, release the foreground socket and page subscriptions.
On return or reconnect, restore subscriptions and fetch visible data and
alerts. Show stale values and lost connectivity explicitly. This lifecycle
keeps live refresh out of a permanent background service.

## Alerts and notification preferences

The Alerts screen and history are the durable in-app source of truth. A user
preference suppresses popups, banners, sounds, and vibration for a disabled
category whether the app is open or closed. A global mute suppresses all
notifications, including important errors. Suppression never deletes or hides
the alert from the Alerts screen/history.

When notifications are enabled:

- Error categories designated important can be delivered while the app is
  backgrounded or normally closed, using a separate background delivery
  mechanism.
- Informational notifications are foreground-only.
- Per-account category preferences and the all-notifications switch apply on
  all phones signed into that account.
- Android notification channels expose category controls. The app reads
  platform-level channel/permission state and explains when Android settings
  block a category.
- Notification taps navigate to the corresponding alert only after a valid
  session and current authorization are checked.

After Android force stop, no app-owned service or scheduled task runs and no
notification is expected until the user opens the app again. On the next open,
the app fetches missed alerts from server history.

The background delivery technology is unresolved. Firebase Cloud Messaging
uses Google's cloud and conflicts with the no-cloud constraint; self-hosted
push requires a reachable server and additional phone/server setup; a
permanent app-owned socket is not recommended; periodic WorkManager checks
trade latency for lower activity. The final choice depends on whether alerts
must work off the greenhouse LAN and the acceptable delay.

## Unresolved design decisions

- Android minimum version and app installation/update method.
- How users configure/discover the greenhouse server and sign in.
- Complete alert taxonomy and which categories count as important.
- Background delivery mechanism, off-LAN behavior, and latency target.
- Exact notification preferences UI and category definitions; alert count/
  indicator behavior for disabled categories also needs confirmation.
- Final navigation structure and regular-user capability matrix.

## Requirement traceability

Primary coverage: MOB-001–MOB-041. Website feature behavior is specified in
[Website Requirements](../website/requirements.md); shared routes,
authorization, and notification preferences are specified in
[Controller/API Requirements](../controller-api/requirements.md).
