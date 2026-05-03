import Image from "next/image";

export default function Environments()
{
    const data = {
        windows: [
            { id: 1, name: "top left", status: "Open", auto: true },
            { id: 2, name: "top right", status: "Closed", auto: false },
            { id: 3, name: "top left side", status: "Open", auto: true },
            { id: 4, name: "top right side", status: "Closed", auto: false }
        ],
        overall: {
            temperature: 70.0,
            humidity: 32.0,
            light: 450.0
        },
        alarms: {
            settings: [
                { id: 1, name: "Temp High", value: 80, enabled: true },
                { id: 2, name: "Temp Low", value: 60, enabled: false },
                { id: 3, name: "Humidity High", value: 60, enabled: true },
                { id: 4, name: "Humidity Low", value: 20, enabled: false },
                { id: 5, name: "Light High", value: 800, enabled: true },
                { id: 6, name: "Light Low", value: 200, enabled: false }
            ],
            history: [
                { id: 1, name: "Temp High", value: 82, timestamp: "2024-06-01T14:30:00Z" },
                { id: 2, name: "Humidity Low", value: 18, timestamp: "2024-06-02T09:15:00Z" },
            ]
        }
    }
    return (
        <main className="min-h-screen bg-gradient-to-b from-cyan-50 via-white to-sky-50 px-6 py-10 text-zinc-900">
            <section className="mx-auto w-full max-w-6xl">
                <h1 className="text-3xl font-bold tracking-tight text-sky-900">Environment</h1>
                <p className="mt-2 text-sm text-sky-800/80">Overall status</p>

                <div className="mt-6 grid grid-cols-1 gap-4 sm:grid-cols-3">
                    <article className="rounded-2xl border border-sky-100 bg-white p-5 shadow-sm ring-1 ring-black/5">
                        <p className="text-xs font-semibold uppercase tracking-wide text-zinc-500">Temperature</p>
                        <p className="mt-2 text-3xl font-bold text-sky-900">{data.overall.temperature.toFixed(1)}<span className="ml-1 text-lg font-semibold text-sky-700">°F</span></p>
                    </article>

                    <article className="rounded-2xl border border-sky-100 bg-white p-5 shadow-sm ring-1 ring-black/5">
                        <p className="text-xs font-semibold uppercase tracking-wide text-zinc-500">Humidity</p>
                        <p className="mt-2 text-3xl font-bold text-sky-900">{data.overall.humidity.toFixed(1)}<span className="ml-1 text-lg font-semibold text-sky-700">%</span></p>
                    </article>

                    <article className="rounded-2xl border border-sky-100 bg-white p-5 shadow-sm ring-1 ring-black/5">
                        <p className="text-xs font-semibold uppercase tracking-wide text-zinc-500">Light</p>
                        <p className="mt-2 text-3xl font-bold text-sky-900">{data.overall.light.toFixed(1)}<span className="ml-1 text-lg font-semibold text-sky-700">lux</span></p>
                    </article>
                </div>

                <section className="mt-10">
                    <h2 className="text-xl font-bold tracking-tight text-sky-900">Windows</h2>
                    <p className="mt-1 text-sm text-sky-800/80">Current status by window</p>

                    <div className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
                        {data.windows.map((windowItem) => {
                            const isOpen = windowItem.status.toLowerCase() === "open";

                            return (
                                <article
                                    key={windowItem.id}
                                    className="rounded-2xl border border-sky-100 bg-white p-5 shadow-sm ring-1 ring-black/5"
                                >
                                    <div className="flex items-center justify-between gap-3">
                                        <p className="text-sm font-semibold capitalize text-zinc-900">{windowItem.name}</p>
                                        <div className="flex items-center gap-2">
                                            <button
                                                type="button"
                                                aria-label={`Open ${windowItem.name}`}
                                                title="Open"
                                                className="inline-flex h-10 w-10 items-center justify-center rounded-xl bg-emerald-600 text-white shadow-sm transition-all hover:-translate-y-0.5 hover:bg-emerald-700 hover:shadow-md focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500"
                                            >
                                                <svg
                                                    xmlns="http://www.w3.org/2000/svg"
                                                    viewBox="0 0 24 24"
                                                    fill="none"
                                                    stroke="currentColor"
                                                    strokeWidth="2"
                                                    className="h-5 w-5"
                                                    aria-hidden="true"
                                                >
                                                    <path strokeLinecap="round" strokeLinejoin="round" d="M7 17 17 7M9 7h8v8" />
                                                </svg>
                                            </button>
                                            <button
                                                type="button"
                                                aria-label={`Close ${windowItem.name}`}
                                                title="Close"
                                                className="inline-flex h-10 w-10 items-center justify-center rounded-xl bg-zinc-700 text-white shadow-sm transition-all hover:-translate-y-0.5 hover:bg-zinc-800 hover:shadow-md focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-500"
                                            >
                                                <svg
                                                    xmlns="http://www.w3.org/2000/svg"
                                                    viewBox="0 0 24 24"
                                                    fill="none"
                                                    stroke="currentColor"
                                                    strokeWidth="2"
                                                    className="h-5 w-5"
                                                    aria-hidden="true"
                                                >
                                                    <path strokeLinecap="round" strokeLinejoin="round" d="m7 7 10 10M15 17H7V9" />
                                                </svg>
                                            </button>
                                        </div>
                                    </div>
                                    <div className="mt-4 flex items-center justify-between">
                                        <span className="text-xs uppercase tracking-wide text-zinc-500">Status</span>
                                        <span
                                            className={`rounded-full px-2.5 py-1 text-xs font-semibold ${
                                                isOpen
                                                    ? "bg-emerald-100 text-emerald-800"
                                                    : "bg-zinc-200 text-zinc-700"
                                            }`}
                                        >
                                            {windowItem.status}
                                        </span>
                                    </div>
                                    <div className="mt-2 flex items-center justify-between">
                                        <span className="text-xs uppercase tracking-wide text-zinc-500">Mode</span>
                                        <span
                                            className={`rounded-full px-2.5 py-1 text-xs font-semibold ${
                                                windowItem.auto
                                                    ? "bg-sky-100 text-sky-800"
                                                    : "bg-amber-100 text-amber-800"
                                            }`}
                                        >
                                            {windowItem.auto ? "Auto" : "Manual"}
                                        </span>
                                    </div>
                                </article>
                            );
                        })}
                    </div>
                </section>

                <section className="mt-10">
                    <h2 className="text-xl font-bold tracking-tight text-sky-900">Alarms</h2>
                    <p className="mt-1 text-sm text-sky-800/80">Recent alarm history</p>

                    <div className="mt-4 overflow-hidden rounded-2xl border border-sky-100 bg-white shadow-sm ring-1 ring-black/5">
                        <div className="overflow-x-auto">
                            <table className="min-w-full text-left">
                                <thead className="bg-sky-50/80">
                                    <tr>
                                        <th className="px-4 py-3 text-xs font-semibold uppercase tracking-wide text-sky-900">Alarm</th>
                                        <th className="px-4 py-3 text-xs font-semibold uppercase tracking-wide text-sky-900">Value</th>
                                        <th className="px-4 py-3 text-xs font-semibold uppercase tracking-wide text-sky-900">Timestamp</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {data.alarms.history.map((alarm) => (
                                        <tr key={alarm.id} className="border-t border-sky-100">
                                            <td className="px-4 py-3 text-sm font-medium text-zinc-900">{alarm.name}</td>
                                            <td className="px-4 py-3 text-sm text-zinc-700">{alarm.value}</td>
                                            <td className="px-4 py-3 text-sm text-zinc-700">
                                                {new Date(alarm.timestamp).toLocaleString()}
                                            </td>
                                        </tr>
                                    ))}
                                </tbody>
                            </table>
                        </div>
                    </div>
                </section>

                <section className="mt-10">
                    <h2 className="text-xl font-bold tracking-tight text-sky-900">Alarm Settings</h2>
                    <p className="mt-1 text-sm text-sky-800/80">Current threshold configuration</p>

                    <div className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
                        {data.alarms.settings.map((setting) => (
                            <article
                                key={setting.id}
                                className="rounded-2xl border border-sky-100 bg-white p-5 shadow-sm ring-1 ring-black/5"
                            >
                                <div className="flex items-start gap-3">
                                    <p className="text-sm font-semibold text-zinc-900">{setting.name}</p>

                                    <div className="flex flex-1 justify-center">
                                        <label className="relative inline-flex cursor-pointer items-center">
                                            <input
                                                type="checkbox"
                                                aria-label={`Toggle ${setting.name}`}
                                                defaultChecked={setting.enabled}
                                                className="peer sr-only"
                                            />
                                            <span className="h-6 w-11 rounded-full bg-zinc-300 transition peer-focus-visible:ring-2 peer-focus-visible:ring-sky-500 peer-focus-visible:ring-offset-2 peer-checked:bg-emerald-500 after:absolute after:left-0.5 after:top-0.5 after:h-5 after:w-5 after:rounded-full after:bg-white after:shadow-sm after:transition-transform after:content-[''] peer-checked:after:translate-x-5" />
                                        </label>
                                    </div>

                                    <button
                                        type="button"
                                        aria-label={`Delete ${setting.name}`}
                                        className="inline-flex h-8 w-8 items-center justify-center rounded-full text-zinc-500 transition-colors hover:bg-red-50 hover:text-red-600 focus:outline-none focus-visible:ring-2 focus-visible:ring-red-500"
                                    >
                                        <Image
                                            src="/icons/trash-xmark.svg"
                                            alt=""
                                            width={16}
                                            height={16}
                                            aria-hidden="true"
                                        />
                                    </button>
                                </div>

                                <div className="mt-3 flex items-center justify-between">
                                    <span className="text-xs uppercase tracking-wide text-zinc-500">State</span>
                                    <span
                                        className={`rounded-full px-2.5 py-1 text-xs font-semibold ${
                                            setting.enabled
                                                ? "bg-emerald-100 text-emerald-800"
                                                : "bg-zinc-200 text-zinc-700"
                                        }`}
                                    >
                                        {setting.enabled ? "Enabled" : "Disabled"}
                                    </span>
                                </div>

                                <div className="mt-4 rounded-xl border border-sky-100 bg-sky-50/60 px-3 py-2">
                                    <p className="text-xs uppercase tracking-wide text-zinc-500">Threshold</p>
                                    <p className="mt-1 text-2xl font-bold text-sky-900">{setting.value}</p>
                                </div>
                            </article>
                        ))}
                    </div>
                </section>
            </section>
        </main>
    );
}