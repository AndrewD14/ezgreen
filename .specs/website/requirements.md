# Website Requirements

Status: Draft for review. Confirmed constraints are separated from proposed
behavior and unresolved decisions. This is a target specification; `ezgreen-web`
has no implementation yet.

Companion design: [design.md](design.md). Tasks: [tasks.md](tasks.md).

**Current scope:** Soil-moisture monitoring remains in scope. The Controller
and parser will support explicitly configured watering and tank hardware, but
website controls for populating those settings are not in scope yet.
References to those controls below describe future client work.

## Purpose

Give greenhouse users and developers a browser interface, on phones and
computers, to watch greenhouse conditions, manage plants and zones, control
equipment, review history and alerts, and administer boards, sensors, and users.
The website server is also the client-facing entry point for the future Android
client (API-003).

## Confirmed constraints

| ID | Requirement |
| --- | --- |
| WEB-001 | The website shall reside in `ezgreen-web` and use Next.js (App Router), React, TypeScript, and Tailwind CSS. |
| WEB-002 | The website server shall run on the greenhouse server with the other services (API-001). Client access is limited to the local network initially (API-005). |
| WEB-003 | The website server shall get all data and perform all actions through the Controller/API over localhost. It shall not connect to PostgreSQL or the parser directly. |
| WEB-004 | Browsers shall receive live refresh signals over a WebSocket connection to the website server, which relays the Controller/API's topic signals (API-025, API-026). Signals only tell the page to re-fetch; data is always fetched through the normal routes. |
| WEB-005 | Every page shall work on phones and computers. |
| WEB-006 | ADMIN users shall have access to everything, including pages and controls formerly described as developer-only. USER users shall see and use normal application pages and controls, including plants, windows, and alarms, but not ADMIN pages or operations (API-010). The server enforces permissions (API-022) regardless of what the website renders. |
| WEB-007 | Wherever sun times are shown, the page shall display the attribution link required by sunrise-sunset.org (PAR-029). |
| WEB-008 | Light and dark appearance shall follow the device's setting. |
| WEB-009 | Every delete from the website shall be a soft delete (API-029): the record is removed from active use, but the database row and its history are retained. The website shall not offer permanent deletion, including to administrators. Where a page offers restoring deleted records (such as WEB-034), restoring clears the deleted mark and returns the record to active use. |
| WEB-018 | The website shall display dates and times in the user's local time and convert entered schedule times to UTC for the API. Stored timestamps, board clocks, and board schedule values use UTC (API-038). |

## Common behavior

| ID | Requirement | Acceptance condition |
| --- | --- | --- |
| WEB-010 | Each page shall subscribe only to the refresh topics for the data it shows, and re-fetch when one of them is signaled. List pages use broad topics (for example all plants); detail pages use narrow topics (for example one plant). When the user leaves a page, its topics shall be unsubscribed; one live connection per browser tab is reused across pages. After the live connection drops and returns, the page shall re-subscribe and re-fetch without waiting for a signal. See "Page topics" below. | A new reading for plant 3 refreshes the plant list and plant 3's page, but not plant 5's page. After leaving a page, its updates stop arriving. A page left open through a network drop shows current data after reconnecting. |
| WEB-011 | The page shall show when its live connection is lost, and when the Controller/API, parser, or database is unavailable. | A user can tell "no new data" apart from "the website cannot get data". A failed load shows an error, not an empty page. |
| WEB-012 | Values shall show when they were last updated. A value from a disconnected board shall be marked as not live (PAR-024). | A sensor holding steady shows its value as current. A board that stopped reporting is not presented as live. |
| WEB-013 | Action results shall distinguish rejected, pending recovery, sent, confirmed by the board, board-reported error, and no reply, where the Controller/API provides them (API-017, API-035). A database change that saved but failed to reach the board shall be shown as a partial failure (API-019). | A user never sees "done" when a change is queued, the board did not confirm, or the command did not reach the board. |
| WEB-014 | Destructive actions (deleting plants, zones, or devices; clearing board configuration) shall ask for confirmation. | Nothing is removed from a single accidental click. |
| WEB-015 | The website shall use server-verified permissions to omit navigation links, page content, and controls the signed-in user is not authorized to access, rather than rendering them hidden or disabled. Restricted data shall not be sent to unauthorized clients. | Restricted UI is absent from the DOM. Direct requests for restricted pages, data, or actions are still rejected by the server (WEB-006). |
| WEB-016 | Every signed-in page shall share a modern navbar for moving between pages. It shall list only the pages the user may open (WEB-015), highlight the current page, show the global alert indicator (WEB-060), and offer sign-out (WEB-092). On computer widths it shall stay visible across the top of the page; on phone widths it shall collapse into a menu button that opens and closes the page list. | A user reaches any page they are allowed to see in one or two clicks from any other page, on both phone and computer widths, and always knows which page they are on. |
| WEB-017 | Boards report temperatures only in °F, and every temperature is stored and sent to boards in °F. Each user shall be able to choose °F or °C for display; the choice is saved with their account (API-034) and shared with the mobile app. When °C is chosen, the website shall convert every temperature it shows (readings, charts, tables, history, alarms, and alert details) and every temperature a user enters (alarm ranges, window open and close temperatures, and zone settings) back to °F before saving. Temperature differences, such as the stage-2 heating differential, convert by scale only, without the 32° offset: × 5/9 from °F to °C for display, and × 9/5 from °C to °F for entered values. Light stays in lux and humidity and moisture in %. | With °C chosen, a stored 68 °F reading shows as 20 °C, and entering a 30 °C window open temperature saves and sends 86 °F. Switching back to °F shows the original values. |

