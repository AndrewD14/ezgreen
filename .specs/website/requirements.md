# Website Requirements

Status: Draft for review. Confirmed constraints are separated from proposed
behavior and unresolved decisions. This is a target specification; `ezgreen-web`
has no implementation yet.

Companion design: [design.md](design.md).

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
| WEB-006 | Developers shall have administrator access to everything. Regular users shall view data and perform approved actions, with permissions defined per page and feature (API-010). The server enforces permissions (API-022) regardless of what the website renders. |
| WEB-007 | Wherever sun times are shown, the page shall display the attribution link required by sunrise-sunset.org (PAR-029). |
| WEB-008 | Light and dark appearance shall follow the device's setting. |
| WEB-009 | Every delete from the website shall be a soft delete (API-029): the record is removed from active use, but the database row and its history are retained. The website shall not offer permanent deletion, including to administrators. Where a page offers restoring deleted records (such as WEB-034), restoring clears the deleted mark and returns the record to active use. |

## Common behavior

| ID | Requirement | Acceptance condition |
| --- | --- | --- |
| WEB-010 | Each page shall subscribe only to the refresh topics for the data it shows, and re-fetch when one of them is signaled. List pages use broad topics (for example all plants); detail pages use narrow topics (for example one plant). When the user leaves a page, its topics shall be unsubscribed; one live connection per browser tab is reused across pages. After the live connection drops and returns, the page shall re-subscribe and re-fetch without waiting for a signal. See "Page topics" below. | A new reading for plant 3 refreshes the plant list and plant 3's page, but not plant 5's page. After leaving a page, its updates stop arriving. A page left open through a network drop shows current data after reconnecting. |
| WEB-011 | The page shall show when its live connection is lost, and when the Controller/API, parser, or database is unavailable. | A user can tell "no new data" apart from "the website cannot get data". A failed load shows an error, not an empty page. |
| WEB-012 | Values shall show when they were last updated. A value from a disconnected board shall be marked as not live (PAR-024). | A sensor holding steady shows its value as current. A board that stopped reporting is not presented as live. |
| WEB-013 | Action results shall distinguish rejected, sent, confirmed by the board, board-reported error, and no reply, where the Controller/API provides them (API-017). A database change that saved but failed to reach the board shall be shown as a partial failure (API-019). | A user never sees "done" when the board did not confirm or the command did not reach the board. |
| WEB-014 | Destructive actions (deleting plants, zones, or devices; clearing board configuration) shall ask for confirmation. | Nothing is removed from a single accidental click. |
| WEB-015 | The website shall use server-verified permissions to omit navigation links, page content, and controls the signed-in user is not authorized to access, rather than rendering them hidden or disabled. Restricted data shall not be sent to unauthorized clients. | Restricted UI is absent from the DOM. Direct requests for restricted pages, data, or actions are still rejected by the server (WEB-006). |

### Page topics

Guideline: a page subscribes to exactly what it displays. A change signals the
broad topic and the matching narrow topic, so list and detail views both update.
Topic names are illustrative; final names are an open decision.

| Page | Subscribes to | Refreshes when |
| --- | --- | --- |
| Every page | `alerts` | An alert opens, clears, or is acknowledged (WEB-060). |
| Dashboard | `zones/temperature`, `zones/humidity`, `plants`, `boards` | A zone temperature or humidity is stored (WEB-020), a plant's moisture or error changes (WEB-023), or a board connects or disconnects. |
| Plants | `plants` | Any plant's moisture, error, sensor, or settings change, or a plant is added, deleted, or restored. |
| Plant history | `plants` | A plant is added, deleted, restored, or renamed. |
| Plant detail | `plants/{id}` | Only that plant's moisture, error, sensor, or settings change, or that plant is deleted or restored. |
| Environment | `zones`, `windows` | Any zone measurement, equipment state, zone setting, or window state changes. |
| History | The shown data type, narrowed by the selected zone, plant, or device | New data arrives for what is shown, only while the selected range includes now. |
| Developer diagnostics | `boards`, `diagnostics` | A board's state, latest message, or stored connection configuration changes (WEB-074), a connection event or unparsed line is stored, or the database link changes. |
| Administration | `boards`, `hardware` | The board list or registered hardware changes, or a board connects or disconnects. |

## Dashboard

