# Mobile App Design

Status: Draft for review. This design is based on the
[Mobile App Requirements](requirements.md); unresolved delivery and platform
choices are not treated as approved.

Tasks: [tasks.md](tasks.md).

Soil-moisture views remain in scope. Watering automation and tank-level
controls and displays described below are deferred pending design.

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

Navigation uses a side menu (MOB-042). Each screen has a top bar with a
hamburger button, the screen title, and the alert indicator. Tapping the
hamburger slides the side menu in from the left over a dimmed screen; it
lists the screens the user may open (Dashboard, Plants, Plant history,
Environment, History, Alerts, then ADMIN screens and user management for
authorized users), marks the current screen, and ends with sign-out. Choosing
a screen, tapping the dimmed area, swiping the menu closed, or pressing Back
closes it, leaving it fully hidden. Exact labels and icons remain open.

Screen behavior mirrors authorized website features:

- Dashboard: prominent current temperature/humidity, history charts, sun times,
  and attention summary. Each chart shows seven days at a time within the
  30-day history; a horizontal swipe within the chart moves through the dates
  without interfering with vertical screen scrolling. If chart swiping is not
  practical, Previous and Next buttons move between weeks. The chart and its
  matching table always show the same dates, and the current readings above
  them are unaffected by the selected dates (MOB-010).
- Plants: active plants as cards. Tapping a card's title or picture opens the
  separate Plant detail screen. Authorized users see Add, which opens a
  separate Add plant screen, and a Remove action on each card that confirms
  first and then uses the same server removal as the website (MOB-011).
- Plant history: active and deleted plants, opening the same Plant detail
  screen.
- Plant detail: each setting (picture, name, moisture range, watering,
  sensor) is edited and saved on its own, using the same server operations,
  validation, and board commands as the website (see the website design's
  "Plant detail editing"). The picture can come from the camera or the
  phone's photos; the app asks for camera or photo access only when the user
  chooses that option. Delete and Remove sensor confirm first (MOB-013).
- Environment: zone/window state and authorized controls/settings, using the
  same server operations and board commands as the website (see the website
  design's "Environment controls"). Window Open and Close switch an
  automatic window to manual first. Alarms are listed, added, edited, enabled,
    disabled, and deleted here, with delete confirmed first. Return-to-automatic
    at the day/night change is a single switch. Add device is shown only to developers and opens the
  Config screen in add mode (MOB-014).
- History: live rolling last seven days with mobile-friendly filters, chart,
  and record layouts; opens Full History.
- Full History: any stored period, with the same displays and an opening
  snapshot loaded once onto the device and preserved across local pagination
  and filter changes, then discarded on navigation. No history subscription or
  export; the global alert indicator remains live.
- Alerts: open alerts and history; acknowledge and clear actions when
  authorized.
- Devices (ADMIN only): boards and each device type as collapsible
  sections, with Add device; tapping an entry opens Config. Config shows add
  inputs or the stored values, Test, last reading, enable/disable, remove
  (confirmed first), calibration, and an error history list, using the same
  server operations and board commands as the website (see the website
  design's "Devices and Config"). Heater setup includes stage count and
  second-stage wiring when applicable. Readings flagged disabled by the server show
  a disabled indicator on every screen (MOB-017).
- ADMIN diagnostics and user management: available only to ADMIN users.

Use stacked cards/rows for wide tables, compact but readable charts, clear
loading/error/stale states, and explicit confirmation for destructive actions.
System text scaling, TalkBack labels, light/dark themes, and minimum touch
targets are part of the design, not optional polish.

Temperatures arrive in °F and are converted for display with the same rules
as the website design's temperature formatting (MOB-043), using the unit
saved with the account; entered temperatures are converted back to °F before
sending.

## Session, API, and local state

Use Google sign-in for approved accounts. An existing valid session remains
usable during an internet outage; otherwise support the account's separately
pre-enrolled application emergency passkey from the trusted local network.
Keep the authenticated session in platform-appropriate secure storage; exact
session technology remains to be designed. Better Auth documents Expo and
passkey integration, but native Android sign-in, emergency passkeys, and the
secure session handoff still need implementation and device verification.
Verify emergency sign-in with internet disconnected. Attach identity
only through the server-recognized session, never a client-supplied user ID or
role.

Cache only what improves screen continuity and responsiveness. Cached readings
must carry timestamps and must be marked stale when disconnected. On sign-out,
clear user-specific data, pending screen state, and subscriptions. Never queue
control actions on the phone for later transmission. A server-accepted action
pending database recovery is displayed as pending until its outcome is known.

## Foreground live refresh and battery

While foregrounded, reuse a single WebSocket connection to the website server.
The current screen subscribes only to its displayed data plus alerts. Signals
invalidate cached screen data and trigger normal route fetches; short bursts
for one view are coalesced. Avoid periodic polling while the socket works.
Use `dashboard`, `plant`, `environment`, and `alert` plus narrow topics such
as `plant/{id}`. When a plant list signal identifies one plant, update that
card and retain other cached cards and screen state; re-fetch the list if the
item cannot be identified.
Choose heartbeat behavior and interval from Android device measurements.

On screen-off/background, release the foreground socket and page subscriptions.
On return or reconnect, restore subscriptions and fetch visible live data and
alerts. Full History keeps its existing snapshot rather than silently
refreshing; reopening the screen starts a new snapshot. Show stale values and
lost connectivity explicitly. This lifecycle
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
uses Google's cloud and requires a separate decision from Google sign-in; self-hosted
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
- Final side-menu labels, icons, and regular-user capability matrix.

## Requirement traceability

Primary coverage: MOB-001–MOB-043. Website feature behavior is specified in
[Website Requirements](../website/requirements.md); shared routes,
authorization, and notification preferences are specified in
[Controller/API Requirements](../controller-api/requirements.md).
