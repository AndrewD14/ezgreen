# Website Tasks

Implement [requirements.md](requirements.md) and [design.md](design.md) in
`ezgreen-web` with Next.js, React, TypeScript, and Tailwind CSS. The website
server talks to the Controller; browser and mobile clients use website routes.

Tasks are complete when website behavior works with mocks or the local
Controller API. Physical, deployment, and full-stack checks are in the
[integration checklist](../integration-checklist.md); `-old` directories
are reference only. Watering and tank setup controls are not yet in scope.

## Milestone 1: Core plumbing and identity

- [ ] **WT-001 Project.** Create the Next.js app with TypeScript, Tailwind, ESLint, development, build, start, typecheck, lint, and test scripts, a README, and an `.env.example` (WEB-001).
- [ ] **WT-002 Test tools.** Configure Vitest with React Testing Library and Playwright for high-value checks on phone and computer sizes in light and dark appearance.
- [ ] **WT-003 Controller client.** Provide a server-only Controller client using the shared secret and signed-in internal user ID, with page-friendly result and error handling (WEB-003, API-021).
- [ ] **WT-004 Client-facing routes.** Create session-checked JSON routes for browser and mobile reads and actions and document them in [design.md](design.md) (MOB-001, API-003).
- [ ] **WT-010 Sign-in.** Implement approved Google sign-in with Better Auth, sessions, sign-out, ADMIN bootstrap, onboarding, and local-network HTTPS; verify its storage integration while keeping account data behind the Controller and secrets out of source control (WEB-090, WEB-092).
- [ ] **WT-011 E2E-only sign-in.** Provide a seeded-user sign-in only in the E2E environment, absent from production builds.
- [ ] **WT-012 Navbar and layout.** Show only permitted pages, current-page and alert indicators, sign-out, and responsive navigation with the documented closing behavior (WEB-015, WEB-016).
- [ ] **WT-013 Appearance.** Follow the device's light or dark setting (WEB-008).
- [ ] **WT-014 Shared pieces.** Provide connection and unavailable-service banners, data and device markers, accurate action results, confirmation dialogs, sun-time attribution, and loading/error states (WEB-007, WEB-011–014, WEB-089).
- [ ] **WT-037 Local time.** Convert returned UTC timestamps to device-local display and local schedule inputs back to UTC, including offsets and daylight-saving transitions (WEB-018).

## Milestone 2: Primary pages

Each page follows its requirements and allowed actions, with controls shown
only to permitted users.

- [ ] **WT-020 Dashboard.** Show current values, 30 days of day/night averages in seven-day windows, fallback markers, sun times, current time, and attention summary for one zone (WEB-020–023).
- [ ] **WT-021 Plants.** Show plant cards with pictures, assignments, moisture, timestamps, and flags; provide detail, confirmed removal, and add navigation (WEB-030, WEB-031, WEB-039).
- [ ] **WT-022 Add plant.** Select a free calibrated sensor and configure range, valve, pump, pot size, and plant type (WEB-032).
- [ ] **WT-023 Plant history.** Filter active and deleted plants and restore with an available sensor or without one (WEB-033, WEB-034).
- [ ] **WT-024 Plant detail.** Show details, 30-day chart, summary, flags, and deleted-plant view; support rename, range, watering, sensor changes, error clearing, deletion, and restore (WEB-035–038).
- [ ] **WT-026 Environment.** Implement zone and equipment management, manual and automatic controls and schedules, window movement and temperatures, per-window/all-window modes, return-to-automatic, alarms, and developer-only device creation (WEB-040–049).
- [ ] **WT-027 History.** Show the rolling seven days with data and entity filters, held values, disconnection gaps, and a Full History link (WEB-050, WEB-051).
- [ ] **WT-028 Alerts.** Provide the global indicator, open alerts, alarm details, acknowledge, board-error clearing, and alert history (WEB-060–063).
- [ ] **WT-029 ADMIN diagnostics.** Show board states, recent messages, database link, connection events, and unparsed lines filterable by board (WEB-070, WEB-071).
- [ ] **WT-030 Devices.** Show collapsible board and device categories, counts, details, status markers, Add device, and Config links; indicate default environmental configuration until `cfgok` (WEB-084).
- [ ] **WT-031 Config.** Add and edit boards and devices with type-specific inputs, test availability, readings, connection status, enable/disable/remove, calibration, board settings, and error history (WEB-072–074, WEB-080–083, WEB-085–089).
- [ ] **WT-032 Users.** Create, disable, and remove users and set roles (WEB-091).
- [ ] **WT-033 Notification settings.** Provide per-category preferences and an all-off switch shared with mobile (API-030).
- [ ] **WT-034 Full History.** Stream any retained range without server buffering into a page-local snapshot with local filters and pagination, no live subscription or export, and explicit transfer and missing-end-marker failures; reopening loads a new snapshot (WEB-052, CT-037).
- [ ] **WT-035 Temperature unit.** Share formatting and input conversion for the user's °F/°C preference, including differentials, while sending °F to the Controller (WEB-017, CT-038).
- [ ] **WT-036 Several dashboard zones.** Display zones separately with named chart lines and expandable history (CT-039).

## Milestone 3: Live refresh and service packaging

- [ ] **WT-005 Live connection.** Accept authenticated browser and app WebSocket connections in a custom Node server and relay subscriptions and refresh signals with the Controller (WEB-004).
- [ ] **WT-006 Live refresh hook.** Share one connection per tab, subscribe by page topic, refresh on signals, unsubscribe on exit, and resubscribe and catch up after reconnect (WEB-010).
- [ ] **WT-040 Linux service.** Provide a production build and systemd unit ordered after the Controller, with local-network access only (WEB-002).

## Blocked decisions

- [B] **WT-015 Final navbar labels.** Finalize labels, icons, and grouping after the navigation decision; use requirement names meanwhile.

## Deferred (Post-MVP)

- [ ] **WT-016 Emergency sign-in.** Support pre-enrolled per-user emergency passkeys and valid sessions during internet outages on the trusted LAN (WEB-090).
- [ ] **WT-017 Local recovery account.** Provide a securely provisioned LAN-only recovery account with limited user and role management, independent of Google and internet access (WEB-093).
- [B] **WT-025 Plant pictures.** Add or change uploaded plant pictures after the image-pipeline decision; use placeholders meanwhile (WEB-037).
- [ ] **WT-050 Live refresh unit tests.** Cover subscriptions, topic refresh, unsubscribe, and reconnect.
- [ ] **WT-051 Action result unit tests.** Cover each result without falsely presenting unconfirmed outcomes as complete.
- [ ] **WT-052 Navbar unit tests.** Cover permission filtering, current page, and responsive menu behavior.
- [ ] **WT-053 Form validation unit tests.** Cover ranges, temperatures, names, ports, and board IDs.
- [ ] **WT-054 Dashboard unit tests.** Cover seven-day navigation within the 30-day window.
- [ ] **WT-055 Client route unit tests.** Reject missing sessions and client-supplied user IDs or roles.
- [ ] **WT-056 Temperature conversion unit tests.** Cover °F/°C values, differentials, round trips, and unrelated measurements.