| ID | Requirement | Acceptance condition |
| --- | --- | --- |
| WEB-020 | The dashboard shall display the current greenhouse temperature and humidity in large, prominent text with units above their respective charts. Each measurement's daily day and night averages over the last 30 days shall be shown as a chart and table, viewed 7 days at a time with controls to move back and forward. | A user can read the current temperature above the temperature chart and the current humidity above the humidity chart at a glance. Moving through the history does not change which readings are shown as current. |
| WEB-021 | Day and night shall be split by that date's stored sunrise and sunset. Where a date has no sun times, the split shall fall back to 06:00–18:00 local time, and those days shall be marked. | Each day's day and night averages match the sun times the boards were using. |
| WEB-022 | The dashboard shall show today's sunrise and sunset and the current time. | A user can see today's daylight window at a glance. |
| WEB-023 | The dashboard shall summarize anything needing attention: open alerts and board errors, disconnected boards, and plants out of their moisture range. | A user opening the site sees problems without visiting each page. |

## Plants

| ID | Requirement | Acceptance condition |
| --- | --- | --- |
| WEB-030 | The Plants page shall list every plant that has not been deleted (WEB-009), with its image, name, board and plant number, current moisture as a percent (or raw volts when the sensor is not calibrated), and when it was last updated. Each plant shall open its Plant detail page. | A user can find a plant and see how wet it is. A deleted plant does not appear in the list. |
| WEB-031 | Plants with a board error, no sensor, a disabled sensor, no reading yet, or no reading for over a day shall be flagged in the list. | A failing or unattended plant stands out in the list. |
| WEB-032 | Authorized users shall be able to add a plant from the Plants page, choosing a free calibrated moisture sensor and setting the desired moisture range, valve, pump, pot size, and plant type. | The new plant is saved, sent to the board, and appears in the list, with partial failures shown (WEB-013). |

## Plant history

| ID | Requirement | Acceptance condition |
| --- | --- | --- |
| WEB-033 | The Plant history page shall list every plant, current and deleted, with its name, board and plant number, and whether it is active or deleted, and when it was added and deleted. The list shall be filterable to active, deleted, or all plants. Each plant shall open its Plant detail page. | A user can find a plant that was deleted months ago. |
| WEB-034 | Authorized users shall be able to restore a deleted plant, after confirmation. The plant returns with its previous settings and history and is sent to the board. If any of its previous sensor, valve, pump, or plant number is now used by another active plant or no longer available, the user shall choose a replacement before restoring, or restore the plant without a sensor (flagged per WEB-031). | The restored plant appears on the Plants page with its old history and is configured on the board, with partial failures shown (WEB-013). Restoring never takes hardware away from another active plant. |

## Plant detail

| ID | Requirement | Acceptance condition |
| --- | --- | --- |
| WEB-035 | The Plant detail page shall show the plant's current moisture, the desired moisture range and whether it is in range, watering enabled state, watering attempts, the assigned sensor, valve, and pump, a 30-day moisture chart with the desired range shown, and a daily summary (readings, minimum, average, maximum, waterings). | A user can see how a plant has been doing and whether it is being watered. |
| WEB-036 | The page shall flag the same conditions as the Plants page (WEB-031): board error, no sensor, a disabled sensor, no reading yet, or no reading for over a day. | A failing or unattended plant is flagged on its own page. |
| WEB-037 | Authorized users shall be able to edit the plant's settings, enable or disable watering, change or remove its sensor, and clear its board error. | Each change is saved and sent to the board, with partial failures shown (WEB-013). |
| WEB-038 | Authorized users shall be able to delete the plant, after confirmation (WEB-014). The delete is a soft delete (WEB-009); afterward the user is returned to the Plants page. Opening a deleted plant's page shall show that the plant was deleted, along with its history, instead of its controls, and shall offer the restore action (WEB-034) to authorized users. | The plant leaves the Plants page, its history is kept, it can no longer be edited until restored, and it remains listed on the Plant history page. |

## Environment