### Navigation user actions

| Requirement | WHEN the user... | THEN the website... |
| --- | --- | --- |
| WEB-016 | Selects a page in the navbar. | Navigates to that page and highlights it as the current page. On phone widths the menu closes. |
| WEB-016 | Selects the menu button on phone widths. | Opens the page list, or closes it if it is open. Selecting outside the list or pressing Escape also closes it. |
| WEB-017 | Chooses °F or °C in their settings. | Saves the choice to their account and shows every temperature on every page in that unit from then on, on the website and in the app. |

### Page topics

Use core topics `dashboard`, `plant`, `environment`, and `alert`, plus narrow
resource topics such as `plant/{id}`. A plant change signals `plant` and the
matching `plant/{id}`. The broad signal identifies the plant when known, so a
list can re-fetch and update that card while preserving the other cards' data
and page state. If the affected item cannot be identified, refresh the list.
Signals are invalidations, not authoritative readings. The remaining
event-to-topic mapping for history and ADMIN views must be finalized during
implementation.

| Page | Subscribes to | Refreshes when |
| --- | --- | --- |
| Every page | `alert` | An alert opens, clears, or is acknowledged (WEB-060). |
| Dashboard | `dashboard` | A zone temperature or humidity is stored (WEB-020), a plant's moisture or error changes (WEB-023), or a board connects or disconnects. |
| Plants | `plant` | Any plant's moisture, error, sensor, or settings change, or a plant is added, deleted, or restored. |
| Add plant | To be mapped | Registered hardware changes or a sensor becomes available or assigned, so the choices stay current. |
| Plant history | `plant` | A plant is added, deleted, restored, or renamed. |
| Plant detail | `plant/{id}` | Only that plant's moisture, error, sensor, or settings change, or that plant is deleted or restored. |
| Environment | `environment` | Any zone measurement, equipment state, zone setting, window state or mode, or alarm changes, or an alarm triggers or clears. |
| History | The shown data type, narrowed by the selected zone, plant, or device | New data arrives for the rolling last seven days. |
| Full History | No history subscription | History remains a snapshot from when the page was opened; the global alert indicator still follows its usual subscription. |
| ADMIN diagnostics | `diagnostics` (ADMIN only) | A board's state, latest message, or stored connection configuration changes (WEB-074), a connection event or unparsed line is stored, or the database link changes. |
| Devices | To be mapped | A board or device is added, edited, enabled, disabled, or removed, its assignment changes, or a board connects or disconnects. |
| Config | To be mapped | Only the shown board or device changes: its settings, enabled state, latest reading, connection state, or error history. |

## Dashboard

| ID | Requirement | Acceptance condition |
| --- | --- | --- |
| WEB-020 | The dashboard shall display current temperature and humidity separately for each zone, with units and correct zone labels. Daily day and night averages over the last 30 days shall remain separate per zone, with correctly labelled lines in the grid/chart and expandable or collapsible zone history sections, viewed in seven-day windows. Prefer scrolling within the chart to move through history; if chart scrolling is not practical, provide Previous and Next buttons. | A user can identify each zone's current values and history without mistaking another zone's readings for its own. |
| WEB-021 | Day and night shall be split by that date's stored sunrise and sunset. Where a date has no sun times, the split shall fall back to 06:00–18:00 local time, and those days shall be marked. | Each day's day and night averages match the sun times the boards were using. |
| WEB-022 | The dashboard shall show today's sunrise and sunset and the current time. | A user can see today's daylight window at a glance. |
| WEB-023 | The dashboard shall summarize anything needing attention: open alerts and board errors, disconnected boards, and plants out of their moisture range. | A user opening the site sees problems without visiting each page. |

### User actions

The dashboard is read-only. Its only dashboard-specific action is navigating
the chart history.

| Requirement | WHEN the user... | THEN the dashboard... |
| --- | --- | --- |
| WEB-020 | Scrolls within a history chart to other days, or selects Previous or Next to change weeks when using buttons. | Shows the selected dates and their day and night averages in that chart and its matching table, within the last 30 days. The current temperature and humidity above the charts still show the latest readings, not values from the selected dates. |

## Plants

