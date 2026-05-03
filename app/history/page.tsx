"use client";

import { useState } from "react";

import AlarmsHistory     from "./alarms/alarmsHistory";
import HumidityHistory   from "./humidity/humidityHistory";
import LightHistory      from "./light/lightHistory";
import TemperatureHistory from "./temperature/temperatureHistory";
import WindowHistory     from "./window/windowHistory";

const navItems = [
    { label: "Alarms",      key: "alarms" },
    { label: "Humidity",    key: "humidity" },
    { label: "Light",       key: "light" },
    { label: "Temperature", key: "temperature" },
    { label: "Window",      key: "window" },
] as const;

type Tab = typeof navItems[number]["key"];

export default function History()
{
    const [active, setActive] = useState<Tab>("alarms");

    return (
        <main className="min-h-screen bg-gradient-to-b from-slate-50 via-white to-zinc-50 px-6 py-10 text-zinc-900">
            <section className="mx-auto w-full max-w-5xl">
                <h1 className="text-3xl font-bold tracking-tight text-zinc-900">History</h1>
                <p className="mt-2 text-sm text-zinc-500">Browse historical data by category</p>

                {/* Sub-nav */}
                <nav className="mt-6 flex flex-wrap gap-2">
                    {navItems.map((item) => (
                        <button
                            key={item.key}
                            type="button"
                            onClick={() => setActive(item.key)}
                            className={`rounded-full px-4 py-2 text-sm font-semibold transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-500 ${
                                active === item.key
                                    ? "bg-zinc-900 text-white shadow-sm"
                                    : "bg-white text-zinc-600 ring-1 ring-zinc-200 hover:bg-zinc-100"
                            }`}
                        >
                            {item.label}
                        </button>
                    ))}
                </nav>

                <div className="mt-8">
                    {active === "alarms"      && <AlarmsHistory />}
                    {active === "humidity"    && <HumidityHistory />}
                    {active === "light"       && <LightHistory />}
                    {active === "temperature" && <TemperatureHistory />}
                    {active === "window"      && <WindowHistory />}
                </div>
            </section>
        </main>
    );
}

