# Mobile App Requirements

Status: Draft for review. These requirements describe the target app, not an
implementation.

Companion design: [design.md](design.md).

## Purpose and constraints

Give greenhouse users the website's monitoring, management, and control
capabilities in an Android app designed for phones, with alerts easy to find and
act on. React Native with TypeScript is the proposed stack. It can share
framework-independent types and API client logic with Next.js, but mobile
screens should use native components rather than embed the website. iOS is out
of initial scope (API-009).

| ID | Requirement | Acceptance condition |
| --- | --- | --- |
| MOB-001 | The app shall use the website server's client-facing routes on the local network (API-003, API-005). It shall not connect directly to the internal Controller/API, parser, or PostgreSQL. | A phone on the greenhouse network can use the app through the website server alone. |
| MOB-002 | The app shall require sign-in, support sign-out, omit navigation and controls the user cannot access, and use the same server-side permissions and validation as the website (API-010, API-012, API-022). Signing out shall close live subscriptions and remove the previous account's protected data from the app's views. | A regular user cannot reach developer tools by opening a direct link or making a request. Signing out leaves no protected screen or subscription available. |
| MOB-003 | All in-app deletes shall be confirmed soft deletes, including for administrators (API-029). Restore shall follow the same permissions and conflict rules as on the website. | Deleting a plant removes it from the active list, preserves its history, and leaves it eligible for restore. There is no permanent delete action. |

## Screens and feature parity

The [website requirements](../website/requirements.md) define the shared
business behavior. The mobile app shall provide the same authorized capabilities
without copying the website layout.

| ID | Screen | Requirement |
| --- | --- | --- |
| MOB-010 | Dashboard | Show current temperature and humidity prominently above their respective charts, with units and timestamps. Include the same day/night history, today's sun times, and attention summary as WEB-020–023. Show the required attribution wherever sun times appear (WEB-007). |
| MOB-011 | Plants | List only active plants, with moisture, freshness and status indicators, and allow authorized plant creation (WEB-030–032). |
| MOB-012 | Plant history | List active and deleted plants, filter by status, open plant details, and allow authorized restoration with the website's hardware conflict rules (WEB-033–034). |
| MOB-013 | Plant detail | Show current moisture, target range, watering status, equipment assignments, and moisture and watering history. Allow authorized edits, error clearing, and soft deletion; deleted plants show history and eligible restore instead of active controls (WEB-035–038). |
| MOB-014 | Environment | Show zone conditions, equipment states, and window states. Provide authorized controls and configuration, including separate automatic sunrise/sunset or manual schedules for temperature, humidity, and lighting (WEB-040–046). |
| MOB-015 | History | Provide the website's date and resource filters, charts, and tables. Carry measurements forward between recorded changes and show board disconnections as gaps (WEB-050–051). |
| MOB-016 | Developer diagnostics | Give developers board connection status, recent messages and diagnostics, targeted tests and their replies, maintenance controls, and stored board ID, name, type, and baud rate (WEB-070–074). |
| MOB-017 | Administration | Provide authorized board and hardware management, calibration, board-wide settings, and user and permission management (WEB-080–083, WEB-091). |

## Live updates and connection state

