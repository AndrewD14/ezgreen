# EzGreen Website Spec

**Historical prototype reference only.** This file records the earlier
`ezgreen-web-old`/`testsite-old` architecture and is not the target contract.
In particular, its direct PostgreSQL access, parser WebSocket, plant-number
commands, and local-time assumptions are obsolete. Use the current
[website requirements](website/requirements.md),
[website design](website/design.md), and
[serial command reference](GreenhouseCommands.md) instead.

Reference for what the greenhouse website does and how it talks to the backend. Features come from the
earlier website UI prototype; the data plumbing comes from `testsite`. It
preserves historical context rather than describing current target behavior.

## Stack

- Next.js 16 (App Router), React 19, TypeScript, Tailwind CSS v4.
- Charts: `react-apexcharts` / `apexcharts` (client component, `dynamic(..., { ssr: false })`).
- Postgres via `pg` (server only). WebSocket client via `ws` (server only).
- Fonts: Geist Sans / Geist Mono through `next/font`.

## Theme

One palette for every page; dark and light follow the OS (`prefers-color-scheme`), no in-app toggle. Pages must use
only the semantic tokens from `src/app/globals.css` (never raw `gray-*` / `sky-*` / `dark:` classes):

| Token (Tailwind class)                 | Use                                              |
| -------------------------------------- | ------------------------------------------------ |
| `background` / `foreground`            | page background, body text                       |
| `surface` / `surface-2`                | cards, table heads, nested panels                |
| `border`                               | card borders, dividers, toggle track             |
| `muted`                                | secondary text, labels                           |
| `accent` / `accent-fg`                 | emerald brand: nav active, primary buttons, toggles |
| `day` / `night`                        | the two chart series and matching table columns  |
| `success` / `warning` / `danger` / `info` | status badges and banners                     |

Soft fills use opacity modifiers (`bg-success/15 text-success`). Shared primitives live in `src/components/ui.tsx`:
`Page` (full viewport width, `px-6 py-10`), `PageHeader`, `Section` (pass `className=""` to drop the default
`mt-10`), `Card` (`padded={false}` for edge-to-edge images), `TableCard` (bordered, scrollable table shell),
`Badge`, `Banner`, `Label`.
Icons are inline SVGs with `currentColor` (`src/components/icons.tsx`); no image files for icons.
`src/lib/theme.ts` exposes `useColorScheme()` / `cssToken()` for libraries that cannot read CSS variables
(ApexCharts). All pages and the navbar are full width; there is no centred max-width column.
DB-backed pages are async server components with `export const dynamic = "force-dynamic"`, wrap their queries in
try/catch and show a danger `Banner` on failure, and mount `AutoRefresh` when the data changes continuously.

## Navigation

Sticky frosted-glass header (`src/components/Navbar.tsx`, client component, rendered in `layout.tsx`). Brand "EzGreen" in accent. Links:

| Label       | Route           |
| ----------- | --------------- |
| Dashboard   | `/`             |
| Plants      | `/plants`       |
| Environment | `/environments` |
| History     | `/history`      |
| Monitor     | `/monitor`      |

Active link = `pathname === "/"` for home, otherwise `pathname.startsWith(href)`.

## Pages

Pages marked *(implemented)* exist in `testsite`. All prototype pages have been migrated; Dashboard, Plants and
Monitor read Postgres, Environment and History are still placeholder data.

### Dashboard — `/` (implemented, reads Postgres)

`src/app/page.tsx` (async server component, `force-dynamic`) loads **30 days** via
`dayNightSeries("temperature" | "humidity", 30)` in `src/lib/dashboard/queries.ts` (DTOs in
`src/lib/dashboard/dashboardDto.ts`) and renders two `DayNightCard`s (`src/components/DayNightCard.tsx`, client).
`AutoRefresh` (`src/components/AutoRefresh.tsx`) calls `router.refresh()` every 60 s while the tab is visible.

Header row: title + subtitle on the left; on the right, today's **sunrise / sunset** from `sunToday()` (formatted
in the row's `tzid`, "—" when the parser has not fetched today yet) with the required "Sun times by
sunrise-sunset.org" link, and a live **clock** (`src/components/Clock.tsx`, client, `useSyncExternalStore`
ticking each second in the browser's zone; blank on the server to avoid hydration mismatch).

Two side-by-side cards: **Temperature** (°F) and **Humidity** (%). Each card shows a **7-day window** of the
30 loaded days, newest by default, with ‹ / › buttons that slide the chart and table together by 7 days (each
card scrolls independently; buttons disable at the ends). The window is tracked as an offset from the newest
day so a refresh that adds a new day keeps "latest" on latest. Card contents:

