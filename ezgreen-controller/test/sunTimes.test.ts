import pg from "pg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SunTimesUpdater, sunTimesSettingsFromEnv } from "../src/sun/sunTimes.ts";

describe("sun times", () =>
{
  beforeEach(() =>
  {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 0, 1, 12));
    vi.spyOn(console, "info").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() =>
  {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  function fakeDatabase()
  {
    const stored = new Set<string>();
    const pool = new pg.Pool();

    vi.spyOn(pool, "query").mockImplementation(async (sql, params) =>
    {
      if(typeof sql !== "string" || !Array.isArray(params)) throw new Error("unexpected query");
      if(sql.startsWith("SELECT"))
      {
        return { rows: [...stored].filter((day) => day >= params[2] && day <= params[3]).map((day) => ({ day })) };
      }
      if(sql.startsWith("INSERT"))
      {
        stored.add(params[0]);
        return { rows: [] };
      }
      throw new Error("unexpected query");
    });

    return { pool, stored };
  }

  function response(date: string)
  {
    return new Response(JSON.stringify({ date, tzid: "UTC", utc_offset: "+00:00", sun_status: "normal",
      sunrise: new Date(`${date}T06:00:00`).toISOString(), sunset: new Date(`${date}T18:00:00`).toISOString() }));
  }

  it("requires both coordinates when sun-times fetching is configured", () =>
  {
    expect(sunTimesSettingsFromEnv({})).toBeNull();
    expect(() => sunTimesSettingsFromEnv({ LATITUDE: "", LONGITUDE: "10" })).toThrow("both");
    expect(sunTimesSettingsFromEnv({ LATITUDE: "0", LONGITUDE: "10" })).toEqual({ lat: 0, lng: 10 });
  });

  it("fetches 30 missing days and only the new day after the date rolls over", async () =>
  {
    const { pool, stored } = fakeDatabase();
    const fetchMock = vi.fn(async (url: URL) => response(url.searchParams.get("date")!));

    vi.stubGlobal("fetch", fetchMock);
    const updater = new SunTimesUpdater(pool, { lat: 0, lng: 0 }, { batchSize: 30 });

    expect(await updater.sync()).toBe(true);
    expect(stored.size).toBe(30);
    expect(fetchMock).toHaveBeenCalledTimes(30);
    expect(await updater.sync()).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(30);

    vi.setSystemTime(new Date(2026, 0, 2, 12));
    expect(await updater.sync()).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(31);
    expect(stored.has("2026-01-31")).toBe(true);
  });

  it("retries a failed day rather than accepting a response for a different date", async () =>
  {
    const { pool, stored } = fakeDatabase();
    let incorrect = true;
    const fetchMock = vi.fn(async (url: URL) =>
    {
      const date = url.searchParams.get("date")!;
      return response(incorrect && date === "2026-01-01" ? "2026-01-02" : date);
    });

    vi.stubGlobal("fetch", fetchMock);
    const updater = new SunTimesUpdater(pool, { lat: 0, lng: 0 }, { daysAhead: 2, batchSize: 2 });

    expect(await updater.sync()).toBe(false);
    expect([...stored]).toEqual(["2026-01-02"]);
    incorrect = false;
    expect(await updater.sync()).toBe(true);
    expect(stored.has("2026-01-01")).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("retries invalid normal sun times instead of storing them", async () =>
  {
    const { pool, stored } = fakeDatabase();
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ date: "2026-01-01", sun_status: "normal",
        sunrise: "2026-01-01T22:00:00Z", sunset: "2026-01-01T02:00:00Z" })))
      .mockImplementation(async (url: URL) => response(url.searchParams.get("date")!));
    vi.stubGlobal("fetch", fetchMock);
    const updater = new SunTimesUpdater(pool, { lat: 0, lng: 0 }, { daysAhead: 1 });
    expect(await updater.sync()).toBe(false);
    expect(stored.size).toBe(0);
    expect(await updater.sync()).toBe(true);
    expect(stored.has("2026-01-01")).toBe(true);
  });

  it("schedules a retry after a network failure", async () =>
  {
    const { pool, stored } = fakeDatabase();
    const fetchMock = vi.fn()
      .mockRejectedValueOnce(new Error("network unavailable"))
      .mockImplementation(async (url: URL) => response(url.searchParams.get("date")!));

    vi.stubGlobal("fetch", fetchMock);
    const updater = new SunTimesUpdater(pool, { lat: 0, lng: 0 }, { daysAhead: 1, retryDelayMs: 1000 });

    await updater.start();
    expect(stored.size).toBe(0);
    await vi.advanceTimersByTimeAsync(1000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(stored.size).toBe(1);
    await updater.stop();
  });

  it("waits for an in-flight update before shutdown and does not reschedule", async () =>
  {
    const { pool, stored } = fakeDatabase();
    let resolveFetch: ((value: Response) => void) | undefined;
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((resolve) => { resolveFetch = resolve; })));
    const updater = new SunTimesUpdater(pool, { lat: 0, lng: 0 }, { daysAhead: 1 });
    const started = updater.start();
    await vi.waitFor(() => expect(resolveFetch).toBeDefined());

    let stopped = false;
    const stopping = updater.stop().then(() => { stopped = true; });
    await Promise.resolve();
    expect(stopped).toBe(false);
    if(!resolveFetch) throw new Error("Fetch did not start");
    resolveFetch(response("2026-01-01"));
    await Promise.all([started, stopping]);
    expect(stored.has("2026-01-01")).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});