| ID | Requirement | Acceptance condition |
| --- | --- | --- |
| MOB-020 | While in the foreground, the app shall reuse one WebSocket connection to the website server. The visible screen shall subscribe only to topics for data it displays, plus the shared alerts topic (API-025, WEB-010). Signals shall trigger a fetch through the normal routes, not carry authoritative readings (API-026). Unsubscribe from screen topics on navigation away and release the foreground connection when the app goes to the background. | A plant change refreshes the Plants list and that plant's detail screen when either is open, but not another plant's detail. Switching screens or backgrounding the app ends the old subscriptions. |
| MOB-021 | On reconnect or return to the foreground, the app shall re-subscribe and fetch the visible screen's data and alerts without relying on missed signals. Show disconnected, stale, and failed-load states explicitly; do not present old readings as live or load failures as empty results (WEB-011–012). | A user who returns after losing Wi-Fi sees current data once connected. Until then, the app distinguishes stale readings from current readings. |
| MOB-022 | Commands shall show the same outcomes and partial failures as the website (WEB-013). The app shall not queue greenhouse control actions while offline or silently resend them after reconnecting. | A failed or unconfirmed command is not shown as completed, and reconnecting does not cause an earlier button tap to operate equipment. |
| MOB-023 | To limit battery use, the foreground connection shall only carry traffic when needed. Refresh signals arriving close together for the same screen shall be combined into one fetch. The app shall not poll for updates while the live connection is up. Any keepalive or heartbeat shall be no more frequent than needed to detect a dead connection; its interval shall be chosen from measurements on a real Android phone on the greenhouse Wi-Fi, not fixed in advance. The connection shall also be released when the screen turns off, with one catch-up fetch on return (MOB-021). | A burst of readings for one zone causes one re-fetch, not one per reading. With the app open and nothing changing in the greenhouse, the only network traffic is the measured keepalive. |

## Alerts and alarms

| ID | Requirement | Acceptance condition |
| --- | --- | --- |
| MOB-030 | The app shall provide a global alert indicator and an Alerts screen for open alerts and history, using the same alerts as the website (WEB-060–063), such as board errors and disconnections, maintenance pauses, database or parser failures, triggered alarms, and informational events like a heater turning on or switching to stage 2. The full alert list and its categories are an open decision. Each alert shall identify the problem, when it occurred, its status, and the affected resource when known. New alerts shall be added to the Alerts screen while any signed-in screen is open; whether a popup notification is also shown follows MOB-032 and MOB-033. | A new board error is listed on the Alerts screen without reloading; an alert that opened and cleared while the phone was offline is available in history after reconnecting. |
| MOB-031 | Authorized users shall be able to acknowledge alerts, clear eligible board errors, and create, edit, enable, disable, or soft-delete threshold alarms. Acknowledging an alert shall not imply the underlying problem was fixed. Clearing a board error shall use the same server-side operation and outcome reporting as the website (WEB-061–062). | Acknowledging an active error does not clear it on the board. A failed board-clear command is reported as such, and changes made on either client are reflected on the other. |
| MOB-032 | While the app is closed or in the background, it shall still deliver notifications for alerts in categories designated as important (error alerts). Other categories, such as informational alerts, shall notify only while the app is open. Both are subject to the user's notification preferences (MOB-033). Background delivery shall use a mechanism separate from the foreground WebSocket and shall not keep the app's screens or live connection running. If the user force stops the app in Android settings, nothing from the app shall run in the background: no notifications, scheduled checks, or services, until the user opens the app again. Tapping a notification shall open the corresponding alert only after sign-in and permission checks. The Alerts screen and history shall work even if notification permission is denied, background delivery is unavailable, or the app was force stopped. | With the app swiped closed and notifications turned on, a new error alert in an important category produces a notification, but an informational alert does not. After a force stop, no notification arrives and nothing from the app runs until it is opened; the missed alerts then appear on the Alerts screen. A notification never bypasses sign-in or authorizes a board action. |
| MOB-033 | Each user shall be able to choose which alert categories notify them, and shall be able to turn off all notifications at once. A category that is turned off shall never produce a notification popup, banner, sound, or vibration, whether the app is open, in the background, or closed; its alerts only appear on the Alerts screen and in alert history when the user visits them. With all notifications turned off, the app shall not notify the user at all. The categories are not yet defined (see open decisions). Preferences are per user account: they shall be stored on the server and apply on every phone that account signs in to. Only alert categories the user is authorized to see shall be offered. Each category shall use its own Android notification channel, so the Android system settings show the same categories. Turning a category or all notifications off in Android settings shall be respected the same way, and the app shall show it as off and explain how to turn it back on. | A user who turns off a category gets no popup for its alerts on any phone signed in to their account, with the app open or closed, but finds those alerts on the Alerts screen. A user who turns off all notifications is never notified, including for important error alerts. A regular user is not offered categories they cannot see. |