| ID | Requirement | Acceptance condition |
| --- | --- | --- |
| WEB-030 | The Plants page shall list every plant that has not been deleted (WEB-009) as a card showing its image, name, assigned sensor and board when present, current moisture as a percent (or raw volts when the sensor is not calibrated), and when it was last updated. | A user can find a plant and see how wet it is. A deleted plant does not appear in the list. |
| WEB-031 | Plants with a board error, no sensor, a disabled sensor, no reading yet, or no reading for over a day shall be flagged in the list. | A failing or unattended plant stands out in the list. |
| WEB-032 | Authorized users shall be able to add a plant on a separate Add plant page, opened from an Add button on the Plants page. On that page they choose a free calibrated moisture sensor and set the desired moisture range, valve, pump, pot size, and plant type. | The new plant is saved, sent to the board, and appears in the list, with partial failures shown (WEB-013). |
| WEB-039 | Authorized users shall be able to remove a plant from its card on the Plants page, after confirmation (WEB-014). Removing a plant, from this page or from Plant detail (WEB-038), soft deletes it (WEB-009), tells its board to remove its assigned moisture sensor (`rd;p;sensorId`), and marks that sensor available for other plants. | The plant leaves the Plants page and stays on the Plant history page with its history. Its sensor is no longer read and can be chosen for a new plant. A failure to reach the board is shown as a partial failure (WEB-013). |

### User actions

| Requirement | WHEN the user... | THEN the Plants page... |
| --- | --- | --- |
| WEB-030 | Clicks a plant card's title or picture. | Navigates to that plant's Plant detail page. |
| WEB-039 | Clicks Remove on a plant card. | Asks for confirmation. If the user confirms, the plant is soft deleted, its board stops reading its moisture sensor, that sensor is marked available, and the plant leaves the list. If the user cancels, nothing changes. |
| WEB-032 | Clicks Add. | Navigates to the Add plant page. |

## Plant history

| ID | Requirement | Acceptance condition |
| --- | --- | --- |
| WEB-033 | The Plant history page shall list every plant, current and deleted, with its name, available board and sensor information, and whether it is active or deleted, and when it was added and deleted. The list shall be filterable to active, deleted, or all plants. Each plant shall open its Plant detail page. | A user can find a plant that was deleted months ago. |
| WEB-034 | Authorized users shall be able to restore a deleted plant, after confirmation, with its previous settings and history. The user shall choose an available sensor or restore without one (flagged per WEB-031); a plant is not permanently tied to a board or its previous sensor. Send applicable configuration when a sensor is selected, and never take hardware away from another active plant. | The restored plant appears with its old history; a selected sensor is configured on its board, with partial failures shown (WEB-013). Restoring without a sensor does not send a sensor configuration. |

## Plant detail

| ID | Requirement | Acceptance condition |
| --- | --- | --- |
| WEB-035 | The Plant detail page shall show the plant's picture, name, current moisture, the desired moisture range and whether it is in range, watering enabled state, watering attempts, the assigned moisture sensor, valve, and pump, a 30-day moisture chart with the desired range shown, and a daily summary (readings, minimum, average, maximum, waterings). | A user can see how a plant has been doing and whether it is being watered. |
| WEB-036 | The page shall flag the same conditions as the Plants page (WEB-031): board error, no sensor, a disabled sensor, no reading yet, or no reading for over a day. | A failing or unattended plant is flagged on its own page. |
| WEB-037 | Authorized users shall be able to add or change the plant's picture, rename it, adjust its desired moisture range, enable or disable watering, add, change, or remove its moisture sensor, and clear its board error. Picture and name changes are stored only; the other changes are saved and sent to the board. These controls are available only while the plant is active. | Each change follows the user actions below. Changes sent to the board show their results, including partial failures (WEB-013). |
| WEB-038 | Authorized users shall be able to delete the plant, after confirmation (WEB-014). The delete has the same effect as removing it from the Plants page (WEB-039); afterward the user is returned to the Plants page. Opening a deleted plant's page shall show that the plant was deleted, along with its history, instead of its controls, and shall offer the restore action (WEB-034) to authorized users. | The plant leaves the Plants page, its history is kept, it can no longer be edited until restored, and it remains listed on the Plant history page. |

### User actions

