# Mobile App Requirements

Status: Draft for review. These requirements describe the target app, not an
implementation.

Companion design: [design.md](design.md). Tasks: [tasks.md](tasks.md).

**Current scope:** Soil-moisture monitoring remains in scope. Automated
watering, pumps, valves, and tank-level monitoring are deferred pending their
design. References to those controls and displays below describe future work,
not features to implement now.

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
| MOB-002 | The app shall use Google sign-in for approved accounts, support the same local emergency passkey and existing-session behavior during internet outages as the website (API-021), support sign-out, and use the same ADMIN and USER permissions as the website (API-010, API-012, API-022). Signing out shall close live subscriptions and remove the previous account's protected data from the app's views. | A USER cannot reach ADMIN tools by opening a direct link or making a request. An approved user with a pre-enrolled emergency passkey can sign in on the trusted local network without internet. Signing out leaves no protected screen or subscription available. |
| MOB-003 | All in-app deletes shall be confirmed soft deletes, including for administrators (API-029). Restore shall follow the same permissions and conflict rules as on the website. | Deleting a plant removes it from the active list, preserves its history, and leaves it eligible for restore. There is no permanent delete action. |

## Screens and feature parity

The [website requirements](../website/requirements.md) define the shared
business behavior. The mobile app shall provide the same authorized capabilities
without copying the website layout.

| ID | Screen | Requirement |
| --- | --- | --- |
| MOB-010 | Dashboard | Show current temperature and humidity prominently above their respective charts, with units and timestamps. Include the same day/night history, today's sun times, and attention summary as WEB-020–023. Show the required attribution wherever sun times appear (WEB-007). History navigation follows the dashboard user action below. |
| MOB-011 | Plants | List only active plants as cards, with image, name, moisture, freshness and status indicators. Authorized users can add a plant on a separate Add plant screen and remove a plant from its card, with the same effect as on the website (WEB-030–032, WEB-039). Actions follow the Plants user actions below. |
| MOB-012 | Plant history | List active and deleted plants, filter by status, open plant details, and allow authorized restoration with the website's hardware conflict rules (WEB-033–034). |
| MOB-013 | Plant detail | Show the plant's picture, name, current moisture, target range, watering status, equipment assignments, and moisture and watering history. Authorized users can change the picture and name, adjust the moisture range, turn watering on or off, add, change, or remove the moisture sensor, clear errors, and soft delete the plant, with the same effects as on the website (WEB-035–038). Deleted plants show history and eligible restore instead of active controls. Actions follow the Plant detail user actions below. |
| MOB-014 | Environment | Show zone conditions, equipment states, window states and modes, and alarms. Provide authorized controls and configuration, including separate automatic sunrise/sunset or manual schedules for temperature, humidity, and lighting, window controls, alarm management, and returning windows to automatic at the day/night change, with the same effects as on the website (WEB-040–049). Developers also see Add device. Actions follow the Environment user actions below. |
| MOB-015 | History | Show the live rolling last seven days with data type and resource filters, charts, and mobile-friendly tables. Carry measurements forward between recorded changes and show board disconnections as gaps. Provide access to Full History (WEB-050–051). |
| MOB-018 | Full History | Provide a separate screen for any stored period with the website's filters, charts, and tables. Load the snapshot once onto the device, without subscribing to history updates; discard it on navigation and load again on reopening. Do not offer export (WEB-052). |
| MOB-016 | ADMIN diagnostics | Give ADMIN users board connection status, recent connection events, and unparsed lines (WEB-070–071). |
| MOB-017 | Devices and Config | Developers only. Provide the website's Devices list of boards and devices in collapsible categories and the Config screen for adding, viewing, editing, testing, calibrating, enabling, disabling, and removing them, with last reading and error history (WEB-072–074, WEB-080–089). Show the disabled indicator on readings everywhere in the app (WEB-089). Actions follow the Devices and Config user actions below. User and permission management follows WEB-091. |

### Dashboard user actions

The dashboard is read-only. Its only dashboard-specific action is navigating
the chart history.