- Three stats: current (live, from the query), avg day and avg night **over the days shown** ("—" when null).
- Range line: "Sep 27 – Oct 3 · 30 days loaded".
- `LineChart` with two smooth series (Day, Night) for the visible days; null = gap.
- Table of the visible days, newest first: Date | Day | Night | Diff. Days that used the fallback split are
  marked `*` with a footnote.
- "No readings in the last 30 days." when the whole series is empty.

**Day/night rule.** Readings are zone rows (`zone IS NOT NULL`) bucketed into local calendar days using the
server's time zone. For each day the daylight window is `sunrise..sunset` from the latest `sun_times` row for that
date; if there is none, **06:00–18:00 local**. "Night" is the remainder of that calendar day (before sunrise and
after sunset). Per-day values are plain averages of zone readings in the window. `current` = mean of each zone's
latest reading among zones that reported in the last 24 h. Window averages are computed client-side from the
visible days. Implemented in one SQL statement (`generate_series` of days → `LEFT JOIN LATERAL sun_times` →
`FILTER`ed averages); partial indexes `<table>_zone_received_at_idx` support the time-range scan.

```ts
interface DayNightSeriesDto
{
  days: string[]; labels: string[];                 // YYYY-MM-DD and "Oct 3"
  day: (number | null)[]; night: (number | null)[]; fromSun: boolean[];
  current: number | null;
}
interface SunTodayDto { day: string; tzid: string; sunrise: string | null; sunset: string | null; dayLength: number | null }
```

`LineChart` (`src/components/LineChart.tsx`) props: `{ data: { dates: string[]; day: (number | null)[]; night: (number | null)[] }; unit: string }`.
Y-axis labels are suffixed with `unit`. Height 300px, toolbar/zoom off, data labels on, shared tooltip, markers
size 5. Series colours, grid and label colours come from the `day` / `night` / `border` / `muted` tokens and
follow the OS scheme.

### Plants — `/plants` (implemented, reads Postgres)

`src/app/plants/page.tsx` (async server component, `force-dynamic`, `AutoRefresh`) renders `listPlants()` from
`src/lib/plants/queries.ts`; DTOs in `src/lib/plants/plantDto.ts`. Images live in `public/plants/*`.

Heading + **Add Plant** button (accent, not wired). Banners: danger when any plant has an open sensor error,
warning when any has no sensor. Auto-fill card grid (`minmax(20rem, 1fr)`). **Each card is a `Link` to
`/plants/[id]`**; there are no buttons on the cards. Per card:

- Image (`next/image`, `fill`, eager) or "No image" chip. Badges over the image: danger "Sensor error P###",
  warning "No sensor", neutral "Sensor off".
- Name, `device · plant N`, "Added <date>".
- Moisture block, one of: accent bar + percent + "Updated <time>"; raw volts when the sensor has no calibration;
  "Waiting for the first reading…"; "Sensor on port N is turned off"; or the dashed warning "No moisture sensor
  attached."

Percent = `(volts − calibration_dry) / (calibration_wet − calibration_dry)`, clamped 0–100, from the attached
`plant_sensors` row; `pm` values are volts. One query (`PLANT_SELECT`): plants ⟕ sensor ⟕ latest reading
⟕ latest open `device_errors` row for `(device, plant)`.

```ts
interface PlantDto
{
  id: number; name: string; imageUrl: string | null;
  device: string; plant: number;                 // identity on the board; joins plant_moisture
  sensor: PlantSensorDto | null;                 // null = no sensor attached
  moisture: { volts: number; percent: number | null; wateringAttempt: number; at: string; stale: boolean } | null;
  error: { id: number; code: string; description: string; receivedAt: string } | null;   // open board error
  moistureLow: number | null; moistureHigh: number | null; wateringEnabled: boolean; createdAt: string;
}
```

### Plant detail — `/plants/[id]` (implemented, reads and writes Postgres)

`src/app/plants/[id]/page.tsx` (async server component, `force-dynamic`, `AutoRefresh`; `notFound()` for bad
ids). Data: `getPlant(id)` and `plantMoistureHistory(plant, 30)`.

- Header: "← Plants" link, name, `device · plant N · added <date>`; **Delete plant** (danger) on the right.
- Alerts (top, in order): danger **sensor error** (code + description + when, with **Clear error**); warning
  "no sensor attached"; warning "sensor is disabled"; warning "has not reported yet"; warning "No reading since
  <time>" when the latest reading is over a day old (`moisture.stale`, computed in SQL).
