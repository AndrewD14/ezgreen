# Website Design

Status: Draft for review. This design translates the
[Website Requirements](requirements.md) into a page and service structure.
It is not approval of implementation details that remain unresolved.

Tasks: [tasks.md](tasks.md).

Soil-moisture views remain in scope. The backend will support explicitly
configured watering and tank hardware, but website controls for populating
those settings remain out of scope.

## Application boundary

The website is a Next.js App Router application using React, TypeScript, and
Tailwind CSS. Its server-side routes are the client-facing gateway for both
browser pages and the future Android app.

```text
Browser -> Next.js page/server routes -> localhost Controller/API
Android ---------------------------> Next.js client-facing routes
```

The website server does not connect directly to PostgreSQL or the parser.
All protected reads and mutations pass through the Controller/API, which
enforces authorization. The browser never treats a WebSocket refresh signal
as data; it re-fetches through the normal server routes.
Display dates and times in the user's local time and convert schedule inputs
to UTC before submitting them. Board clocks, stored timestamps, and schedule
values use UTC (API-038, PAR-031).

## Rendering and authorization

Server-render or load the minimum data needed for each authorized page through
the website server. Determine permissions using trusted server-side identity
and Controller/API authorization. Omit unauthorized navigation, content, and
controls from the response; never rely on hidden or disabled UI for security.
Direct page, route, action, and topic access must still be rejected server-side.

Plan to use Better Auth with its Google provider and passkey plugin, subject
to verifying the integration against the application's data boundary. Only
accounts approved or invited by an ADMIN may use the application. During an internet outage, an
existing valid session remains usable. A user without one can use a separate
application emergency passkey that was enrolled beforehand, from the trusted
local network only. Both sign-in methods check the account and current roles.
Do not treat a client-supplied forwarding header as proof of local access.

Better Auth documents both Google and passkey support; Auth.js labels its own
WebAuthn provider experimental and does not recommend it for production.
Better Auth's storage integration must be designed and tested without
violating WEB-003: the website uses the Controller/API for account data and
does not connect to PostgreSQL directly. Local passkeys require a stable origin
and HTTPS trusted by client devices; offline use must be tested with the chosen
authenticators. Initial ADMIN bootstrap, onboarding, identity mapping, outage
detection, session and passkey lifecycle, and local HTTPS remain to be designed.
Google sign-in requires internet access. Signing out invalidates the session
and closes the tab's live connection/subscriptions.

ADMIN can access all pages and actions. USER can access normal pages and
controls, including plants, windows, and alarms, but not ADMIN pages or
operations. Former developer-only functionality is ADMIN-only and its
navigation uses ADMIN terminology.

## Navigation and page composition

All signed-in pages share one layout with a navbar (WEB-016). At computer
widths it is a horizontal bar across the top: app name on the left, page
links in the middle, and the alert indicator and account menu (with sign-out)
on the right. ADMIN-only pages (Devices, ADMIN diagnostics) and user
management are grouped under an ADMIN menu at the end so the main links stay short.
At phone widths the links collapse behind a menu button that opens a panel
over the page; the alert indicator stays visible beside the button. The
navbar is rendered on the server from the user's permissions, so links the
user cannot open are never sent (WEB-015). Config and Add plant are reached
from their pages rather than the navbar.

The pages are separate feature areas rather than one combined plants page:

- **Dashboard:** current temperature and humidity prominently above their
  respective charts; day/night summaries, sun times, and attention summary.
- **Plants:** active plants only, as cards. A card's title or picture opens a
  separate detail page; authorized users see Add (opens a separate Add plant
  page) and a Remove action on each card.
- **Add plant:** form for a new plant, choosing from available hardware.
- **Plant history:** all plants, including soft-deleted plants, with filters
  and restore actions for authorized users.
- **Plant detail:** readings, moisture target, state, assignments, history, and
  authorized edits; deleted plants show history and restore rather than active
  controls.
- **Environment:** zone readings, equipment and window state, controls,
  independent manual/automatic temperature, humidity, and lighting schedules,
  alarm management, and, for ADMIN users only, an Add device button that opens
  the Config page for adding a device.
- **History:** live rolling last seven days, type/resource filters, and charts
  and tables with held values and gaps during disconnects. Links to Full History.
- **Full History:** any stored time range with the same filters and displays,
  loaded once and kept as a client-side snapshot until the user navigates away.
  Store fetched data in page state and use `useMemo` for derived filters and
  displays; `useMemo` alone is not data storage. Paginate locally. Do not
  subscribe to history or export; the global alert indicator remains live.
  Show loading and transfer errors explicitly rather than displaying a partial
  download as complete.
