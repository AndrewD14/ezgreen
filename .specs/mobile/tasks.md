# Mobile App Tasks

Implement [requirements.md](requirements.md) and [design.md](design.md) in
`ezgreen-mobile` as an Expo React Native Android app using website client
routes and its live connection.

Tasks are complete when mobile behavior works against mocks or the local API.
Physical, deployment, and full-stack checks are in the
[integration checklist](../integration-checklist.md). Watering and tank
setup controls are not yet in scope.

## Milestone 1: Core plumbing and identity

- [ ] **MT-001 Project.** Create the Expo app with TypeScript, Expo Router, ESLint, start, Android, typecheck, lint, and test scripts, and a README.
- [ ] **MT-003 Server address.** Provide a locally stored website server address setting; decide the final discovery or configuration method.
- [ ] **MT-004 API client.** Call website routes with the session, handle the documented result kinds, display returned UTC times locally, and convert local schedule inputs to UTC (MOB-001, MOB-004, MOB-022).
- [ ] **MT-010 Sign-in.** Design and implement secure Google sign-in for approved accounts and session storage; sign-out closes subscriptions and clears protected data (MOB-002).
- [ ] **MT-011 E2E-only sign-in.** Provide a website E2E sign-in integration only in builds for the E2E environment.
- [ ] **MT-012 Side menu.** Show only permitted screens, current-screen and alert indicators, and sign-out, with the documented menu closing interactions (MOB-042).
- [ ] **MT-013 Shared pieces.** Provide accessible light/dark styling, text scaling, touch targets, connection and stale banners, device markers, accurate action results, confirmation dialogs, and sun-time attribution (MOB-021, MOB-022, MOB-040, MOB-041).
- [ ] **MT-038 Local time conversion.** Verify UTC display and local schedule input conversion across offsets and daylight-saving transitions (MOB-004).

## Milestone 2: Primary screens

Each screen follows its requirements and allowed actions, with controls shown
only to permitted users.

- [ ] **MT-020 Dashboard.** Show current values, swipeable chart history with button fallback, sun times, and attention summary for one zone (MOB-010).
- [ ] **MT-021 Plants and Add plant.** Show plant cards with detail navigation and confirmed removal, plus an Add plant screen (MOB-011).
- [ ] **MT-022 Plant history.** Provide filters and restoration with the hardware conflict rules (MOB-012).
- [ ] **MT-023 Plant detail.** Show details, chart, summary, flags, and deleted-plant view; support rename, range, watering, sensor changes, error clearing, and deletion (MOB-013).
- [ ] **MT-025 Environment.** Implement zones, equipment, schedules, windows, all-window mode, return-to-automatic, alarms, and developer-only Add device (MOB-014).
- [ ] **MT-026 History.** Show a live rolling week with filters, charts, stacked tables, held values, gaps, and a Full History link (MOB-015).
- [ ] **MT-027 ADMIN diagnostics.** Show board states, connection events, and unparsed lines (MOB-016).
- [ ] **MT-028 Devices and Config.** Provide categories, device creation, configuration, testing, maintenance actions, calibration, readings, error history, and disabled/default-configuration indicators (MOB-017).
- [ ] **MT-029 Users.** Provide user and role management (MOB-017, WEB-091).
- [ ] **MT-035 Full History.** Load any stored period as a device-local snapshot across pagination, filters, and reconnects, discarding it on navigation; report incomplete downloads and do not subscribe or export (MOB-018).
- [ ] **MT-036 Temperature unit.** Apply the account's °F/°C preference to displayed and entered temperatures and differentials, sending values in °F (MOB-043).
- [ ] **MT-037 Several dashboard zones.** Show separately labelled zone lines and collapsible history at phone width.

## Milestone 3: Live refresh and notifications

- [ ] **MT-005 Live connection.** Maintain one foreground, screen-on WebSocket for visible topics and alerts; release it in the background or with the screen off and resubscribe with one catch-up fetch on return. Coalesce nearby signals, avoid polling while connected, and make keepalive configurable (MOB-020, MOB-021, MOB-023).
- [ ] **MT-030 Alerts screen.** Provide the global indicator, open alerts and history, acknowledgement, and board-error clearing (MOB-030, MOB-031).
- [ ] **MT-031 Notification settings.** Store permitted category, closed-app, and all-off preferences on the server and explain disabled Android notification settings (MOB-033).
- [ ] **MT-032 Foreground notifications.** Notify for new alerts only when category and all-off settings allow, with an Android channel per category (MOB-030, MOB-033).
- [ ] **MT-033 Alert categories.** Map alerts and closed-app preferences for plants, temperature, windows, custom alarms, and reading errors.
- [ ] **MT-034 Background delivery.** Respect selected categories, device settings, and force-stop behavior while listening; open links only after sign-in and permission checks and do not promise delivery while not listening (MOB-032).

## Blocked decisions

- [B] **MT-014 Final side-menu labels.** Finalize labels, icons, and grouping after the navigation decision; use requirement names meanwhile.
- [B] **MT-040 Android build.** Prepare release build and installation steps after the Android versions and distribution decision; development builds may proceed meanwhile.

## Deferred (Post-MVP)

- [ ] **MT-002 Unit test tools.** Configure Jest, `jest-expo`, and React Native Testing Library for standalone unit tests.
- [ ] **MT-015 Emergency sign-in.** Support valid sessions during outages and pre-enrolled app passkeys on the trusted LAN with normal account and role checks (MOB-002).
- [B] **MT-024 Plant pictures.** Take or select a picture and upload it after the image-pipeline decision (MOB-013).
- [ ] **MT-050 Live connection unit tests.** Cover foreground transitions, catch-up, signal coalescing, and no polling.
- [ ] **MT-051 Command result unit tests.** Verify no offline command queue or silent resend and correct presentation of result kinds.
- [ ] **MT-052 Notification unit tests.** Verify disabled categories and the all-off switch.
- [ ] **MT-053 Side-menu unit tests.** Cover permission filtering, current screen, and closing methods.
- [ ] **MT-054 Sign-out unit tests.** Verify protected data and subscriptions are cleared.
- [ ] **MT-055 Temperature conversion unit tests.** Verify the same conversions as WT-056.