| Requirement | WHEN the user... | THEN the dashboard... |
| --- | --- | --- |
| MOB-010 | Swipes horizontally within a history chart to other days, or taps Previous or Next to change weeks when swiping is not practical. | Shows the selected dates and their day and night averages in that chart and its matching table, within the last 30 days. The current temperature and humidity above the charts still show the latest readings, not values from the selected dates. |

### Plants user actions

| Requirement | WHEN the user... | THEN the Plants screen... |
| --- | --- | --- |
| MOB-011 | Taps a plant card's title or picture. | Opens that plant's Plant detail screen. |
| MOB-011 | Taps Remove on a plant card. | Asks for confirmation. If the user confirms, the plant is soft deleted, its board stops reading its moisture sensor, that sensor is marked available, and the plant leaves the list (WEB-039). If the user cancels, nothing changes. |
| MOB-011 | Taps Add. | Opens the Add plant screen. |

### Plant detail user actions

Each action has the same validation, saved data, and board commands as on the
website (WEB-037, WEB-038).

| Requirement | WHEN the user... | THEN the Plant detail screen... |
| --- | --- | --- |
| MOB-013 | Taps Add picture (when the plant has none) or Change picture, and takes a photo or picks one from the phone. | Uploads it and shows it on this screen and the plant's card. If the upload fails, the previous picture stays and the error is shown. |
| MOB-013 | Edits the plant's name and saves. | Saves the new name and shows it everywhere the plant is listed. An empty name is rejected. |
| MOB-013 | Changes the low or high desired moisture % and saves. | Rejects values outside 0–100% or a low value not below the high value. Otherwise saves the range, sends it to the board, and shows the new range. |
| MOB-013 | Turns watering on or off. | Saves the setting, sends it to the board, and shows the new watering state. |
| MOB-013 | Taps Delete. | Asks for confirmation. If the user confirms, the plant is removed as on the website (WEB-039) and the Plants screen opens. If the user cancels, nothing changes. |
| MOB-013 | Taps Add sensor (when the plant has none) or Change sensor, and picks a moisture sensor. | Offers only free calibrated moisture sensors. Saves the assignment, marks the previous sensor (if any) as available, and sends the plant with its new sensor to the board. |
| MOB-013 | Taps Remove sensor. | Asks for confirmation. If the user confirms, the plant keeps its history and settings but has no sensor, the sensor is marked available and no longer read, and the plant is flagged as having no sensor. If the user cancels, nothing changes. |
| MOB-013 | Taps Clear error on a plant with a board error. | Sends the clear-error command to the board and shows the error as cleared once the board accepts it. |

### Environment user actions

Each action has the same validation, saved data, and board commands as on the
website (WEB-042, WEB-047–049).

| Requirement | WHEN the user... | THEN the Environment screen... |
| --- | --- | --- |
| MOB-014 | Taps Open on a window. | Switches the window to manual if it is automatic, then opens it and shows it open once the board reports it. If switching to manual fails, the window is not moved and the failure is shown. |
| MOB-014 | Taps Close on a window. | Switches the window to manual if it is automatic, then closes it and shows it closed once the board reports it. If switching to manual fails, the window is not moved and the failure is shown. |
| MOB-014 | Switches a window between automatic and manual. | Saves the mode, sends it to the board, and shows the new mode once the board confirms it. |
| MOB-014 | Switches all windows between automatic and manual. | Does the same for every window and shows each window's result. |
| MOB-014 | Taps Add alarm, chooses a measurement, enters a low and high value, and saves. | Rejects an invalid range without saving. Otherwise saves the alarm as enabled and lists it. |
| MOB-014 | Taps Edit on an alarm, changes its measurement or its low or high value, and saves. | Rejects an invalid range without saving and keeps the old values. Otherwise saves the change, and the alarm's alert opens or closes to match the current reading. |
| MOB-014 | Disables or enables an alarm. | Saves the change. A disabled alarm stops opening alerts and its open alert closes. |
| MOB-014 | Taps Delete on an alarm. | Asks for confirmation. If the user confirms, the alarm is soft deleted and its open alert closes. If the user cancels, nothing changes. |
| MOB-014 | Turns returning windows to automatic at the day/night change on or off. | Saves the setting and shows it. |
| MOB-014 | Taps Add device (developers only). | Opens the Config screen with empty inputs for adding a new device or sensor. |