- Left column: image card; **Current moisture** card (big percent or volts, volts + updated time, target band
  with In/Out of range badge, watering enabled badge, watering attempts, added date).
- Right: **Moisture sensor** card: board, bus / board / port, dry / wet calibration, On/Off badge, **enable /
  disable toggle**, **Remove sensor**.
- **Last 30 days**: `TimeSeriesChart` (`src/components/TimeSeriesChart.tsx`, datetime x-axis, every reading,
  no markers, shaded target band when the plant has a low/high and the sensor is calibrated; y fixed 0–100 for
  percent, volts when uncalibrated).
- **Daily summary** table, newest first: Date | Readings | Min | Avg | Max | Waterings (board counter delta).

Mutations (`src/app/plants/actions.ts`, server actions, SQL in `src/lib/plants/mutations.ts`), all via
`src/components/PlantControls.tsx` (client, `useTransition`, `window.confirm` for destructive ones):

| Action                   | Database                                                   | Board (best-effort) |
| ------------------------ | ---------------------------------------------------------- | ------------------- |
| `deletePlant`            | `DELETE FROM plants` → sensor becomes free; redirect `/plants` | `rp;plant`      |
| `setPlantSensorEnabled`  | `plant_sensors.enabled` via the plant's `plant_sensor_id`  | none (site flag)    |
| `detachPlantSensor`      | `plants.plant_sensor_id = NULL`                            | none                |
| `clearPlantErrors`       | `device_errors.cleared_at = now()` for `(device, plant)`    | `ce;plant`          |

The database is updated first and is the source of truth; a failed board command (parser down, unknown device)
comes back as `boardWarning`, is shown under the button when it is still mounted, and is always `console.warn`ed
on the server. Readings are kept when a plant is deleted.

### Environment — `/environments` (implemented, placeholder data)

`src/app/environments/page.tsx` (server component) copied from the prototype with hard-coded data, restyled on the
shared theme primitives.

1. **Overall stats** (3 cards): Temperature, Humidity, Light (lux).
2. **Windows** grid: one card per window with Open/Closed badge, Open and Close buttons, Auto/Manual toggle.
   `{ id, name, status: "Open" | "Closed", auto: boolean }`
3. **Alarm history** table: id | name | value | timestamp.
4. **Alarm settings** cards: name, enabled toggle, delete button.
   `{ id, name, value, enabled }`

Window controls, toggles and deletes are visual only. Alarms have no backing table yet. Overall stats should
come from the latest `temperature` / `humidity` / `luminosity` rows; windows from the not-yet-stored `windowState`.

### History — `/history` (implemented, placeholder data)

`src/app/history/page.tsx` (client component) with the five tab components colocated beside it
(`alarmsHistory.tsx`, `humidityHistory.tsx`, `lightHistory.tsx`, `temperatureHistory.tsx`, `windowHistory.tsx`),
all on hard-coded data. Client-side pill tab switcher (`aria-pressed`, accent when active; no sub-routes). Each
tab renders a `Section` (h2 + subtitle) and a `TableCard`:

| Tab         | Columns                                       |
| ----------- | --------------------------------------------- |
| Alarms      | # \| Type badge \| Message \| Timestamp       |
| Humidity    | # \| Timestamp \| Humidity (%) \| Alarm badge |
| Light       | # \| Timestamp \| Level (lux) \| Alarm badge  |
| Temperature | # \| Timestamp \| Temperature (°F) \| Alarm   |
| Window      | # \| Window name \| Status badge \| Timestamp |

Alarm badge: danger "Alarm" or success "OK". Type badge tones: Temperature warning, Humidity info, Light warning,
Window success. Backed later by `temperature` / `humidity` / `luminosity` plus the missing windows and alarms tables.

### Monitor — `/monitor` (implemented)

Server / device diagnostics page (`src/app/monitor/page.tsx`, client component). Live via SSE (see Backend link).

- Banners: stream lost (danger), web server not linked to parser (warning), database read failed (danger).
- "Waiting for devices…" while the device list is empty.
- `DeviceCard` grid (1 / 2 / 4 columns): one card per configured serial device with status, path, and the latest
  reading per message key. (`sendDeviceCommand` server action exists but has no UI yet.)
- `ServerHistory`: last 200 connect / disconnect events, filterable by device.
- `UnparsedMessages`: last 200 unparsed serial lines with reason, gap and chunk size.
- Re-query throttle per table: readings 2s, connection_events 2s, unparsed_messages 0.5s.