- **Alerts:** open alerts and history, acknowledgement, and board-error
  clearing.
- **Devices (ADMIN only):** boards and devices in collapsible categories,
  with Add device; each entry opens Config.
- **Config (ADMIN only):** add or view/edit one board or device, with
  Test, last reading, enable/disable, remove, calibration, and error history.
- **ADMIN diagnostics:** connection events and unparsed lines.
- **User management:** restricted area for users and permissions.

Exact navigation labels, icons, and grouping remain open. The user-facing
pages must work at phone and computer widths.

### Dashboard history navigation (WEB-020)

Keep the selected history window separate from the current readings. A chart
and its matching table use the same selected dates, so the table follows
whichever days the chart displays. Show seven days at a time within the
30-day history. Prefer horizontal scrolling within the chart without
interfering with vertical page scrolling. If chart scrolling is not practical,
use Previous and Next buttons to move between weeks within the same range.

### Plant removal (WEB-039)

Removing a plant from the Plants card and deleting it from Plant detail use the
same server operation. After the user confirms, the Controller/API in one
database change marks the plant deleted and releases its moisture sensor
assignment so the sensor is listed as available. It then asks the parser to
send `rd;p;sensorId` to the sensor's board so it stops being read. If the
board command fails or is not confirmed, the result is shown as a partial
failure: the plant stays deleted and the board removal remains visibly
unsynchronized. The board is also brought in line on its next connection,
because initialization sends only configured active sensors (PAR-030).

### Plant detail editing (WEB-037)

Each setting is edited and saved on its own rather than through one large
form, so a failure affects only that change.

| Change | Stored | Board command |
| --- | --- | --- |
| Picture | Image file and reference to it | None |
| Name | Plant name | None |
| Desired moisture range | Low and high % | `up;sensorId;p;bus;board;port;mDry;mWet;mLow;mHigh` |
| Watering on/off | Watering enabled | `pe;sensorId;1` or `pe;sensorId;0` |
| Add or change sensor | Sensor assignment; old sensor released | Remove the old sensor configuration if present; configure the new sensor by its ID |
| Remove sensor | No sensor; sensor released | `rd;p;sensorId` |
| Clear error | Error marked cleared once confirmed | `ce;sensorId` |

Validation (name not empty, moisture range 0–100% with low below high, sensor
free and calibrated) happens on the server before anything is saved or sent.
The server builds sensor commands from the committed assignment, sensor
location, calibration, and plant settings. Boards know the sensor ID, not a
plant identity. Removing a sensor removes that sensor's configuration from the
board while the plant stays active in the database; adding another sensor
configures that sensor on its board. Picture storage location, file types, and
size limits are open.

### Environment controls (WEB-042, WEB-047–049)

Window actions go to the window board, where `c` is the window (`f`, `s`, or
`t`):

| Action | Stored | Board commands |
| --- | --- | --- |
| Open or Close | Window mode set to manual if it was automatic | `am;c;o;0` and `am;c;c;0` if needed, then `cw;c;o` or `cw;c;c` |
| Window automatic/manual | Window mode | `am;c;o;1` and `am;c;c;1` (automatic) or `;0` (manual), then `sa` |
| All windows automatic/manual | Each window's mode | The same pair for `f`, `s`, and `t`, then `sa` |
| Return to automatic at day/night change | On/off setting | None when changed; the Controller/API sends the automatic pair for manual windows at each change |

The `am` command has no reply of its own, so after mode changes the server
sends `sa` and uses the board's `wc;foa;fca;soa;sca;toa;tca` reply
to confirm the modes. Until that reply arrives the mode is shown as
unconfirmed. For Open and Close, the move is sent only after the switch to
manual is sent successfully, so the board does not reverse a user's move on
its next automatic check. The all-windows switch reports each window
separately.

Alarms are stored settings only and never go to a board. The Environment page
lists, adds, edits, enables, disables, and deletes them; the alarm checks and the
alerts they open belong to the Controller/API (see its "Alarms" design). The
Add device button is rendered only for developers and links to the Config page
in add mode; the server still enforces access there.

### Devices and Config (WEB-080–089)

Both pages are developer-only routes; the server rejects other users before
fetching any data. The Devices page is a list of collapsible sections: Boards
first, then one section per device type. Collapsed state is kept only while
the page is open. Entries link to `Config` by board or device ID; Add device
opens `Config` with no ID. The add form asks for the type first and then shows
only the inputs that type needs.
The heater form includes stage count and, for two-stage heaters, the second
stage's bus, expander board, and relay.