### Devices and Config user actions

Developers only. Same results as the website (WEB-084–089).

| Requirement | WHEN the user... | THEN the app... |
| --- | --- | --- |
| MOB-017 | Collapses or expands a category on Devices. | Hides or shows that category's entries. |
| MOB-017 | Taps Add device on Devices. | Opens Config with empty inputs. |
| MOB-017 | Taps a device or board entry. | Opens Config for that device or board. |
| MOB-017 | Saves a new or edited board or device on Config. | Rejects invalid values and keeps the old ones. Otherwise saves and sends the configuration to the board. |
| MOB-017 | Taps Test on Config. | Shows that request's reply, error, or timeout. |
| MOB-017 | Taps Disable or Enable on a device or board. | Same effect as on the website; readings from it show or lose the disabled indicator. |
| MOB-017 | Taps Remove on a board or device. | Asks for confirmation. If the user confirms, the board's devices are flagged as having no board, or the device is removed and its assignment released. If the user cancels, nothing changes. |
| MOB-017 | Calibrates a moisture or water-level sensor. | Stores the values once the board reports them. |

## Live updates and connection state

| ID | Requirement | Acceptance condition |
| --- | --- | --- |
| MOB-020 | While in the foreground, the app shall reuse one WebSocket connection to the website server. The visible screen shall subscribe only to topics for data it displays, plus the shared alerts topic (API-025, WEB-010). Signals shall trigger a fetch through the normal routes, not carry authoritative readings (API-026). Unsubscribe from screen topics on navigation away and release the foreground connection when the app goes to the background. | A plant change refreshes the Plants list and that plant's detail screen when either is open, but not another plant's detail. Switching screens or backgrounding the app ends the old subscriptions. |
| MOB-021 | On reconnect or return to the foreground, the app shall re-subscribe and fetch the visible screen's data and alerts without relying on missed signals. Show disconnected, stale, and failed-load states explicitly; do not present old readings as live or load failures as empty results (WEB-011–012). | A user who returns after losing Wi-Fi sees current data once connected. Until then, the app distinguishes stale readings from current readings. |
| MOB-022 | Commands shall show the same outcomes and partial failures as the website (WEB-013), including pending server-side recovery during a PostgreSQL outage (API-035). The app shall not independently queue greenhouse control actions while it cannot reach the server or silently resend them after reconnecting. | A server-queued action is shown as pending, not completed; losing phone connectivity does not cause a locally queued button tap to operate equipment later. |
| MOB-023 | To limit battery use, the foreground connection shall only carry traffic when needed. Refresh signals arriving close together for the same screen shall be combined into one fetch. The app shall not poll for updates while the live connection is up. Any keepalive or heartbeat shall be no more frequent than needed to detect a dead connection; its interval shall be chosen from measurements on a real Android phone on the greenhouse Wi-Fi, not fixed in advance. The connection shall also be released when the screen turns off, with one catch-up fetch on return (MOB-021). | A burst of readings for one zone causes one re-fetch, not one per reading. With the app open and nothing changing in the greenhouse, the only network traffic is the measured keepalive. |

## Alerts and alarms