| ID | Requirement | Acceptance condition |
| --- | --- | --- |
| WEB-040 | For each zone the page shall show current temperature, humidity, and luminosity, and the state of its fans, heating (off, stage 1, stage 2), humidifiers, and lights. | A user can see each zone's conditions and what equipment is running. |
| WEB-041 | The page shall show each window (front, side, top) as open or closed, and whether its opening and closing are automatic or manual. | A user can see every window's state and mode. |
| WEB-042 | Authorized users shall be able to open, close, or stop windows, set each window's automatic or manual mode, and set its open and close temperatures. | Window commands reach the window board, with results shown (WEB-013). An open temperature not above the close temperature is rejected before sending, matching board error `W001`. |
| WEB-043 | Authorized users shall be able to manually control a zone's cooling, heating stage, and humidifiers, and enable or disable automatic cooling, heating, humidity, and lighting. | Manual and automatic control changes reach the environmental board, with results shown. |
| WEB-044 | Authorized users shall be able to edit a zone's settings: day and night heating and cooling temperatures, stage-2 heating differential and delay, day and night humidity targets, light threshold, and reading intervals. | Invalid heating or cooling set points are rejected before sending, matching board errors `E022` and `E023`. |
| WEB-045 | Authorized users shall be able to add and remove zones, and add and remove the fans, heaters, humidifiers, lights, and sensors in a zone, choosing from registered hardware. | A new zone with its equipment is configured on the board without editing anything by hand. |
| WEB-046 | Each zone shall have a separate day/night schedule for temperature, humidity, and light. For each schedule, authorized users shall choose either automatic (sunrise starts day, sunset starts night, from PAR-031) or manual, where they enter the time day starts and the time night starts. For light, day is when the lights are enabled and night is when they are disabled. The page shall show each schedule's mode and the times currently in effect, with automatic times shown read-only. Only the selected mode's times are ever sent to the board: manual times are sent only while the schedule is set to manual, and sun times only while it is set to automatic. Manual times entered earlier are kept while the schedule is on automatic, so switching back to manual reuses them. | Switching a zone's humidity schedule to manual 07:00/20:00 sends those times to the board, and the daily sun-time update no longer changes them, while its temperature and light schedules on automatic keep following sunrise and sunset. Switching back to automatic sends the current day's sun times. Changes show results per WEB-013. |

## History

| ID | Requirement | Acceptance condition |
| --- | --- | --- |
| WEB-050 | The history page shall show temperature, humidity, luminosity, plant moisture, window state, equipment state, and alert history for a chosen time range, as charts and tables, filterable by zone, plant, or device. | A user can look back at any stored period. |
| WEB-051 | Because values are stored only when they change (PAR-023), charts and tables shall treat each value as holding until the next stored change, and shall show periods when the board was disconnected as gaps. | A sensor steady for hours shows as a flat line, not missing data; a disconnection is not drawn as a steady value. |

## Alarms and alerts

| ID | Requirement | Acceptance condition |
| --- | --- | --- |
| WEB-060 | The website shall show open alerts: board errors, board disconnections, maintenance pauses, database or parser failures (PAR-017, PAR-027), and triggered alarms. New alerts shall appear live. | A board error or outage reaches users on any open page without reloading. |
| WEB-061 | Authorized users shall be able to acknowledge alerts and clear board errors; clearing a board error also sends the board's clear-error command. | A cleared error stops showing as open, and the board is told to clear it. |
| WEB-062 | Authorized users shall be able to create, edit, enable, disable, and delete alarms that trigger when a measurement passes a threshold. | A temperature alarm set above 90 °F triggers when the zone passes 90 °F. |
| WEB-063 | Alert and alarm history shall be kept and viewable (WEB-050). | A user can see what went wrong last night after it has cleared. |

## Developer diagnostics

Replaces the `testsite-old` Monitor page. Developers only.

| ID | Requirement | Acceptance condition |
| --- | --- | --- |
| WEB-070 | For every configured board the page shall show connection state, board ID (PAR-010), whether it has connected since the parser started, and the latest message from each source, keeping a source's error shown until it clears (PAR-025). It shall show whether the parser can reach the database (PAR-027). | A developer can see which boards are connected and what each last reported. |
| WEB-071 | The page shall list recent connect and disconnect events and unparsed lines (raw text, reason, board ID, time since previous read, chunk size), filterable by board (PAR-026). | A developer can diagnose dropped boards and garbled lines. |
| WEB-072 | A developer shall be able to send a test request to a specific sensor or device and see that request's reply, error, or timeout (PAR-019). | Testing one sensor shows that sensor's reply. |
| WEB-073 | A developer shall be able to disable a board's serial connection for hardware replacement and resume it (API-023, API-024). | The page shows a maintenance pause distinctly from a disconnect, and shows when the replacement board connects. |
| WEB-074 | For each board, a developer shall be able to view the board's connection configuration as stored in the database: its board ID, name, type, and baud rate (PAR-021). | A developer can confirm which board ID and baud rate the parser uses for a board without reading the database directly, and the view updates when that configuration changes. |

