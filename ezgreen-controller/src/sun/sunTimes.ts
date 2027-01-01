import type pg from "pg";

/**
 * Keeps the sun_times table filled for the next N days from https://api.sunrise-sunset.org/v2
 * (attribution required). Runs once a day, fetches missing or invalid days,
 * and never deletes old rows.
 */

const DEFAULT_ENDPOINT = "https://api.sunrise-sunset.org/v2";

export interface SunTimesSettings
{
  lat: number;
  lng: number;
}

export interface SunTimesOptions
{
  /** Days to keep populated, counting today. */
  daysAhead?: number;
  /** Requests sent at once before pausing. */
  batchSize?: number;
  /** Pause between batches. */
  batchPauseMs?: number;
  /** Re-run delay when some days failed to fetch (the regular run is after UTC midnight). */
  retryDelayMs?: number;
  requestTimeoutMs?: number;
  endpoint?: string;
}

interface Interval
{
  begin: string | null;
  end: string | null;
}

interface SunDay
{
  date: string;
  tzid: string;
  utc_offset: string;
  lat: number;
  lng: number;
  sunrise: string | null;
  sunset: string | null;
  solar_noon: string | null;
  day_length: number | null;
  sun_status: "normal" | "midnight_sun" | "polar_night";
  civil_twilight_begin: string | null;
  civil_twilight_end: string | null;
  nautical_twilight_begin: string | null;
  nautical_twilight_end: string | null;
  astronomical_twilight_begin: string | null;
  astronomical_twilight_end: string | null;
  golden_hour?: { morning?: Interval; evening?: Interval };
  blue_hour?: { morning?: Interval; evening?: Interval };
  solar_position?: {
    sunrise_azimuth: number | null;
    sunset_azimuth: number | null;
    solar_noon_azimuth: number | null;
    solar_noon_altitude: number | null;
  };
  moonrise: string | null;
  moonset: string | null;
  moon_phase: string | null;
  moon_illumination: number | null;
}

class RateLimitedError extends Error
{
  readonly retryAfterMs: number;
  constructor(retryAfterMs: number)
  {
    super(`rate limited; retry after ${Math.round(retryAfterMs / 1000)}s`);
    this.retryAfterMs = retryAfterMs;
  }
}

/** Reads LATITUDE/LONGITUDE; returns null when neither is set. */
export function sunTimesSettingsFromEnv(env: NodeJS.ProcessEnv = process.env): SunTimesSettings | null
{
  if(!env.LATITUDE && !env.LONGITUDE) return null;

  if(!env.LATITUDE || !env.LONGITUDE) throw new Error("LATITUDE and LONGITUDE must both be set");

  const lat = Number(env.LATITUDE);
  const lng = Number(env.LONGITUDE);

  if(!Number.isFinite(lat) || lat < -90 || lat > 90) throw new Error(`LATITUDE must be a number between -90 and 90, got "${env.LATITUDE}"`);
  if(!Number.isFinite(lng) || lng < -180 || lng > 180) throw new Error(`LONGITUDE must be a number between -180 and 180, got "${env.LONGITUDE}"`);

  return { lat, lng };
}

/** YYYY-MM-DD in UTC. */
export function utcDay(date: Date): string
{
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, "0");
  const d = String(date.getUTCDate()).padStart(2, "0");

  return `${y}-${m}-${d}`;
}

function addDays(date: Date, days: number): Date
{
  const next = new Date(date);

  next.setUTCDate(next.getUTCDate() + days);

  return next;
}

function msUntilNextUtcMidnight(now: Date): number
{
  const midnight = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));

  return midnight.getTime() - now.getTime();
}

