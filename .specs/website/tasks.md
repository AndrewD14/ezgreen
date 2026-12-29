# Website Tasks

Implements [requirements.md](requirements.md) and [design.md](design.md) in
`ezgreen-web`: a Next.js (App Router), React, TypeScript, and Tailwind CSS
site whose server talks only to the Controller/API.

Backend support for explicitly configured watering and tank hardware is in
scope, but website controls for populating those settings are not yet in scope.
Soil-moisture monitoring remains in scope.

## How to use this list

- `[ ]` to do, `[x]` done, `[B]` blocked on a decision listed under
  "Blocked decisions".
- Internal technical shapes (route paths, payloads, component structure) are
  decided inside the task that needs them and written into
  [design.md](design.md) before the task is marked done.
- Folders ending in `-old` (`ezgreen-web-old`, `testsite-old`) are reference
  only. Do not copy their direct database access, server-sent events, or
  page refresh timers (see "Reference material" in the requirements).
- Unit tests use Vitest with React Testing Library; end-to-end tests use
  Playwright.

Depends on the [Controller/API tasks](../controller-api/tasks.md) for every
read and action, and on [parser tasks](../parser/tasks.md) PT-020 and PT-041
for end-to-end tests.

## 1. Setup

- [ ] **WT-001 Project.** Create the Next.js app in `ezgreen-web` with
  TypeScript, Tailwind CSS, ESLint, `build`, `start`, `dev`, `typecheck`,
  `lint`, and `test` scripts, a README, and `.env.example` (Controller/API
  URL and shared secret, port) (WEB-001).
- [ ] **WT-002 Test tools.** Add Vitest with React Testing Library, and
  Playwright with phone and computer projects in light and dark appearance.
- [ ] **WT-003 Controller/API client.** Server-only module that calls the
  Controller/API over localhost with the shared secret and the signed-in
  user's internal ID, and turns its result and error shapes into
  page-friendly results. Nothing in the browser bundle can reach it
  (WEB-003, API-021).
- [ ] **WT-004 Client-facing routes.** JSON routes on the website server for
  every read and action, used by the browser and by the mobile app
  (MOB-001, API-003). Each route checks the session and forwards to the
  Controller/API. Record the route list in [design.md](design.md).
- [ ] **WT-005 Live connection.** A custom Node server around Next.js that
  accepts browser and app WebSocket connections, checks the session, and
  relays subscribe, unsubscribe, and refresh signals to and from the
  Controller/API (WEB-004).
- [ ] **WT-006 Live refresh hook.** One connection per tab shared by all
  pages; a hook that subscribes a page to its topics, re-fetches on a
  signal, unsubscribes on leaving, and re-subscribes and re-fetches after
  reconnecting (WEB-010, "Page topics").

## 2. Sign-in and layout

- [ ] **WT-010 Sign-in.** Plan to use Better Auth and its Google provider for approved
  accounts, sessions, and sign-out (WEB-090, WEB-092). Work out initial
  ADMIN bootstrap, onboarding, and local-network
  HTTPS. Configure the Google OAuth client and authentication secrets without
  committing credentials. Verify Better Auth's storage integration while
  keeping account data behind the Controller/API.
- [ ] **WT-017 Local recovery account.** Provide a special username/password
  account usable only on the trusted LAN, independently of Google and internet
  availability. It may add users and set other users' roles, but has no general
  ADMIN or USER access and cannot disable or remove users (WEB-093). Coordinate
  secure provisioning, network-boundary checks, sessions, and Controller
  authorization; do not treat loopback access by the website as proof that its
  client is local.
- [ ] **WT-016 Emergency sign-in.** Continue valid sessions without internet
  and support separately pre-enrolled per-user emergency passkeys from the
  trusted local network when internet is unavailable (WEB-090). Use a
  production-suitable passkey integration, secure origin and outage checks;
  test actual offline sign-in and rejected remote, disabled, and unapproved
  access. Evaluate Better Auth's passkey plugin against these requirements.
- [ ] **WT-011 E2E-only sign-in.** A test-only sign-in that creates a
  session for a seeded user. It only works when the website runs in the
  e2e environment and is absent from production builds.