## Administration

Developers only unless granted otherwise.

| ID | Requirement | Acceptance condition |
| --- | --- | --- |
| WEB-080 | Administrators shall be able to add, edit, enable, disable, and remove boards: board ID (its udev symlink path, which is also the port path the parser opens), name, type (plant, environmental, window), and baud rate (PAR-010, PAR-021). | A new or replacement board is registered without editing files, and the parser connects to it. |
| WEB-081 | Administrators shall be able to register, edit, enable, disable, and remove hardware on a board by its serial bus, IO-expander board, and port or relay: moisture sensors, water-level sensors, humidity/temperature sensors (with type and I2C address), luminosity sensors, water pumps, valves, fans, heaters, humidifiers, and lights. | Registered hardware becomes available to choose when adding plants and zones (WEB-032, WEB-045). |
| WEB-082 | Administrators shall be able to calibrate moisture and water-level sensors from the website and store the calibration values. | A sensor can be calibrated and then assigned without touching the board directly. |
| WEB-083 | Administrators shall be able to set board-wide settings: relay-expander counts and plant reading interval. | Board-wide settings are stored and sent to the board. |

## Sign-in and users

| ID | Requirement | Acceptance condition |
| --- | --- | --- |
| WEB-090 | Every page except sign-in shall require a signed-in user. | Opening any page without signing in leads to sign-in. |
| WEB-091 | Administrators shall be able to create, disable, and remove users and assign their roles and permissions. | A permission change takes effect on the user's next request (API-022), including their live topic subscriptions. |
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
| Topic names | Final topic names and the full mapping from each stored change to its topics (shared with API "Live refresh"). |
| Sign-in method | How users sign in and how sessions work (shared with API open decision "Authentication"). |
| Permission matrix | Which pages and actions regular users may use, per WEB requirement. |
| Alarm rules | What alarms can watch (measurements, equipment, board state), how they repeat or clear, and whether they notify anyone off the website (shared with API "Alerts"). |
| History limits | Longest selectable range, and whether to export history (for example CSV). |
| Units | Whether temperature (°F) and light (lux) units are fixed or user-selectable. |
| Plant images | Whether users upload plant images, and where they are stored. |
| Multiple zones | How the dashboard combines zones: greenhouse-wide averages, per zone, or both. |
| Navigation | Page list and labels for phones and computers, including where Administration and Developer diagnostics appear. |

## Verification expectations

- Playwright tests for each page on phone and computer screen sizes, in light
  and dark appearance.
- Tests that live updates refresh only the pages showing the changed data
  (a plant change refreshes the plant list and that plant, not other plants;
  a stored zone temperature or humidity refreshes the dashboard's current
  values and charts), that leaving a page unsubscribes its topics, that a page
  re-subscribes and re-fetches after its connection returns, and that lost
  connections and unavailable services are shown.
- Tests that the dashboard shows the latest temperature and humidity in large
  text above the matching chart, and that moving between weeks does not change
  those current values.
- Tests that each zone's temperature, humidity, and light schedule can be
  switched between automatic and manual independently, that manual times are
  sent to the board only while the schedule is set to manual, and that
  switching back to automatic sends the current sun times and stops sending
  the manual times.
- Tests that the developer diagnostics configuration view (WEB-074) shows each
  board's stored board ID, name, type, and baud rate, and refreshes
  when they change.
- Tests that unauthorized navigation links, page content, and controls are
  absent from the DOM, and that direct requests for restricted pages, data,
  and actions are rejected by the server.
- Tests that deleting an item removes it from active views without erasing its
  history, and that no permanent-delete action is available to administrators.
- Tests that a deleted plant is absent from the Plants page but listed on the
  Plant history page, that restoring it returns it to the Plants page with its
  history and configures the board, and that a restore needing hardware now
  used by another plant requires a replacement choice.
- Tests for action results: confirmed, board error, no reply, and partial
  failure each show distinctly.
- Tests that history treats values as holding until the next change and shows
  disconnections as gaps.