function sleep(ms: number): Promise<void>
{
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class SunTimesUpdater
{
  private readonly pool: pg.Pool;
  private readonly settings: SunTimesSettings;
  private readonly daysAhead: number;
  private readonly batchSize: number;
  private readonly batchPauseMs: number;
  private readonly retryDelayMs: number;
  private readonly requestTimeoutMs: number;
  private readonly endpoint: string;
  private timer: NodeJS.Timeout | null = null;
  private syncing: Promise<boolean> | null = null;
  private running: Promise<void> | null = null;
  private stopped = false;

  constructor(
    pool: pg.Pool,
    settings: SunTimesSettings,
    options: SunTimesOptions = {},
  )
  {
    this.pool = pool;
    this.settings = settings;
    this.daysAhead = options.daysAhead ?? 30;
    this.batchSize = options.batchSize ?? 5;
    this.batchPauseMs = options.batchPauseMs ?? 2000;
    this.retryDelayMs = options.retryDelayMs ?? 60 * 60 * 1000;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 15_000;
    this.endpoint = options.endpoint ?? DEFAULT_ENDPOINT;
  }

  /** Syncs now, then once a day shortly after UTC midnight. */
  start(): Promise<void>
  {
    if(this.running) return this.running;
    this.stopped = false;
    this.running = this.runAndSchedule().finally(() => { this.running = null; });
    return this.running;
  }

  async stop(): Promise<void>
  {
    this.stopped = true;

    if(this.timer) clearTimeout(this.timer);

    this.timer = null;
    await this.running;
  }

  /** Fetches missing or invalid days in [today, today + daysAhead). */
  sync(): Promise<boolean>
  {
    if(!this.syncing)
    {
      this.syncing = this.doSync().finally(() => {
        this.syncing = null;
      });
    }

    return this.syncing;
  }

  private async runAndSchedule(): Promise<void>
  {
    let complete = false;

    try
    {
      complete = await this.sync();
    }
    catch(err)
    {
      console.error("[sun] sync failed:", err instanceof Error ? err.message : err);
    }

    if(this.stopped) return;

    // A minute past midnight so the new 30th day is fetched soon after it comes into range.
    const delay = complete ? msUntilNextUtcMidnight(new Date()) + 60_000 : this.retryDelayMs;

    this.timer = setTimeout(() => {
      this.timer = null;
      void this.start();
    }, delay);
    console.info(`[sun] next check in ${Math.round(delay / 60_000)} min`);
  }

  private async doSync(): Promise<boolean>
  {
    const today = new Date();
    const wanted = Array.from({ length: this.daysAhead }, (_, i) => utcDay(addDays(today, i)));
    const stored = await this.storedDays(utcDay(today), utcDay(addDays(today, this.daysAhead - 1)));
    const missing = wanted.filter((day) => !stored.has(day));

    if(missing.length === 0)
    {
      console.info(`[sun] all ${this.daysAhead} days present`);

      return true;
    }

    console.info(`[sun] fetching ${missing.length} missing or invalid day(s) for ${this.settings.lat},${this.settings.lng}`);

    let failed = 0;

    for(let i = 0; i < missing.length; i += this.batchSize)
    {
      if(i > 0)
      {
        await sleep(this.batchPauseMs);

        if(this.stopped) return false;
      }

      const batch = missing.slice(i, i + this.batchSize);
      const results = await Promise.allSettled(batch.map((day) => this.fetchAndStore(day)));
      let retryAfterMs = 0;

      results.forEach((result, idx) => {
        if(result.status === "fulfilled") return;

        failed++;

        const err = result.reason;

        if(err instanceof RateLimitedError) retryAfterMs = Math.max(retryAfterMs, err.retryAfterMs);

        console.error(`[sun] ${batch[idx]}: ${err instanceof Error ? err.message : err}`);
      });

      if(retryAfterMs > 0) await sleep(retryAfterMs);
    }

    console.info(`[sun] stored ${missing.length - failed}/${missing.length} day(s)`);

    return failed === 0;
  }

  private async storedDays(from: string, to: string): Promise<Set<string>>
  {
    const { rows } = await this.pool.query<{ day: string }>(
      `SELECT to_char(day, 'YYYY-MM-DD') AS day
       FROM sun_times
       WHERE lat = $1 AND lng = $2 AND day BETWEEN $3::date AND $4::date
         AND (sun_status <> 'normal' OR (sunrise IS NOT NULL AND sunset IS NOT NULL AND sunrise < sunset
           AND sunset - sunrise < interval '24 hours'
           AND sunrise >= (day::timestamp AT TIME ZONE 'UTC') - interval '1 day'
           AND sunset < (day::timestamp AT TIME ZONE 'UTC') + interval '2 days'))`,
      [this.settings.lat, this.settings.lng, from, to],
    );

    return new Set(rows.map((row) => row.day));
  }

  private async fetchAndStore(day: string): Promise<void>
  {
    const data = await this.fetchDay(day);

    await this.store(day, data);
  }

  private async fetchDay(day: string): Promise<SunDay>
  {
    const url = new URL(this.endpoint);

    url.searchParams.set("lat", String(this.settings.lat));
    url.searchParams.set("lng", String(this.settings.lng));
    url.searchParams.set("date", day);

    const res = await fetch(url, { signal: AbortSignal.timeout(this.requestTimeoutMs) });

    if(res.status === 429)
    {
      const retryAfter = Number(res.headers.get("retry-after"));

      throw new RateLimitedError(Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : this.batchPauseMs * 5);
    }

    const body = (await res.json().catch(() => null)) as (SunDay & { error?: string; message?: string }) | null;

    if(!res.ok || !body || body.error)
    {
      throw new Error(`HTTP ${res.status}${body?.message ? `: ${body.message}` : ""}`);
    }

    if(body.date !== day) throw new Error(`Response date does not match requested day ${day}`);
    if(body.sun_status !== "normal" && body.sun_status !== "midnight_sun" && body.sun_status !== "polar_night")
      throw new Error("Invalid sun status");
    if(body.sun_status === "normal")
    {
      const timestamp = (value: unknown): Date =>
        typeof value === "string" && /(?:Z|[+-]\d{2}:\d{2})$/i.test(value) ? new Date(value) : new Date(NaN);
      const sunrise = timestamp(body.sunrise);
      const sunset = timestamp(body.sunset);
      const start = Date.parse(`${day}T00:00:00Z`);
      if(!Number.isFinite(sunrise.getTime()) || !Number.isFinite(sunset.getTime()) ||
        sunrise >= sunset || sunset.getTime() - sunrise.getTime() >= 86_400_000 ||
        sunrise.getTime() < start - 86_400_000 || sunset.getTime() >= start + 2 * 86_400_000)
        throw new Error(`Invalid sunrise or sunset for ${day}`);
    }

    return body;
  }

  private async store(day: string, d: SunDay): Promise<void>
  {
    // Store the coordinates we asked for (not the rounded ones echoed back) so the lookup matches.
    const { lat, lng } = this.settings;

    await this.pool.query(
      `INSERT INTO sun_times (
         day, lat, lng, tzid, utc_offset, sun_status,
         sunrise, sunset, solar_noon, day_length,
         civil_twilight_begin, civil_twilight_end,
         nautical_twilight_begin, nautical_twilight_end,
         astronomical_twilight_begin, astronomical_twilight_end,
         golden_hour_morning_begin, golden_hour_morning_end,
         golden_hour_evening_begin, golden_hour_evening_end,
         blue_hour_morning_begin, blue_hour_morning_end,
         blue_hour_evening_begin, blue_hour_evening_end,
         sunrise_azimuth, sunset_azimuth, solar_noon_azimuth, solar_noon_altitude,
         moonrise, moonset, moon_phase, moon_illumination,
         raw
       ) VALUES (
         $1, $2, $3, $4, $5, $6,
         $7, $8, $9, $10,
         $11, $12,
         $13, $14,
         $15, $16,
         $17, $18,
         $19, $20,
         $21, $22,
         $23, $24,
         $25, $26, $27, $28,
         $29, $30, $31, $32,
         $33
       )
       ON CONFLICT (day, lat, lng) DO UPDATE SET
         (tzid, utc_offset, sun_status, sunrise, sunset, solar_noon, day_length,
          civil_twilight_begin, civil_twilight_end, nautical_twilight_begin, nautical_twilight_end,
          astronomical_twilight_begin, astronomical_twilight_end,
          golden_hour_morning_begin, golden_hour_morning_end, golden_hour_evening_begin, golden_hour_evening_end,
          blue_hour_morning_begin, blue_hour_morning_end, blue_hour_evening_begin, blue_hour_evening_end,
          sunrise_azimuth, sunset_azimuth, solar_noon_azimuth, solar_noon_altitude,
          moonrise, moonset, moon_phase, moon_illumination, raw, fetched_at) =
         (EXCLUDED.tzid, EXCLUDED.utc_offset, EXCLUDED.sun_status, EXCLUDED.sunrise, EXCLUDED.sunset,
          EXCLUDED.solar_noon, EXCLUDED.day_length, EXCLUDED.civil_twilight_begin, EXCLUDED.civil_twilight_end,
          EXCLUDED.nautical_twilight_begin, EXCLUDED.nautical_twilight_end,
          EXCLUDED.astronomical_twilight_begin, EXCLUDED.astronomical_twilight_end,
          EXCLUDED.golden_hour_morning_begin, EXCLUDED.golden_hour_morning_end,
          EXCLUDED.golden_hour_evening_begin, EXCLUDED.golden_hour_evening_end,
          EXCLUDED.blue_hour_morning_begin, EXCLUDED.blue_hour_morning_end,
          EXCLUDED.blue_hour_evening_begin, EXCLUDED.blue_hour_evening_end,
          EXCLUDED.sunrise_azimuth, EXCLUDED.sunset_azimuth, EXCLUDED.solar_noon_azimuth, EXCLUDED.solar_noon_altitude,
          EXCLUDED.moonrise, EXCLUDED.moonset, EXCLUDED.moon_phase, EXCLUDED.moon_illumination, EXCLUDED.raw, now())
       WHERE sun_times.sun_status = 'normal' AND
         (sun_times.sunrise IS NULL OR sun_times.sunset IS NULL OR sun_times.sunrise >= sun_times.sunset
          OR sun_times.sunset - sun_times.sunrise >= interval '24 hours'
          OR sun_times.sunrise < (sun_times.day::timestamp AT TIME ZONE 'UTC') - interval '1 day'
          OR sun_times.sunset >= (sun_times.day::timestamp AT TIME ZONE 'UTC') + interval '2 days')`,
      [
        day, lat, lng, d.tzid, d.utc_offset, d.sun_status,
        d.sun_status === "normal" && d.sunrise !== null ? new Date(d.sunrise) : d.sunrise,
        d.sun_status === "normal" && d.sunset !== null ? new Date(d.sunset) : d.sunset, d.solar_noon, d.day_length,
        d.civil_twilight_begin, d.civil_twilight_end,
        d.nautical_twilight_begin, d.nautical_twilight_end,
        d.astronomical_twilight_begin, d.astronomical_twilight_end,
        d.golden_hour?.morning?.begin ?? null, d.golden_hour?.morning?.end ?? null,
        d.golden_hour?.evening?.begin ?? null, d.golden_hour?.evening?.end ?? null,
        d.blue_hour?.morning?.begin ?? null, d.blue_hour?.morning?.end ?? null,
        d.blue_hour?.evening?.begin ?? null, d.blue_hour?.evening?.end ?? null,
        d.solar_position?.sunrise_azimuth ?? null, d.solar_position?.sunset_azimuth ?? null,
        d.solar_position?.solar_noon_azimuth ?? null, d.solar_position?.solar_noon_altitude ?? null,
        d.moonrise, d.moonset, d.moon_phase, d.moon_illumination,
        JSON.stringify(d),
      ],
    );
  }
}