- [ ] **WT-012 Navbar and layout.** Shared signed-in layout with the navbar:
  pages the user may open only, current page highlighted, alert indicator,
  sign-out, top bar on computer widths, menu button on phone widths that
  closes on selection, outside click, or Escape (WEB-016, WEB-015). Uses
  the page names from the requirements; final labels are WT-015.
- [ ] **WT-013 Light and dark appearance.** Follow the device setting
  (WEB-008).
- [ ] **WT-014 Shared pieces.** Status banners for lost live connection and
  unavailable services (WEB-011); last-updated, not-live, disabled, and
  no-board markers (WEB-012, WEB-089); action result display for rejected,
  pending recovery, sent, confirmed, board error, no reply, and partial failure (WEB-013);
  confirmation dialog (WEB-014); sun-times attribution (WEB-007); loading
  and error states.
- [B] **WT-015 Final navbar labels.** Final page labels, icons, and
  grouping. Blocked on the "Navigation" decision.

## 3. Pages

Each page follows its requirement section and user-actions table, subscribes
to its topics from "Page topics", and shows controls only to users allowed
to use them (WEB-015).

- [ ] **WT-020 Dashboard.** Current temperature and humidity above their
  charts; 30 days of day and night averages in seven-day windows with
  chart scrolling (Previous/Next buttons if scrolling is not practical);
  fallback days marked; today's sun times and the current time; attention
  summary (WEB-020–023). Implement initially for one zone; several zones are
  WT-036.
- [ ] **WT-021 Plants.** Cards with picture, name, assigned sensor and board,
  moisture, last updated, and flags; title or picture opens Plant detail;
  Remove with confirmation; Add opens Add plant (WEB-030, WEB-031, WEB-039).
- [ ] **WT-037 Local time display and UTC inputs.** Convert returned UTC
  timestamps to the user's local display and convert schedule inputs to UTC;
  test offsets and daylight-saving transitions (WEB-018).
- [ ] **WT-022 Add plant.** Choose a free calibrated sensor and set range,
  valve, pump, pot size, and plant type (WEB-032).
- [ ] **WT-023 Plant history.** All plants with active, deleted, and all
  filters; restore with an available sensor or without one (WEB-033, WEB-034).
- [ ] **WT-024 Plant detail.** Picture, details, 30-day chart with the range
  shown, daily summary, flags; rename, moisture range, watering on/off,
  add, change, and remove sensor, clear error, delete; deleted-plant view
  with restore (WEB-035–038).
- [B] **WT-025 Plant pictures.** Add and change picture (WEB-037). Blocked on
  the "Plant images" decision. The Plant detail and Plants pages show a
  placeholder until done.
- [ ] **WT-026 Environment.** Zones with measurements and equipment; manual
  control and automatic flags; zone settings; adding and removing zones and
  equipment; per-schedule automatic or manual times; windows with open,
  close, stop, per-window and all-windows automatic/manual, and open and
  close temperatures; return-to-automatic setting; alarms with create,
  edit, enable, disable, and delete; developer-only Add device
  (WEB-040–049).
- [ ] **WT-027 History.** Live rolling last seven days, data type and zone,
  plant, or device filter; held values and disconnection gaps; link to Full
  History (WEB-050, WEB-051).
- [ ] **WT-028 Alerts.** Global indicator and alerts page with open alerts,
  alarm details, acknowledge, clear board error, and alert history
  (WEB-060–063).
- [ ] **WT-029 ADMIN diagnostics.** Board states, latest messages,
  database link, connection events, and unparsed lines filterable by board
  (WEB-070, WEB-071).
- [ ] **WT-030 Devices.** Collapsible categories for boards and each device
  type with counts, entry details and markers, Add device, entries open
  Config (WEB-084). Show an indicator when an environmental board is using
  its default configuration, clearing when it reports `cfgok`.
- [ ] **WT-031 Config.** Add or edit boards and devices with only the inputs
  for the chosen type; Test (with the reasons it is not offered); last
  reading; board connection and latest messages; enable, disable, and
  remove; calibration; board-wide settings; error history table
  (WEB-072–074, WEB-080–083, WEB-085–089).
- [ ] **WT-032 Users.** Create, disable, and remove users and set roles
  (WEB-091).
- [ ] **WT-033 Notification settings.** Per-category preferences and the
  all-off switch for the signed-in user, shared with the mobile app
  (API-030).