| Requirement | WHEN the user... | THEN the Plant detail page... |
| --- | --- | --- |
| WEB-037 | Selects Add picture (when the plant has none) or Change picture, and chooses an image file. | Uploads the image and shows it on this page and on the plant's card on the Plants page. Nothing is sent to the board. If the file is not an accepted image or the upload fails, the previous picture stays and the error is shown. |
| WEB-037 | Edits the plant's name and saves. | Saves the new name and shows it on this page, the Plants page, and the Plant history page. Nothing is sent to the board. An empty name is rejected before saving. |
| WEB-037 | Changes the low or high desired moisture % and saves. | Rejects values outside 0–100% or a low value not below the high value, without saving or sending anything. Otherwise saves the range, sends `up;sensorId;p;...` when a sensor is assigned, and shows the new range on the chart and in the in-range status. |
| WEB-037 | Turns watering on or off. | Saves the setting and, when a sensor is assigned, sends `pe;sensorId;1` (on) or `pe;sensorId;0` (off) to its board. Shows the saved setting and any unsynchronized result. |
| WEB-038 | Selects Delete. | Asks for confirmation. If the user confirms, the plant is removed as described in WEB-039 and the user is returned to the Plants page. If the user cancels, nothing changes. |
| WEB-037 | Selects Add sensor (when the plant has none) or Change sensor, and picks a moisture sensor. | Offers only calibrated moisture sensors that are not assigned to another active plant. Saves the assignment, releases the old sensor if any, removes its board configuration, and configures the new sensor using its database ID and location. Report any unsynchronized board operation as a partial failure. |
| WEB-037 | Selects Remove sensor. | Asks for confirmation. If the user confirms, saves the plant with no sensor, marks the sensor as available, tells the board to remove it (`rd;p;sensorId`), and flags the plant as having no sensor (WEB-036). The plant stays active with its history and settings. If the user cancels, nothing changes. |
| WEB-037 | Selects Clear error on a plant with a board error. | Sends `ce;sensorId` to the assigned sensor's board and shows the error as cleared once the board accepts it. |

## Environment

| ID | Requirement | Acceptance condition |
| --- | --- | --- |
| WEB-040 | For each zone the page shall show current temperature, humidity, and luminosity, and the state of its fans, heating (off, stage 1, stage 2), humidifiers, and lights. | A user can see each zone's conditions and what equipment is running. |
| WEB-041 | The page shall show each window's last reported movement direction (front, side, top), whether it is automatic or manual, and whether windows return to automatic at the next day/night change (WEB-049). A movement-start report is not confirmation of the physical position. | A user can see the reported direction and mode without a movement-start event being presented as verified completion. |
| WEB-042 | Authorized users shall be able to open, close, or stop each window, switch each window between automatic and manual, switch all windows between automatic and manual at once, and set each window's open and close temperatures. A window's automatic/manual switch sets both its automatic opening and automatic closing together. Opening or closing a window by button switches that window to manual first, so the board's automatic control does not immediately move it back. | Window commands reach the window board, with results shown (WEB-013). An open temperature not above the close temperature is rejected before sending, matching board error `W001`. |
| WEB-043 | Authorized users shall be able to manually control a zone's cooling, heating stage, and humidifiers, and enable or disable automatic cooling, heating, humidity, and lighting. | Manual and automatic control changes reach the environmental board, with results shown. |
| WEB-044 | Authorized users shall be able to edit a zone's settings: day and night heating and cooling temperatures, stage-2 heating differential and delay, day and night humidity targets, light threshold, and reading intervals. | Invalid heating or cooling set points are rejected before sending, matching board errors `E022` and `E023`. |
| WEB-045 | Authorized users shall be able to add and remove zones, and add and remove the fans, heaters, humidifiers, lights, and sensors in a zone, choosing from registered hardware. | A new zone with its equipment is configured on the board without editing anything by hand. |
| WEB-046 | Each zone shall have a separate day/night schedule for temperature, humidity, and light. For each schedule, authorized users shall choose either automatic (sunrise starts day, sunset starts night, from PAR-031) or manual, where they enter the time day starts and the time night starts. For light, day is when the lights are enabled and night is when they are disabled. The page shall show each schedule's mode and the times currently in effect, with automatic times shown read-only. Only the selected mode's times are ever sent to the board: manual times are sent only while the schedule is set to manual, and sun times only while it is set to automatic. Manual times entered earlier are kept while the schedule is on automatic, so switching back to manual reuses them. | Switching a zone's humidity schedule to manual 07:00/20:00 sends those times to the board, and the daily sun-time update no longer changes them, while its temperature and light schedules on automatic keep following sunrise and sunset. Switching back to automatic sends the current day's sun times. Changes show results per WEB-013. |
| WEB-047 | Authorized users shall be able to create, edit, enable, disable, and delete alarms from the Environment page. An alarm is an acceptable range (low and high) for one measurement: a zone's temperature, humidity, or luminosity, or a plant's moisture. Alarms are not sent to any board; the Controller/API checks each newly stored reading against the enabled alarms (API-031). When a reading goes outside an enabled alarm's range, an alert opens (WEB-060); it closes when a reading returns inside the range. A new alert is not opened for the same alarm while its alert is still open. The page shall list each alarm with its measurement, range, enabled state, and whether it is currently triggered. | An enabled alarm of 50–90 °F for zone 1 opens an alert when zone 1 reads 48 °F and closes it when zone 1 reads 52 °F. A disabled or deleted alarm never opens an alert. |
| WEB-048 | Developers shall see an Add device button on the Environment page that opens the Config page for adding a new device (WEB-085). The button shall be absent for all other users (WEB-015), and the Config page itself is developers only. | A developer can go straight from Environment to adding a device. A regular user does not see the button. |
| WEB-049 | Authorized users shall be able to turn on or off returning windows to automatic at the day/night change. While it is on, at each switch from day to night and night to day, every window in manual is set back to automatic (API-032). Day and night follow the temperature schedule (WEB-046) of the zone the window board is assigned to. While it is off, manual windows stay manual until changed by a user. | With the setting on, a window opened by button in the afternoon is back on automatic after the evening day/night change. With the setting off, it stays manual. |