Background delivery of important alerts is required (MOB-032); which mechanism
delivers it is an open decision. Ordinary cloud push would require revisiting the
current local-only, no-cloud constraint (API-001, API-005). On Android, a force
stop already blocks push messages and scheduled work for the app until it is
opened again, which matches MOB-032.

## Mobile usability

| ID | Requirement | Acceptance condition |
| --- | --- | --- |
| MOB-040 | Design for phone-width portrait screens, with touch-friendly navigation, readable forms, and primary actions reachable without horizontal page scrolling. Charts and wide tables shall offer usable phone layouts, such as a scrollable chart or stacked rows. Confirm destructive actions before submitting (WEB-014). | On a 360 dp-wide screen, a user can read the dashboard, inspect a chart, and complete a plant edit without zooming or scrolling the whole page sideways. |
| MOB-041 | Follow Android light/dark settings and text scaling. Interactive controls shall have at least 48 × 48 dp touch targets and meaningful TalkBack labels. Alert and connection states shall not rely on color alone. | With larger system text and TalkBack enabled, a user can identify an open alert, determine its status, and acknowledge it without clipped controls or unlabeled buttons. |

## Open decisions

| Topic | Decision still needed |
| --- | --- |
| Alert list and categories | Every alert the system raises, the category each belongs to (for example error versus informational, where a heater turning on or switching to stage 2 is informational), and which categories are important enough to notify while the app is closed (MOB-032). Shared with the website alarm rules decision. |
| Background delivery | Which mechanism delivers important alerts while the app is closed, whether it must work only on the local network or also away from it, acceptable delay, and behavior when the phone cannot reach the server. No cloud service or remote access is assumed. Candidate options are listed below. |
| Android versions and distribution | Minimum supported Android version and how users install and update the app. |
| Server setup and sign-in | How the app finds or is configured with the greenhouse server and how it signs in (shared with the Controller/API authentication decision). |

### Background notification options

Battery cost below is relative and must be confirmed by testing on a real phone.

| Option | Battery cost | Fit with local-only (API-001, API-005) | Trade-offs |
| --- | --- | --- | --- |
| Firebase Cloud Messaging | Lowest; Android shares one system push connection across all apps. | Conflicts: notifications pass through Google's cloud. | Works off the greenhouse network, but requires approving a cloud dependency and outbound access from the server. |
| Self-hosted push (UnifiedPush with an ntfy server on the greenhouse server) | Moderate; the phone holds its own persistent connection, with cost depending on its keepalive and network. | Fits. | Works only while the phone can reach the server (greenhouse network) unless remote access is added. Requires an extra service and the distributor app on the phone. |
| App-held background WebSocket (foreground service) | Highest; keeps a connection and radio wakeups going at all times. | Fits. | Requires a permanent notification and must not restart itself after a force stop. Not recommended. |
| Periodic background check (WorkManager) | Low. | Fits. | Runs at most every 15 minutes, and Android may delay it further when idle, so alerts can arrive late. |

## Verification expectations

- Check feature parity for authorized users and rejected access for restricted
  users, including direct routes, subscriptions, and notification links if enabled.
- Exercise broad and narrow topics, navigation away, loss of Wi-Fi, and return
  from the background; verify the visible screen and alert history catch up.
- Measure network traffic and battery use with the app open but idle, during a
  burst of signals, and after screen-off, and use the results to set the
  keepalive interval (MOB-023).
- Verify notification preferences: a category turned off on one phone stays
  off on another phone signed in to the same account, produces no popup with
  the app open or closed, and still appears on the Alerts screen. With all
  notifications off, no alert notifies, including important errors. A category
  turned off in Android settings shows as off in the app (MOB-033).
- With the app swiped closed, verify an important alert notifies and an
  informational one does not. After a force stop, verify no notification
  arrives and no app work runs until the app is opened, and that the missed
  alerts then appear on the Alerts screen (MOB-032).
- Verify soft delete and restore, and that rejected or unconfirmed control
  actions are not shown as successful or resent on reconnect.
- Test the main flows on a phone-width Android device with large text, TalkBack,
  and light and dark themes, including with notification permission denied.