## Backend link (from `testsite`)

Data never travels over the socket; it lives in Postgres. The parser only tells the web server *which table changed*
and streams live device status (which has no table).

```
Arduino --serial--> ezgreen-parser --INSERT--> Postgres <--SELECT-- Next server (server actions)
                         |                                              ^
                         +-------- WebSocket ws://127.0.0.1:8765 -------+   (ParserClient, Node runtime)
                                                                        |
                                              Browser <--SSE-- /api/devices/stream
```

### Parser side (`ezgreen-parser`)

- `PgSink` writes each reading to its table, then `WsSink` broadcasts `invalidate` so the row exists before the
  web re-reads.
- `WsSink` hosts the WebSocket server (default port 8765). On connect it sends the full device list.
- `SunTimesUpdater` (`src/sun/sunTimes.ts`) fills `sun_times` for today + 29 days from
  `https://api.sunrise-sunset.org/v2` when `LATITUDE` / `LONGITUDE` are set. Runs at startup and a minute after
  local midnight; fetches only missing days, 5 requests per batch with a 2s pause, honours `Retry-After` on 429,
  retries in an hour if any day failed. Rows are keyed `(day, lat, lng)` with the env coordinates; old rows are
  never deleted. The web UI must show a visible attribution link to sunrise-sunset.org wherever this data appears.
- Wire protocol (`ezgreen-parser/src/ws/protocol.ts`, mirrored verbatim in
  `testsite/src/lib/connections/parserProtocol.ts` — keep in sync):

```ts
type WireTable = "readings" | "unparsed_messages" | "connection_events";   // "readings" is stale; tables are now per-measurement

// parser -> web
| { type: "devices"; devices: WireDevice[] }
| { type: "status"; device: WireDevice }
| { type: "invalidate"; table: WireTable; device: string }
| { type: "sendResult"; id: string; ok: boolean; error?: string }

// web -> parser
| { type: "send"; id: string; device: string; command: string }
```

### Web server side

- `src/instrumentation.ts` → `register()` starts the singleton `ParserClient` once, Node runtime only.
- `ParserClient` (`src/lib/connections/parserClient.ts`): one `ws` socket to `PARSER_WS_URL`
  (default `ws://127.0.0.1:8765`), exponential reconnect 1s→10s, keeps the live device list in memory,
  emits `devices` / `status` / `invalidate(table, device)` / `link(connected)`. `send(device, command)` resolves
  on the matching `sendResult` or rejects after 5s.
- `src/app/api/devices/stream/route.ts`: SSE endpoint. On open it sends `link` and `devices`; then forwards
  `status`, `link`, and coalesced `invalidate { table }` frames (250ms window). 15s `: ping` heartbeat.
  Ends the stream if the client singleton was replaced by HMR so `EventSource` reconnects.
- Server actions (`src/app/actions.ts`): `getDevices`, `getLatestReadings`, `getConnectionEvents`,
  `getUnparsedMessages`, `sendDeviceCommand(name, command)` (validates known device, non-empty, ≤256 chars).
- `src/lib/db/pg.ts`: `pg.Pool` stored on `globalThis` (HMR-safe), configured from `PGHOST`, `PGPORT`, `PGDB`,
  `PGUSER`, `PGPASS` — same variables as the parser.
- `src/lib/db/queries.ts`: SQL lives here. `latestReadings()` still selects from the removed `readings` table and
  must be rewritten against `plant_moisture` / `temperature` / `humidity` / `luminosity`.

### Browser side

- Opens `EventSource("/api/devices/stream")`.
- `devices` / `status` → replace or patch device state. `link` → show "not connected to parser" banner.
- `invalidate` → schedule a server-action re-query for that table, throttled per table (trailing edge, nothing missed).
- `EventSource` reconnects on its own; the server resends the device list on each connect.

## Postgres tables (`ezgreen-controller/sql/schema.sql`)

| Table               | Purpose                                                          |
| ------------------- | ---------------------------------------------------------------- |
| `plants`            | Plants the user created; `plant_sensor_id` NULL = no sensor attached |
| `plant_sensors`     | Moisture sensor hardware (IT-registered); assigned via `plants.plant_sensor_id` |
| `environment_sensors` | Humidity/temp + luminosity hardware; `sensor_id`/`zone` = assignment |
| `water_level_sensors` | Water level sensor hardware (`aw`), no user assignment            |
| `plant_moisture`    | `pm` messages: device, plant, value, watering_attempt            |
| `temperature`       | `gZ` zone average (canonical); `gt` sensor rows stored but unused |
| `humidity`          | `gH` zone average (canonical); `gh` sensor rows stored but unused |
| `luminosity`        | `gL` zone average (canonical); `gl` sensor rows stored but unused |
| `sun_times`         | One row per (day, lat, lng) from api.sunrise-sunset.org v2; filled by the parser's `SunTimesUpdater` |
| `unparsed_messages` | Lines the parser could not parse                                 |
| `connection_events` | Serial connect / disconnect per device                           |
| `device_errors`     | Board error reports (`P###` plant / `E###` environment) with `plant`, `pump`, `cleared_at` |