### User actions

| Requirement | WHEN the user... | THEN the Environment page... |
| --- | --- | --- |
| WEB-042 | Selects Open on a window. | Switches that window to manual if it is automatic (`am;wp;o;0` and `am;wp;c;0`), then sends `cw;wp;o` and shows the reported start of opening without claiming completion. `wp` is `f`, `s`, or `t`. If switching to manual fails, the open command is not sent and the failure is shown. |
| WEB-042 | Selects Close on a window. | Switches that window to manual if it is automatic, then sends `cw;wp;c` and shows the reported start of closing without claiming completion. If switching to manual fails, the close command is not sent and the failure is shown. |
| WEB-042 | Switches a window between automatic and manual. | Saves the mode, sends the window's automatic opening and closing setting to the board (`am;c;o;1` and `am;c;c;1` for automatic, `;0` for manual), and shows the new mode once the board confirms it. |
| WEB-042 | Switches all windows between automatic and manual. | Does the same for the front, side, and top windows, and shows the result for each window, so a failure on one window is visible while the others still change. |
| WEB-047 | Selects Add alarm, chooses a measurement, enters a low and high value, and saves. | Rejects a low value not below the high value, or values outside the measurement's possible range, without saving. Otherwise saves the alarm as enabled and lists it. If the current reading is already outside the range, an alert opens. Nothing is sent to a board. |
| WEB-047 | Selects Edit on an alarm, changes its measurement or its low or high value, and saves. | Rejects an invalid range the same way as Add alarm, without saving and keeping the old values. Otherwise saves the change and checks the current reading against the new settings: an open alert from the alarm closes if the reading is now inside the range, or an alert opens if it is now outside. If the measurement changed, any open alert for the old measurement closes first. Nothing is sent to a board. |
| WEB-047 | Disables or enables an alarm. | Saves the change. A disabled alarm stops opening alerts and any open alert from it closes, marked as closed because the alarm was disabled. Enabling it checks the current reading against its range again. |
| WEB-047 | Selects Delete on an alarm. | Asks for confirmation. If the user confirms, soft deletes the alarm (WEB-009), removes it from the list, and closes any open alert from it, keeping its alert history. If the user cancels, nothing changes. |
| WEB-049 | Turns returning windows to automatic at the day/night change on or off. | Saves the setting and shows it. While on, manual windows go back to automatic at the next day/night change. |
| WEB-048 | Selects Add device (developers only). | Navigates to the Config page with empty inputs for adding a new device or sensor (WEB-085). |

## History

| ID | Requirement | Acceptance condition |
| --- | --- | --- |
| WEB-050 | The History page shall show the rolling last seven days of temperature, humidity, luminosity, plant moisture, window state, equipment state, and alert history as charts and tables, filterable by data type, zone, plant, or device. It shall update live and provide access to Full History. | A new matching reading appears without reloading and the window remains the latest seven days. |
| WEB-051 | Because values are stored only when they change (PAR-023), charts and tables shall treat each value as holding until the next stored change, and shall show periods when the board was disconnected as gaps. | A sensor steady for hours shows as a flat line, not missing data; a disconnection is not drawn as a steady value. |
| WEB-052 | A separate Full History page shall load retained history once on opening and keep it on the client for browsing any stored period with the same filters, charts, and tables. It shall not subscribe to history changes; navigating away discards the data and reopening loads a new snapshot. There is no maximum selectable history range and no export for now. | A user can browse records older than a week, including later pages of results, without new or changed records appearing until the page is reopened. |

## Alarms and alerts

| ID | Requirement | Acceptance condition |
| --- | --- | --- |
| WEB-060 | The website shall show alarms and alerts as in-app banners and list open alerts, including board errors, board disconnections, maintenance pauses, database or parser failures (PAR-017, PAR-027), and triggered alarms. Warnings are shown as warnings and can refresh live, but never generate notification popups, sounds, or vibrations. Notification preferences do not hide in-app alert banners or history. | A board error or outage reaches users on any open page without reloading; a warning refreshes without a notification. |
| WEB-061 | Authorized users shall be able to acknowledge alerts and clear board errors; clearing a board error also sends the board's clear-error command. | A cleared error stops showing as open, and the board is told to clear it. |
| WEB-062 | Alarms are managed on the Environment page (WEB-047). Alerts opened by alarms shall show which alarm and measurement triggered them, the reading, and the alarm's range. | An alert from a zone 1 temperature alarm shows the zone, the reading, and the acceptable range. |
| WEB-063 | Alert and alarm history shall be kept and viewable (WEB-050). | A user can see what went wrong last night after it has cleared. |

