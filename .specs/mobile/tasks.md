# Mobile App Tasks

Implements [requirements.md](requirements.md) and [design.md](design.md) in
`ezgreen-mobile`: a React Native app built with Expo for Android that uses
only the website server's client-facing routes and live connection.

Backend support for explicitly configured watering and tank hardware is in
scope, but mobile controls for populating those settings are not yet in scope.
Soil-moisture monitoring remains in scope.

## How to use this list

- `[ ]` to do, `[x]` done, `[B]` blocked on a decision listed under
  "Blocked decisions".
- Internal technical shapes (screen structure, state handling, coalescing
  window) are decided inside the task that needs them and written into
  [design.md](design.md) before the task is marked done.
- Folders ending in `-old` are reference only and are never changed or used.
- Unit tests use Jest with `jest-expo` and React Native Testing Library;
  end-to-end tests use Maestro on an Android emulator or phone.

Depends on [website tasks](../website/tasks.md) WT-004 (client-facing routes)
and WT-005 (live connection), which depend on the
[Controller/API tasks](../controller-api/tasks.md). End-to-end tests also
need [parser tasks](../parser/tasks.md) PT-020 and PT-041.

## 1. Setup

- [ ] **MT-001 Project.** Create the Expo app in `ezgreen-mobile` with
  TypeScript, Expo Router, ESLint, `start`, `android`, `typecheck`, `lint`,
  and `test` scripts, and a README.
- [ ] **MT-002 Unit test tools.** Jest with `jest-expo` and React Native
  Testing Library.
- [ ] **MT-003 Server address.** A setting for the website server address
  on the local network, stored on the phone. The final way to find or
  configure the server remains to be decided.
- [ ] **MT-004 API client.** Calls the website server's client-facing
  routes with the session, and turns results and errors into the same
  result kinds as the website (MOB-001, MOB-022). Convert displayed local
  schedule inputs to UTC and returned UTC times to local display (MOB-004).
- [ ] **MT-005 Live connection.** One WebSocket while the app is in the
  foreground and the screen is on; visible screen's topics plus alerts;
  release on background or screen off; re-subscribe and one catch-up fetch
  on return; signals for the same screen close together combined into one
  fetch; no polling while connected; keepalive interval configurable until
  measured (MOB-020, MOB-021, MOB-023).
- [ ] **MT-006 Keepalive measurement.** Measure on a real Android phone on
  the greenhouse Wi-Fi and set the keepalive interval (MOB-023). Record the
  result in [design.md](design.md).
- [ ] **MT-038 Local time conversion.** Test UTC timestamp display and
  local schedule input conversion across offsets and daylight-saving
  transitions, matching the website (MOB-004).

## 2. Sign-in and navigation

- [ ] **MT-010 Sign-in.** Google sign-in for approved accounts, session
  storage, and sign-out that closes subscriptions and clears protected data
  (MOB-002). Server discovery and the secure mobile sign-in/session flow
  remain to be designed.
- [ ] **MT-015 Emergency sign-in.** Keep valid sessions usable during internet
  outages and support a pre-enrolled application passkey on the trusted local
  network (MOB-002). Test Android with internet disconnected and enforce the
  same account and role checks as normal sign-in.
- [ ] **MT-011 E2E-only sign-in.** Uses the website's E2E-only sign-in
  (WT-011). Only included in builds made for the e2e environment.
- [ ] **MT-012 Side menu.** Hamburger button in each screen's top bar; side
  menu with only allowed screens, current screen marked, and sign-out;
  fully hidden when closed; closes on selection, outside tap, swipe, Back,
  or hamburger; alert indicator stays in the top bar (MOB-042). Uses the
  screen names from the requirements; final labels are MT-014.
- [ ] **MT-013 Shared pieces.** Light and dark appearance and text scaling;
  48 × 48 dp touch targets and TalkBack labels; status not shown by color
  alone; connection and stale banners; disabled and no-board markers;
  action result display; confirmation dialog; sun-times attribution
  (MOB-021, MOB-022, MOB-040, MOB-041).
- [B] **MT-014 Final side-menu labels.** Final screen labels, icons, and
  grouping, matching WT-015. Blocked on the "Navigation" decision.

## 3. Screens

Each screen follows its requirement and user-actions table and has the same
effects as the matching website page.

- [ ] **MT-020 Dashboard.** Current values above charts; swipeable chart
  history with Previous/Next fallback that does not block vertical
  scrolling; sun times; attention summary (MOB-010). Implement initially for one zone;
  several zones are MT-037.
- [ ] **MT-021 Plants and Add plant.** Cards, open detail, remove with
  confirmation, Add plant screen (MOB-011).
- [ ] **MT-022 Plant history.** Filters and restore with the hardware
  conflict rules (MOB-012).
- [ ] **MT-023 Plant detail.** Details, chart, daily summary, flags, rename,
  range, watering, sensor add, change, and remove, clear error, delete,
  deleted-plant view (MOB-013).