| Action | Stored | Board command |
| --- | --- | --- |
| Add or edit device | Device settings | The type's add command (for example `ah`, `al`, `aF`, `aH`, `aL`, `aT`, `aw`); a moisture sensor is sent only once assigned to a plant (`ap`/`up`) |
| Test | Nothing beyond the stored reply | The type's request (`sp`, `sw`, `sh`, `st`, `sl`) or `di;d;#` |
| Disable device | Disabled | The type's remove command (`rd;p`, `rd;v`, `rd;w`, `rd;W`, `rd;F`, `rd;h`, `rd;H`, `rd;l`, `rd;L`, `rd;T`) |
| Enable device | Enabled | The type's add command again |
| Remove device | Deleted; assignment released | The type's remove command |
| Disable or enable board | Maintenance state | None; the parser closes or reopens the port (API-023, API-024), and re-initializes on connect |
| Remove board | Board soft-deleted; devices flagged no board; sensors detached from board and port but retain plant/zone assignments | None; the port is closed |
| Calibrate | Calibration values once reported | `cs;m;...` or `cs;w;...` |

Moisture test and calibration requests use the sensor's database ID and
physical location where required; `cs;m` returns `cs;value;sensorId` without a
timestamp. An unassigned sensor can be set up through calibration (`cs;m;...`).
Error history comes from
stored board error messages for that device, with descriptions taken from
the command reference's error-code tables. Disabled indicators (WEB-089) come
from the flag the Controller/API puts on each reading (API-033), so every page
uses the same rule. A board's disable, enable, or removal signals the topics
of every page that shows its devices' readings.

## Live refresh lifecycle

Reuse one WebSocket per browser tab. The active page owns a set of subscriptions
matching exactly what it displays. List pages subscribe broadly and detail
pages narrowly; the alerts topic is shared across pages.

On route transition, remove the old page's subscriptions and add the new
page's. On socket reconnect, re-subscribe and fetch current data. Coalesce
near-simultaneous invalidation signals for the same view to avoid redundant
fetches. The socket relays Controller/API topics and must never bypass normal
authorization or data routes.

The main topics are `dashboard`, `plant`, `environment`, and `alert`, with
`plant/{id}` for plant detail. When the broad `plant` signal identifies a
plant, update only that plant's card using normal routes and retain the other
cards' data and page state. Re-fetch the list if the affected item is unknown.
Remaining event mapping and permission revocation behavior for existing
sockets are shared with API design.

## Data presentation and actions

Show last-updated timestamps and distinguish connected/live readings from stale
values. Display service unavailability and failed loads explicitly, not as
empty data. Action feedback distinguishes validation rejection, transmission,
board confirmation, board error, no reply, and partial database/board failure.

Mutations that affect both persisted configuration and a board explain which
part succeeded. Destructive actions require confirmation. Every delete is a
soft delete; restore reuses retained history and rejects a conflicting
hardware assignment.

Dashboard day/night calculations use stored sun times and label the
06:00–18:00 fallback when a day's sun times are absent. Sun-time displays link
to sunrise-sunset.org. Current values remain independent of the selected
historical week.

Temperatures (WEB-017) arrive from the server in °F. One shared formatting
module converts them for display using the signed-in user's saved unit:
°C = (°F − 32) × 5/9 for temperatures, and °C = °F × 5/9 for differences such
as the stage-2 differential. Temperature inputs are labeled with the chosen
unit and converted back to °F before they are sent: °F = °C × 9/5 + 32 for
temperatures and °F = °C × 9/5 for differences (a 5 °C differential is sent
as 9 °F). The server, database, and boards only ever see °F. Values are
rounded only for display, never before conversion back.

## Responsive and accessible behavior

Use responsive layouts rather than a separate web application for phones.
On narrow screens, prioritize current conditions, status, and primary actions;
present broad tables as stacked records or contained horizontal charts. Follow
system light/dark appearance. Exact breakpoints and accessibility acceptance
details should be settled during visual design, while preserving the explicit
requirements.

## Unresolved design decisions

- Topic names and the mapping of persisted changes to broad/narrow topics.
- Authentication and session method.
- Regular-user page/action permissions.
- Individual alert-to-category mappings and notification presentation.
- Plant image upload/storage (including a smaller copy for cards).
- Final navigation labels, icons, and grouping.

## Requirement traceability

Primary coverage: WEB-001–WEB-092. Android-native screen design belongs to
[Mobile Design](../mobile/design.md); shared data/actions remain governed by
the Controller/API.