## ADMIN diagnostics

Replaces the `testsite-old` Monitor page. ADMIN only.

| ID | Requirement | Acceptance condition |
| --- | --- | --- |
| WEB-070 | For every configured board the page shall show connection state, board ID (PAR-010), whether it has connected since the parser started, and the latest message from each source, keeping a source's error shown until it clears (PAR-025). It shall show whether the parser can reach the database (PAR-027). | A developer can see which boards are connected and what each last reported. |
| WEB-071 | The page shall list recent connect and disconnect events and unparsed lines (raw text, reason, board ID, time since previous read, chunk size), filterable by board (PAR-026). | A developer can diagnose dropped boards and garbled lines. |
| WEB-072 | A developer shall be able to send a test request to a specific sensor or device and see that request's reply, error, or timeout (PAR-019). This is the Test button on the Config page (WEB-086). | Testing one sensor shows that sensor's reply. |
| WEB-073 | A developer shall be able to disable a board's serial connection for hardware replacement and resume it (API-023, API-024). This is the board's Disable button on the Config page (WEB-080). | The page shows a maintenance pause distinctly from a disconnect, and shows when the replacement board connects. |
| WEB-074 | For each board, a developer shall be able to view the board's connection configuration as stored in the database: its board ID, name, type, and baud rate (PAR-021). This is shown on the board's Config page (WEB-085). | A developer can confirm which board ID and baud rate the parser uses for a board without reading the database directly, and the view updates when that configuration changes. |

## Devices and Config

Two ADMIN pages (WEB-006, WEB-015). USER accounts never see links to
them, and direct requests are rejected. Both cover boards as well as devices,
so a board can be disabled for swapping or removed from the same place.

| ID | Requirement | Acceptance condition |
| --- | --- | --- |
| WEB-080 | Developers shall be able to add, edit, enable, disable, and remove boards on the Config page: board ID (its udev symlink path, which is also the port path the parser opens), name, type (plant, environmental, window), and baud rate (PAR-010, PAR-021). Maintenance stops reading and releases the port while retaining sensor settings and assignments; resuming reinitializes the board. Removing a board soft deletes it (WEB-009), flags its devices as having no board, and detaches its sensors from board and port while retaining their plant or zone assignments. No detached device is configured or read. Config and the relevant plant or environment pages show the missing-board/port indicator. | Maintenance retains configuration. After removal, a moisture sensor remains assigned to its plant and a temperature sensor to its zone, but each shows that its board and port are missing. |
| WEB-081 | Developers shall be able to add, edit, enable, disable, and remove devices on the Config page: a name, the board, and its serial bus, IO-expander board, and port or relay. Configure a heater's stage count and, for two stages, the second stage's serial bus, IO-expander board, and relay as well. Device types are moisture sensors, water-level sensors, humidity/temperature sensors (with type and I2C address), luminosity sensors, water pumps, valves, fans, heaters, humidifiers, and lights. Disabling a device keeps it in the database but removes it from its board so it is no longer read or switched; enabling it sends it to the board again. Removing a device soft deletes it and releases any plant or zone assignment. | Registered devices become available to choose when adding plants and zones (WEB-032, WEB-045). A disabled device stops reporting and is shown as disabled. |
| WEB-082 | Developers shall be able to calibrate moisture and water-level sensors on their Config page and store the calibration values. | A sensor can be calibrated and then assigned without touching the board directly. |
| WEB-083 | Developers shall be able to set board-wide settings on a board's Config page: relay-expander counts and plant reading interval. | Board-wide settings are stored and sent to the board. |
| WEB-084 | The Devices page shall list all boards and all devices that are not deleted, grouped into one collapsible category for boards and one per device type (for example temperature/humidity sensors and moisture sensors). Each device entry shall show its name, its board and port (or relay), and the plant or zone it is assigned to, or that it is available. Each board entry shall show its name, board ID, type, and connection state. Disabled boards and devices, and devices with no board, shall be marked as such. Each category shall show its item count and can be collapsed or expanded. The page shall have an Add device button. | A developer finds a device by type, sees where it is plugged in and what uses it, and collapses categories to scroll faster. |
| WEB-085 | The Config page shall show either empty inputs for adding a new board or device, or the current stored values of an existing one, which can be edited and saved. Inputs not needed for the chosen type shall not be shown. | Opening a device from the Devices page shows its stored values; opening Add device shows empty inputs. |
| WEB-086 | The Config page for a device that can be read shall have a Test button that requests a current reading from the board and shows that request's reply, error, or timeout (PAR-019). Moisture commands identify the database sensor ID, not a plant number; `cs;m` can request a reading using the sensor's location and ID. Test shall not be offered for a device that is disabled, has no board, or is on a disabled or disconnected board, and the reason shall be shown. | Pressing Test on a connected temperature or moisture sensor shows its matching reading, error, or timeout. |
| WEB-087 | The Config page shall show a device's last stored reading or state and when it was read. For a board, it shall show its connection state and the latest message from each source (PAR-025). | A developer sees when a sensor last reported without opening History. |
| WEB-088 | The Config page shall show a history table of the board's or device's error codes: code, its description from the command reference, when it occurred, and when it cleared, newest first. | A developer can see that a moisture sensor reported `P007` twice last week and when each cleared. |
| WEB-089 | While a board is disabled, every reading from the devices on it shall show a disabled indicator on every page that shows it, so the last value is not mistaken for a current one. The same applies to a device that is itself disabled, and to a device with no board. | After a plant board is disabled, its plants' moisture on Plants, Plant detail, and Dashboard is marked disabled until the board is enabled again. |

