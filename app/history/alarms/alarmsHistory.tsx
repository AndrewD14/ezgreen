export default function Alarms()
{
    const data = [
        { id: 1, type: "Temperature", message: "Temperature is too high", timestamp: "2024-06-01T12:00:00Z" },
        { id: 2, type: "Humidity", message: "Humidity is too low", timestamp: "2024-06-02T14:30:00Z" },
        { id: 3, type: "Light", message: "Light level is too low", timestamp: "2024-06-03T09:15:00Z" },
        { id: 4, type: "Window", message: "Window is open", timestamp: "2024-06-04T18:45:00Z" },
        { id: 5, type: "Temperature", message: "Temperature is too low", timestamp: "2024-06-05T07:20:00Z" }
    ];

    const typeColors: Record<string, string> = {
        Temperature: "bg-orange-100 text-orange-800",
        Humidity:    "bg-sky-100 text-sky-800",
        Light:       "bg-yellow-100 text-yellow-800",
        Window:      "bg-emerald-100 text-emerald-800",
    };

    return (
        <main className="min-h-screen bg-gradient-to-b from-slate-50 via-white to-zinc-50 px-6 py-10 text-zinc-900">
            <section className="mx-auto w-full max-w-5xl">
                <h1 className="text-3xl font-bold tracking-tight text-zinc-900">Alarm History</h1>
                <p className="mt-2 text-sm text-zinc-500">Recent alarm events across all systems</p>

                <div className="mt-6 overflow-hidden rounded-2xl border border-zinc-200 bg-white shadow-sm ring-1 ring-black/5">
                    <div className="overflow-x-auto">
                        <table className="min-w-full text-left">
                            <thead>
                                <tr className="border-b border-zinc-200 bg-zinc-50">
                                    <th className="px-5 py-3.5 text-xs font-semibold uppercase tracking-wide text-zinc-500">#</th>
                                    <th className="px-5 py-3.5 text-xs font-semibold uppercase tracking-wide text-zinc-500">Type</th>
                                    <th className="px-5 py-3.5 text-xs font-semibold uppercase tracking-wide text-zinc-500">Message</th>
                                    <th className="px-5 py-3.5 text-xs font-semibold uppercase tracking-wide text-zinc-500">Timestamp</th>
                                </tr>
                            </thead>
                            <tbody className="divide-y divide-zinc-100">
                                {data.map((alarm) => (
                                    <tr key={alarm.id} className="transition-colors hover:bg-zinc-50">
                                        <td className="px-5 py-4 text-sm text-zinc-400">{alarm.id}</td>
                                        <td className="px-5 py-4">
                                            <span className={`rounded-full px-2.5 py-1 text-xs font-semibold ${typeColors[alarm.type] ?? "bg-zinc-100 text-zinc-700"}`}>
                                                {alarm.type}
                                            </span>
                                        </td>
                                        <td className="px-5 py-4 text-sm text-zinc-700">{alarm.message}</td>
                                        <td className="px-5 py-4 text-sm tabular-nums text-zinc-500">
                                            {new Date(alarm.timestamp).toLocaleString()}
                                        </td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </div>
                </div>
            </section>
        </main>
    );
}