export default function Humidity()
{
    const data = [
        { id: 1, timestamp: "2024-06-01T12:00:00Z", value: 60.5, alarm: false },
        { id: 2, timestamp: "2024-06-02T12:00:00Z", value: 58.2, alarm: true },
        { id: 3, timestamp: "2024-06-03T12:00:00Z", value: 62.8, alarm: false },
        { id: 4, timestamp: "2024-06-04T12:00:00Z", value: 55.1, alarm: true },
        { id: 5, timestamp: "2024-06-05T12:00:00Z", value: 63.3, alarm: false },
        { id: 6, timestamp: "2024-06-06T12:00:00Z", value: 57.9, alarm: true },
        { id: 7, timestamp: "2024-06-07T12:00:00Z", value: 61.0, alarm: false }
    ];

    return (
        <main className="min-h-screen bg-gradient-to-b from-sky-50 via-white to-cyan-50 px-6 py-10 text-zinc-900">
            <section className="mx-auto w-full max-w-5xl">
                <h1 className="text-3xl font-bold tracking-tight text-sky-900">Humidity History</h1>
                <p className="mt-2 text-sm text-sky-800/80">Recorded humidity readings over time</p>

                <div className="mt-6 overflow-hidden rounded-2xl border border-sky-100 bg-white shadow-sm ring-1 ring-black/5">
                    <div className="overflow-x-auto">
                        <table className="min-w-full text-left">
                            <thead>
                                <tr className="border-b border-sky-100 bg-sky-50/80">
                                    <th className="px-5 py-3.5 text-xs font-semibold uppercase tracking-wide text-sky-900">#</th>
                                    <th className="px-5 py-3.5 text-xs font-semibold uppercase tracking-wide text-sky-900">Timestamp</th>
                                    <th className="px-5 py-3.5 text-xs font-semibold uppercase tracking-wide text-sky-900">Humidity (%)</th>
                                    <th className="px-5 py-3.5 text-xs font-semibold uppercase tracking-wide text-sky-900">Alarm</th>
                                </tr>
                            </thead>
                            <tbody className="divide-y divide-sky-50">
                                {data.map((entry) => (
                                    <tr key={entry.id} className="transition-colors hover:bg-sky-50/50">
                                        <td className="px-5 py-4 text-sm text-zinc-400">{entry.id}</td>
                                        <td className="px-5 py-4 text-sm tabular-nums text-zinc-600">
                                            {new Date(entry.timestamp).toLocaleString()}
                                        </td>
                                        <td className="px-5 py-4 text-sm font-semibold text-sky-900">
                                            {entry.value.toFixed(1)}%
                                        </td>
                                        <td className="px-5 py-4">
                                            {entry.alarm
                                                ? <span className="rounded-full bg-red-100 px-2.5 py-1 text-xs font-semibold text-red-700">Alarm</span>
                                                : <span className="rounded-full bg-emerald-100 px-2.5 py-1 text-xs font-semibold text-emerald-700">OK</span>
                                            }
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