### Devices user actions

| Requirement | WHEN the user... | THEN the Devices page... |
| --- | --- | --- |
| WEB-084 | Collapses or expands a category. | Hides or shows that category's entries, leaving the others as they are. |
| WEB-084 | Selects Add device. | Navigates to the Config page with empty inputs (WEB-085). |
| WEB-084 | Selects a device or board entry. | Navigates to the Config page for that device or board. |

### Config user actions

| Requirement | WHEN the user... | THEN the Config page... |
| --- | --- | --- |
| WEB-085 | Fills in the inputs for a new board or device and saves. | Rejects missing or invalid values, a port or relay already used on that board, or a board ID already registered, without saving. Otherwise saves it, sends a new device to its board if the board is connected, and shows the saved values. A new device starts available, not assigned to anything. |
| WEB-085 | Edits an existing board or device and saves. | Validates the same way, keeping the old values on failure. Otherwise saves the change and sends the updated configuration to the board. Moving a device with no board to a board clears its "no board" flag. |
| WEB-086 | Selects Test. | Sends the device's request command and shows the reply, error, or timeout for that request. |
| WEB-080, WEB-081 | Selects Disable on a device. | Saves it as disabled, removes it from its board, and marks its readings disabled (WEB-089). The button becomes Enable. |
| WEB-080, WEB-081 | Selects Enable on a device. | Saves it as enabled, sends it to its board again, and removes the disabled indicator once the board accepts it. |
| WEB-080 | Selects Disable on a board. | Stops reading from the board's port and releases the port so the board can be safely unplugged (WEB-073), then marks all readings from its devices disabled (WEB-089). The button becomes Enable. |
| WEB-080 | Selects Enable on a board. | Resumes the serial connection; the board is initialized again when it connects (PAR-030), and the disabled indicators are removed. |
| WEB-080 | Selects Remove on a board. | Asks for confirmation. If confirmed, soft deletes the board, flags its devices as having no board, and detaches sensors from board and port while retaining plant or zone assignments. Shows the missing-board/port indication on affected pages and returns to Devices. If canceled, nothing changes. |
| WEB-081 | Selects Remove on a device. | Asks for confirmation. If the user confirms, soft deletes the device, removes it from its board, releases any plant or zone assignment, and returns to the Devices page. If the user cancels, nothing changes. |
| WEB-082 | Calibrates a moisture or water-level sensor. | Requests the relevant readings with `cs` and stores the selected calibration values; the `cs` reply is a reading, not a completed calibration. |

## Sign-in and users

| ID | Requirement | Acceptance condition |
| --- | --- | --- |
| WEB-090 | Every page except sign-in shall require a signed-in user. Normal sign-in uses Google and allows only accounts approved or invited by an ADMIN. During an internet outage, an unexpired valid session continues to work; a user without one may sign in from the trusted local network using their separately enrolled application emergency passkey (API-021). | Opening a protected page without signing in leads to sign-in; an unapproved or disabled account is denied. An approved user with an enrolled emergency passkey can sign in locally without internet. |
| WEB-091 | ADMIN users shall be able to approve or invite, disable, and remove users and assign the ADMIN or USER role. | A role or account change takes effect on the user's next request (API-022), including their live topic subscriptions. |
| WEB-093 | The application shall have at least one special local-recovery account with its own username and password, usable only from the trusted local network. It may add users and set other users' roles; it must not have general ADMIN or USER access or other actions. Its local sign-in must not depend on Google or internet access. | A local recovery sign-in can add a user and set another user's role, but cannot access ordinary pages, subscriptions, device controls, or user-disable/remove operations. Remote sign-in is denied. |
| WEB-092 | Users shall be able to sign out. | After signing out, pages and live updates are no longer available on that device. |

## Reference material

`WEBSITE_SPEC.md`, `testsite-old`, and `ezgreen-web-old` are reference only. They
differ from these requirements in ways that must not carry over:

- The website server reads PostgreSQL directly and connects to the parser's WebSocket server; WEB-003 routes everything through the Controller/API.
- Live updates use server-sent events and a 60-second page refresh; WEB-004 uses a WebSocket relay of Controller/API topics.
- There is no sign-in, user, or permission handling.
- Environment and History use hard-coded data, and alarms have no storage.

