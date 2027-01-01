# Cross-repository integration checklist

## Physical boards and deployment

- [ ] Validate Controller board initialization and protocol/UTC behavior on
  physical Arduinos (CT-024, CT-054).
- [ ] Validate plant, watering, window, zone, schedule, and error-clear
  operations against physical hardware (CT-040, CT-042, CT-043, CT-044,
  CT-046, CT-047, CT-053, CT-090, CT-094).
- [ ] Verify Linux service startup and external network isolation on the
  deployed server (CT-070, CT-071).

## Website and mobile apps

- [ ] Connect approved Google identity and sign-in flows to the Controller
  (CT-014).
- [ ] Compose dashboard and zone views, including separate zone histories
  (CT-030, CT-032, CT-039).
- [ ] Implement plant settings, guarded watering, and board-error controls
  (CT-040, CT-047, CT-053).
- [ ] Forward live topics and refresh client views after reconnect (CT-023,
  CT-031, CT-032, CT-033, CT-035, CT-091).
- [ ] Implement history download forwarding, filtering, and chart display
  (CT-033, CT-037).
- [ ] Show device grouping, board status, and missing-hardware indicators
  (CT-024, CT-036, CT-052).
- [ ] Validate schedule and window integration, alert banners, and mobile
  notification behavior (CT-044, CT-051, CT-061).

## Parser and physical-board integration

- [ ] Reconcile the simulator and protocol with physical plant, environmental,
  and window boards, including IDs, errors, initialization, daily UTC
  schedules, watering, and window mode sequencing (PT-030, PT-031, PT-034,
  PT-041, PT-053, PT-054, PT-055, PT-059, PT-072A).
- [ ] Validate multiple physical boards, reconnection, command delivery,
  registry changes, and Controller outages on the target server (PT-095,
  PT-096, PT-097, PT-099, PT-100).
- [ ] Verify Controller configuration omits disabled devices and devices
  without a board during initialization (PT-096).
- [ ] Verify the parser service and udev symlinks on the Linux server
  (PT-080); validate journal durability and throughput if recovery is
  implemented later (PT-075, PT-098).

## Website full-stack verification

- [ ] **WT-060:** Reset `ezgreen_e2e`; start the simulator, parser, Controller,
  and website with `.env.e2e`; wait for readiness; run Playwright; and stop
  the stack. Run checks at phone and computer sizes in light and dark modes.
- [ ] **WT-061:** Verify navigation and regular-user permission restrictions.
- [ ] **WT-062:** Verify dashboard values, history navigation, and attention
  after a simulated error and disconnect.
- [ ] **WT-063:** Verify plant creation, editing, watering, sensor changes,
  error clearing, removal, and restoration, including board commands.
- [ ] **WT-064:** Verify window movement and modes, automatic and manual
  schedules, zone validation, and return to automatic at day/night changes.
- [ ] **WT-065:** Verify live out-of-range alerts, recovery, acknowledgement,
  and error clearing.
- [ ] **WT-066:** Verify topic-scoped refresh, unsubscribe, reconnect
  catch-up, and Controller-unavailable banners.
- [ ] **WT-067:** Verify device and board creation, sensor tests, calibration,
  enable/disable, removal, status indicators, initialization, and error history.
- [ ] **WT-068:** Verify ADMIN connection events and simulated unparsed lines.
- [ ] **WT-069:** Verify rolling history, held values and gaps, and Full
  History's stable snapshot until reopened.
- [ ] Validate the production website service and local-network access on the
  target Linux server (WT-040).

## Mobile full-stack and device verification

- [ ] **MT-006:** Measure the WebSocket keepalive on a real Android phone on
  greenhouse Wi-Fi, set the interval, and record it in the mobile design.
- [ ] **MT-060:** Start the website E2E stack, install the E2E app on an
  emulator, run Maestro flows, and stop the stack.
- [ ] **MT-061:** Verify side-menu navigation and regular-user access limits.
- [ ] **MT-062:** Verify dashboard chart swipe and navigation buttons.
- [ ] **MT-063:** Verify plant creation, editing, watering, sensor changes,
  error clearing, deletion, and restoration.
- [ ] **MT-064:** Verify window movement and modes and alarm management.
- [ ] **MT-065:** Verify live alerts, acknowledgement, and suppressed
  notifications for disabled categories.
- [ ] **MT-066:** Verify device creation and testing, board disable/removal,
  and disabled indicators on Plants.
- [ ] **MT-067:** Verify disconnected state and catch-up after networking
  returns.
- [ ] **MT-068:** Verify the rolling week and unrestricted Full History,
  whose snapshot remains unchanged until reopened.
- [ ] Validate Android release installation on a target device (MT-040).