| ID | Requirement | Acceptance condition |
| --- | --- | --- |
| MOB-030 | The app shall provide a global alert indicator and an Alerts screen for open alerts and history, using the same alerts as the website (WEB-060–063), such as board errors and disconnections, maintenance pauses, database or parser failures, triggered alarms, and informational events like a heater turning on or switching to stage 2. The full alert list and its categories are an open decision. Each alert shall identify the problem, when it occurred, its status, and the affected resource when known. New alerts shall be added to the Alerts screen while any signed-in screen is open; whether a popup notification is also shown follows MOB-032 and MOB-033. | A new board error is listed on the Alerts screen without reloading; an alert that opened and cleared while the phone was offline is available in history after reconnecting. |
| MOB-031 | Authorized users shall be able to acknowledge alerts and clear eligible board errors on the Alerts screen, and create, edit, enable, disable, or soft-delete alarms on the Environment screen (MOB-014). Acknowledging an alert shall not imply the underlying problem was fixed. Clearing a board error shall use the same server-side operation and outcome reporting as the website (WEB-061–062). | Acknowledging an active error does not clear it on the board. A failed board-clear command is reported as such, and changes made on either client are reflected on the other. |
| MOB-032 | While the app is closed or in the background, it shall still deliver notifications for alerts in categories designated as important (error alerts). Other categories, such as informational alerts, shall notify only while the app is open. Both are subject to the user's notification preferences (MOB-033). Background delivery shall use a mechanism separate from the foreground WebSocket and shall not keep the app's screens or live connection running. If the user force stops the app in Android settings, nothing from the app shall run in the background: no notifications, scheduled checks, or services, until the user opens the app again. Tapping a notification shall open the corresponding alert only after sign-in and permission checks. The Alerts screen and history shall work even if notification permission is denied, background delivery is unavailable, or the app was force stopped. | With the app swiped closed and notifications turned on, a new error alert in an important category produces a notification, but an informational alert does not. After a force stop, no notification arrives and nothing from the app runs until it is opened; the missed alerts then appear on the Alerts screen. A notification never bypasses sign-in or authorizes a board action. |
| MOB-033 | Each user shall be able to choose which alert categories notify them, and shall be able to turn off all notifications at once. A category that is turned off shall never produce a notification popup, banner, sound, or vibration, whether the app is open, in the background, or closed; its alerts only appear on the Alerts screen and in alert history when the user visits them. With all notifications turned off, the app shall not notify the user at all. The categories are not yet defined (see open decisions). Preferences are per user account: they shall be stored on the server and apply on every phone that account signs in to. Only alert categories the user is authorized to see shall be offered. Each category shall use its own Android notification channel, so the Android system settings show the same categories. Turning a category or all notifications off in Android settings shall be respected the same way, and the app shall show it as off and explain how to turn it back on. | A user who turns off a category gets no popup for its alerts on any phone signed in to their account, with the app open or closed, but finds those alerts on the Alerts screen. A user who turns off all notifications is never notified, including for important error alerts. A regular user is not offered categories they cannot see. |

Background delivery of important alerts is required (MOB-032); which mechanism
delivers it is an open decision. Google sign-in does not approve cloud push;
background delivery and remote access remain separate decisions (API-001,
API-005). On Android, a force
stop already blocks push messages and scheduled work for the app until it is
opened again, which matches MOB-032.

## Mobile usability

| ID | Requirement | Acceptance condition |
| --- | --- | --- |
| MOB-040 | Design for phone-width portrait screens, with touch-friendly navigation, readable forms, and primary actions reachable without horizontal page scrolling. Charts and wide tables shall offer usable phone layouts, such as a scrollable chart or stacked rows. Confirm destructive actions before submitting (WEB-014). | On a 360 dp-wide screen, a user can read the dashboard, inspect a chart, and complete a plant edit without zooming or scrolling the whole page sideways. |
| MOB-041 | Follow Android light/dark settings and text scaling. Interactive controls shall have at least 48 × 48 dp touch targets and meaningful TalkBack labels. Alert and connection states shall not rely on color alone. | With larger system text and TalkBack enabled, a user can identify an open alert, determine its status, and acknowledge it without clipped controls or unlabeled buttons. |
| MOB-042 | Navigation shall use a side menu opened by a hamburger button in each screen's top bar. The menu shall list only the screens the user may open (MOB-002), mark the current screen, and offer sign-out. When closed, it shall be fully hidden. The alert indicator shall stay visible in the top bar while the menu is closed. | A user reaches any allowed screen from any other in two taps, and the closed menu takes no screen space. |
| MOB-043 | The app shall show temperatures in the °F or °C unit saved with the user's account and let the user change it, converting readings for display and entered temperatures back to °F the same way as the website (WEB-017). | A unit chosen on the website applies in the app, and the reverse. With °C chosen, a stored 68 °F reading shows as 20 °C. |