## Open decisions

| Topic | Decision still needed |
| --- | --- |
| Live topic mapping | Complete the mapping from stored changes to the agreed core and per-resource topics, including history and ADMIN views. |
| Sign-in setup | Initial ADMIN bootstrap, approved-account onboarding, Google configuration, sessions, secure outage detection, passkey recovery, and HTTPS for the local network. |
| Plant images | Users upload plant pictures (WEB-037). Still needed: where pictures are stored, accepted file types, maximum size, and whether to keep a smaller copy for the Plants page cards and the full-size picture for Plant detail. To be settled closer to finishing the code. |
| Navigation | Final page labels, icons, and grouping in the navbar (WEB-016). |

## Verification expectations

- Playwright tests for each page on phone and computer screen sizes, in light
  and dark appearance.
- Tests that live updates refresh only the pages showing the changed data
  (a plant change refreshes the plant list and that plant, not other plants;
  a stored zone temperature or humidity refreshes the dashboard's current
  values and charts), that leaving a page unsubscribes its topics, that a page
  re-subscribes and re-fetches after its connection returns, and that lost
  connections and unavailable services are shown.
- Tests that navigating dashboard history by chart scroll or fallback buttons
  updates the dates and values in both the chart and its matching table, stays
  within the 30-day range, and leaves the latest temperature and humidity
  displayed prominently above their respective charts.
- Tests that each zone's temperature, humidity, and light schedule can be
  switched between automatic and manual independently, that manual times are
  sent to the board only while the schedule is set to manual, and that
  switching back to automatic sends the current sun times and stops sending
  the manual times.
- Tests that the developer diagnostics configuration view (WEB-074) shows each
  board's stored board ID, name, type, and baud rate, and refreshes
  when they change.
- Tests that with °C chosen every temperature is shown converted, entered
  temperatures and differentials are saved and sent in °F, and the choice
  follows the user to the mobile app (WEB-017).
- Tests that the navbar (WEB-016) appears on every signed-in page, lists only
  the pages the user may open, highlights the current page, stays across the
  top at computer widths, and at phone widths collapses into a menu button
  that opens, closes on selection, outside click, or Escape.
- Tests that unauthorized navigation links, page content, and controls are
  absent from the DOM, and that direct requests for restricted pages, data,
  and actions are rejected by the server.
- Tests that deleting an item removes it from active views without erasing its
  history, and that no permanent-delete action is available to administrators.
- Tests that clicking a plant card's title or picture opens that plant's
  detail page, that Add opens the Add plant page, and that Remove asks for
  confirmation; canceling changes nothing, and confirming soft deletes the
  plant, sends `rd;p;sensorId` to its board, marks its moisture sensor available, and
  removes it from the Plants page (WEB-030, WEB-032, WEB-039).
- Tests for each Plant detail action (WEB-037, WEB-038): picture and name
  changes are saved without board commands and show on the Plants page; an
  invalid moisture range is rejected without sending, and a valid one sends
  `up`; watering on/off sends `pe`; changing the sensor offers only free
  calibrated sensors and frees the old one; removing the sensor asks for
  confirmation, sends `rd;p;sensorId`, frees the sensor, and keeps the plant active
  and flagged; and controls are absent on a deleted plant.
- Tests for each Environment action (WEB-042, WEB-047–049): Open and Close
  switch an automatic window to manual before sending `cw`, and send nothing
  if that fails; the per-window and all-windows automatic/manual switches send
  both `am` settings for each window and show per-window results; adding an
  alarm rejects an invalid range, and an enabled alarm opens one alert when a
  reading leaves its range and closes it when the reading returns; editing an
  alarm rejects an invalid range and keeps the old values, and a saved edit
  opens or closes the alarm's alert to match the current reading; disabling
  or deleting an alarm closes its open alert and stops new ones, and delete
  asks for confirmation; with returning to automatic on, manual windows are
  set to automatic at the next day/night change, and with it off they stay
  manual; and Add device appears only for developers and opens the
  Config page for adding a device.
- Tests for Devices and Config (WEB-080–089): regular users cannot see or
  open either page; Devices groups boards and each device type into
  collapsible categories showing name, board, port, and assignment; Add device
  and entry selection open the Config page in add or view mode; invalid input
  and duplicate ports are rejected; Test shows the reply, error, or timeout
  and is unavailable for disabled or boardless devices; the last reading and
  error history are shown; disabling a board marks its devices' readings
  disabled on every page; and removing a board asks for confirmation and
  flags its devices as having no board.
- Tests that a deleted plant is absent from the Plants page but listed on the
  Plant history page, that restoring it returns it to the Plants page with its
  history and configures the board, and that a restore needing hardware now
  used by another plant requires a replacement choice.
- Tests for action results: confirmed, board error, no reply, and partial
  failure each show distinctly.
- Tests that history treats values as holding until the next change and shows
  disconnections as gaps.