- [B] **MT-024 Plant pictures.** Take a photo or pick one from the phone and
  upload it (MOB-013). The camera and gallery picker can be built now; the
  upload is blocked on the "Plant images" decision.
- [ ] **MT-025 Environment.** Zones, equipment, schedules, windows,
  all-windows switch, return-to-automatic setting, alarms with add, edit,
  enable, disable, and delete, and developer-only Add device (MOB-014).
- [ ] **MT-026 History.** Live rolling week, filters, charts, stacked tables,
  held values and gaps; link to Full History (MOB-015).
- [ ] **MT-027 ADMIN diagnostics.** Board states, connection events,
  and unparsed lines (MOB-016).
- [ ] **MT-028 Devices and Config.** Collapsible categories, Add device,
  Config with save, Test, enable, disable, remove, calibration, last
  reading, and error history; disabled indicator on every screen; show the
  same default-configuration indicator as the website
  (MOB-017).
- [ ] **MT-029 Users.** User and role management (MOB-017, WEB-091).
- [ ] **MT-035 Full History.** Separate screen for any stored period; load once
  onto the device, retain the snapshot across local pagination, filters, and
  reconnects, and discard it on navigation. No history subscription or export;
  report incomplete or failed downloads and reopening reloads it (MOB-018,
  WT-034).
- [ ] **MT-036 Temperature unit.** Same choice and conversions as WT-035,
  using the unit saved with the account (MOB-043).
- [ ] **MT-037 Several zones on the dashboard.** Same as WT-036, laid out
  for phone width, with separately labelled lines and collapsible history.

## 4. Alerts and notifications

- [ ] **MT-030 Alerts screen.** Global indicator, open alerts and history,
  acknowledge, clear board error (MOB-030, MOB-031).
- [ ] **MT-031 Notification settings.** Per-category and closed-app switches
  and the all-off switch stored on the server; only categories the user may see;
  shows when Android settings have turned a category or all notifications
  off and how to turn them back on (MOB-033).
- [ ] **MT-032 Foreground notifications.** While the app is open, show a
  notification for a new alert only if its category and the all-off switch
  allow it; one Android notification channel per category (MOB-030,
  MOB-033).
- [ ] **MT-033 Alert categories.** Implement category and closed-app
  preferences for plants, temperature, windows, custom alarms, and reading
  errors; individual alert mapping remains.
- [ ] **MT-034 Background delivery.** When the app is listening, allow
  user-selected categories while closed, respecting device settings and
  force-stop behavior. Do not promise delivery while it is not listening;
  open notification links only after sign-in and permission checks (MOB-032).

## 5. Build and distribution

- [B] **MT-040 Android build.** Release build and install steps. Blocked on
  the "Android versions and distribution" decision. A development build for
  testing can be made meanwhile.

## 6. Unit tests (Jest)

- [ ] **MT-050** Live connection: releases on background and screen off,
  re-subscribes and fetches once on return, combines close signals into one
  fetch, does not poll while connected.
- [ ] **MT-051** Commands are never queued by the phone offline or silently
  resent after reconnecting; server-side database-recovery actions are shown
  as pending, and each result kind is shown correctly.
- [ ] **MT-052** Notification rules: a turned-off category or the all-off
  switch never shows a notification, with the app open or closed.
- [ ] **MT-053** Side menu: only allowed screens, current screen marked,
  each closing method works.
- [ ] **MT-054** Sign-out clears protected data and subscriptions.
- [ ] **MT-055** Temperature conversion gives the same results as WT-056.

## 7. End-to-end tests (Maestro)

Run against the same full stack as the website E2E tests (WT-060): parser
with simulated boards, Controller/API, and website server on `ezgreen_e2e`,
with the app built for the e2e environment.

- [ ] **MT-060 E2E harness.** Start the stack with the website harness,
  install the e2e build on an emulator pointed at it, run Maestro flows, and
  stop everything.
- [ ] **MT-061** Side menu navigation and a regular user not seeing
  ADMIN screens.
- [ ] **MT-062** Dashboard chart swipe and buttons.
- [ ] **MT-063** Plants: add, open, rename, range, watering, sensor change
  and remove, clear error, delete, and restore.
- [ ] **MT-064** Environment: window open and close switch to manual, all
  windows, alarms add, edit, disable, and delete.
- [ ] **MT-065** Alerts: an out-of-range simulated reading appears on the
  Alerts screen without reloading; acknowledge; a turned-off category
  shows no notification but is listed.
- [ ] **MT-066** Devices and Config: add, test, disable a board and see the
  disabled indicator on Plants, remove a board.
- [ ] **MT-067** Connection: turning off networking shows the disconnected
  state, and data catches up after it returns.
- [ ] **MT-068** History: live rolling week and unrestricted Full History,
  whose snapshot remains unchanged until reopened.

## Blocked decisions

| Decision | Blocks |
| --- | --- |
| Server discovery | Final form of MT-003; required by MT-010 |
| Plant images | Upload in MT-024 |
| Android versions and distribution | MT-040 |
| Navigation labels, icons, and grouping | MT-014 |