### Navigation user actions

| Requirement | WHEN the user... | THEN the app... |
| --- | --- | --- |
| MOB-042 | Taps the hamburger button. | Slides the side menu open over the current screen. |
| MOB-042 | Taps a screen in the side menu. | Opens that screen and closes the menu. |
| MOB-042 | Taps outside the menu, swipes it closed, presses Back, or taps the hamburger again. | Closes the menu so it is fully hidden, leaving the current screen as it was. |

## Open decisions

| Topic | Decision still needed |
| --- | --- |
| Alert list and categories | Every alert the system raises, the category each belongs to (for example error versus informational, where a heater turning on or switching to stage 2 is informational), and which categories are important enough to notify while the app is closed (MOB-032). Shared with the website alarm rules decision. |
| Background delivery | Which mechanism delivers important alerts while the app is closed, whether it must work only on the local network or also away from it, acceptable delay, and behavior when the phone cannot reach the server. Google sign-in does not imply approval of cloud push or remote access. Candidate options are listed below. |
| Android versions and distribution | Minimum supported Android version and how users install and update the app. |
| Server setup and sign-in | How the app finds or is configured with the greenhouse server, securely completes Google sign-in, and manages its session. |

### Background notification options

Battery cost below is relative and must be confirmed by testing on a real phone.

| Option | Battery cost | Fit with local-only (API-001, API-005) | Trade-offs |
| --- | --- | --- | --- |
| Firebase Cloud Messaging | Lowest; Android shares one system push connection across all apps. | Conflicts: notifications pass through Google's cloud. | Works off the greenhouse network, but requires approving a cloud dependency and outbound access from the server. |
| Self-hosted push (UnifiedPush with an ntfy server on the greenhouse server) | Moderate; the phone holds its own persistent connection, with cost depending on its keepalive and network. | Fits. | Works only while the phone can reach the server (greenhouse network) unless remote access is added. Requires an extra service and the distributor app on the phone. |
| App-held background WebSocket (foreground service) | Highest; keeps a connection and radio wakeups going at all times. | Fits. | Requires a permanent notification and must not restart itself after a force stop. Not recommended. |
| Periodic background check (WorkManager) | Low. | Fits. | Runs at most every 15 minutes, and Android may delay it further when idle, so alerts can arrive late. |

## Verification expectations

- Verify that swiping a dashboard history chart, or the fallback Previous and
  Next buttons, updates the dates and values in both the chart and its
  matching table, stays within the 30-day range, does not get in the way of
  vertical scrolling, and leaves the current readings unchanged (MOB-010).
- Verify that tapping a plant card's title or picture opens its detail
  screen, Add opens the Add plant screen, and Remove asks for confirmation;
  canceling changes nothing, and confirming removes the plant with the same
  effect as on the website (MOB-011).
- Verify that History updates its rolling week live, while Full History can
  browse any stored period and retains its opening snapshot until reopened.
- Verify each Plant detail action has the same result as on the website,
  including taking a picture with the camera and picking one from the phone,
  and that controls are absent on a deleted plant (MOB-013).
- Verify each Environment action has the same result as on the website,
  including that Open and Close switch an automatic window to manual first,
  an invalid alarm edit keeps the old values, alarm delete asks for
  confirmation, and Add device appears only for
  developers (MOB-014).
- Verify Devices and Config are unreachable for regular users, categories
  collapse, entries open Config, each Config action has the same result as
  on the website, and readings from a disabled board show the disabled
  indicator on every screen (MOB-017).
- Check feature parity for authorized users and rejected access for restricted
  users, including direct routes, subscriptions, and notification links if enabled.
- Verify that with °C chosen every screen shows converted temperatures and
  that temperatures entered in °C are saved in °F (MOB-043).
- Verify the side menu (MOB-042) opens from the hamburger on every screen,
  lists only allowed screens, closes on selection, outside tap, swipe, Back,
  or the hamburger, and is fully hidden when closed.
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