All measurement rows carry `device`, `device_time` (Arduino timestamp field) and `received_at`.
The boards average their sensors and report **one value per zone**; every site query reads `zone IS NOT NULL`
rows and ignores sensor rows. Each row has exactly one of `sensor` / `zone` set.
Not stored yet: `zoneFan`, `zoneHeat`, `zoneHumidifier`, `windowState`, `waterLevel`, `deviceInfo`.
`error` messages are stored in `device_errors`; an error is "open" until the site sets `cleared_at`.

### Sensor tables (configuration)

Two-step workflow. **IT registers hardware**: wires a sensor to a board, calibrates it, and adds a row with its
address (`device`, `serial_bus` → IO-expander `board` → `port`) and `enabled`. **Users assign it**: when adding a
plant or environment they pick a free sensor; the site records the assignment, sets `updated_at`, and sends the
matching board command from "Greenhouse Serial Message Formatting". Removing a plant/zone clears the assignment
(and sends `rp` / `rh` / `rl`).

| Table                 | Hardware columns                                  | Assignment                                    | Board command |
| --------------------- | ------------------------------------------------- | --------------------------------------------- | ------------- |
| `plant_sensors`       | bus/board/port, `calibration_dry` / `_wet` (volts, from `cs;m`) | `plants.plant_sensor_id` (FK, unique; free = no plant references it) | `ap;plant;bus;board;port;dry;wet;low;high` |
| `environment_sensors` | `kind` (`humidity_temp` / `luminosity`), `model` (`dht22` / `sht45`, humidity_temp only), bus/board/port, `i2c_address` | `sensor_id` + `zone` on the row (both or neither); free = `zone IS NULL`. Move to a zones table FK when that exists | `ah;id;type;zone;bus;board;port` / `al;id;zone;bus;board;port` |
| `water_level_sensors` | `sensor_id`, bus/board/port                        | none (IT registers it on the board with `aw`)  | `aw;id;bus;board;port` |

All have `enabled`, `created_at`, `updated_at`, `UNIQUE (device, serial_bus, board, port)`.

### `plants`

`id`, `name`, `image_url`, `device` + `plant` (board identity, `UNIQUE`, joins `plant_moisture`),
`plant_sensor_id` (FK → `plant_sensors`, `UNIQUE`, `ON DELETE SET NULL`; **NULL means the plant has no sensor** —
created without one or the sensor was removed — and the Plants / plant detail pages flag it), `moisture_low` /
`moisture_high` (desired band, percent; `ap` mLow/mHigh), `watering_enabled` (`pe`), timestamps.
Valve / pump / pot settings (`pv`) are a later table.

Dev data: `npm run db:seed -- --days 14` in `ezgreen-controller` fills the measurement tables with 14 days of realistic fake
readings (zone rows only), the sensor hardware rows, six plants (one without a sensor, one whose sensor fails
three hours before the end of the window with an open P007 in `device_errors`) under device names prefixed
`seed:` (`--clear` removes them). Use it to exercise the pages before the real boards are connected.

## Open items

- Confirm sensor units (Arduino sends `int(value * 100)`; UI assumes °F and lux).
- Tables for zones/environments, actuators (fan/heat/humidifier/light/pump/valve), windows, alarms.
- IT page to register / calibrate / enable sensors (writes the sensor tables, sends `cs` / `aw`).
- Add / edit Environment and Plant pages that pick a free sensor, record the assignment, and send `az` / `ah` /
  `al` / `ap` / `up`. (Delete, sensor on/off, remove sensor and clear error exist on the plant detail page.)
- Surface `boardWarning` persistently (toast) when the board command fails after the triggering UI unmounts.
- Rename `WireTable` entries to match the new schema in both protocol files.
- Backfill `sun_times` for past days (parser `daysBack` option) so the dashboard stops using the 6–18 fallback
  for history; today onward is already covered.
- Wire the Environment and History pages to real data.
- Likely more indexes once real query patterns are known.