- [ ] **WT-034 Full History.** Separate page for any stored time range, with
  the same filters, charts, and tables. Fetch retained history once into page
  state, derive filtered views with `useMemo`, and paginate locally; discard on
  navigation. Do not subscribe to history updates or offer export. Report
  loading and transfer failures, including a missing end marker; forward the
  controller stream without buffering it on the website server. Reopening
  loads a new snapshot (WEB-052, CT-037).
- [ ] **WT-035 Temperature unit.** °F or °C choice in the user's settings
  (CT-038); one shared formatting module converts every displayed
  temperature and converts entered temperatures and differentials back to
  °F before sending (WEB-017).
- [ ] **WT-036 Several zones on the dashboard.** Show each zone separately,
  with correctly named lines in the grid/chart and expandable/collapsible
  history sections (CT-039).

## 4. Deployment

- [ ] **WT-040 Linux service.** Production build, systemd unit started
  after the Controller/API, and local-network access only (WEB-002).

## 5. Unit tests

- [ ] **WT-050** Live refresh hook: subscribes on open, re-fetches on its
  topic only, unsubscribes on leave, re-subscribes after reconnect.
- [ ] **WT-051** Action result display shows each result kind, and never
  shows "done" for written, no reply, or partial failure.
- [ ] **WT-052** Navbar: lists only allowed pages, highlights the current
  page, opens and closes on phone widths.
- [ ] **WT-053** Form validation before sending: moisture range, window
  temperatures, heating and cooling set points, empty names, duplicate
  ports and board IDs.
- [ ] **WT-054** Dashboard week navigation stays within 30 days and leaves
  the current values unchanged.
- [ ] **WT-055** Client-facing routes reject requests without a session and
  never accept a user ID or role from the client.
- [ ] **WT-056** Temperature conversion: 68 °F shows as 20 °C; 30 °C entered
  is sent as 86 °F; a 5 °C differential is sent as 9 °F (no 32° offset);
  converting to °C and back returns the original °F value; humidity,
  moisture, and lux are never converted.

## 6. End-to-end tests (Playwright)

Run the full stack — parser with simulated boards (PT-041), Controller/API,
and website — against the `ezgreen_e2e` database, reset before each run
(PT-020), signed in with the E2E-only sign-in (WT-011). Every test runs on
phone and computer sizes in light and dark appearance.

- [ ] **WT-060 E2E harness.** One command that resets `ezgreen_e2e`, starts
  the simulator, parser, Controller/API, and website with `.env.e2e`, waits
  until they are ready, runs Playwright, and stops everything.
- [ ] **WT-061** Navigation and permissions: navbar on every page; a regular
  user does not see or reach developer pages or controls.
- [ ] **WT-062** Dashboard: current values, history navigation, attention
  summary after a simulated error and disconnect.
- [ ] **WT-063** Plants: add, open detail, rename, range, watering, change
  and remove sensor, clear error, remove, and restore, checking the
  commands the simulated board received.
- [ ] **WT-064** Environment: window open and close switch to manual first;
  all-windows automatic; schedules automatic and manual; zone settings
  validation; return to automatic at the day/night change.
- [ ] **WT-065** Alarms and alerts: an out-of-range simulated reading opens
  an alert live on another open page; returning in range closes it;
  acknowledge and clear error.
- [ ] **WT-066** Live refresh: a plant change refreshes the plant list and
  that plant only; leaving a page stops its updates; a dropped connection
  is shown and the page catches up after reconnecting; stopping the
  Controller/API shows the unavailable banner.
- [ ] **WT-067** Devices and Config: add a device, test a sensor, test an
  assigned moisture sensor, calibrate, disable and enable a device and a
  board (disabled indicators on other pages), remove a board (devices show
  "no board" and are not sent at the next initialization), error history.
- [ ] **WT-068** ADMIN diagnostics: connection events and unparsed lines
  from a simulated garbled line.
- [ ] **WT-069** History: live rolling week, held values and disconnection gaps;
  Full History: unrestricted dates and a stable snapshot until reopened.

## Blocked decisions

| Decision | Blocks |
| --- | --- |
| Plant images | WT-025 |
| Navigation labels, icons, and grouping | WT-015 |
