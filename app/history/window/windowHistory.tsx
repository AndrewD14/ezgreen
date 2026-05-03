export default function Window()
{
    const data = [
        { id: 1, name: "top left", status: "Open", timestamp: "2024-06-01T12:00:00Z" },
        { id: 2, name: "top right", status: "Closed", timestamp: "2024-06-02T12:00:00Z" },
        { id: 3, name: "top left side", status: "Open", timestamp: "2024-06-03T12:00:00Z" },
        { id: 4, name: "top right side", status: "Closed", timestamp: "2024-06-04T12:00:00Z" }
    ];

    return (
        <main className="min-h-screen bg-gradient-to-b from-emerald-50 via-white to-teal-50 px-6 py-10 text-zinc-900">
            <section className="mx-auto w-full max-w-5xl">
                <h1 className="text-3xl font-bold tracking-tight text-emerald-900">Window History</h1>
                <p className="mt-2 text-sm text-emerald-800/80">Recorded window state changes over time</p>

                <div className="mt-6 overflow-hidden rounded-2xl border border-emerald-100 bg-white shadow-sm ring-1 ring-black/5">
                    <div className="overflow-x-auto">
                        <table className="min-w-full text-left">
                            <thead>
                                <tr className="border-b border-emerald-100 bg-emerald-50/80">
                                    <th className="px-5 py-3.5 text-xs font-semibold uppercase tracking-wide text-emerald-900">#</th>
                                    <th className="px-5 py-3.5 text-xs font-semibold uppercase tracking-wide text-emerald-900">Window</th>
                                    <th className="px-5 py-3.5 text-xs font-semibold uppercase tracking-wide text-emerald-900">Status</th>
                                    <th className="px-5 py-3.5 text-xs font-semibold uppercase tracking-wide text-emerald-900">Timestamp</th>
                                </tr>
                            </thead>
                            <tbody className="divide-y divide-emerald-50">
                                {data.map((entry) => {
                                    const isOpen = entry.status.toLowerCase() === "open";
                                    return (
                                        <tr key={entry.id} className="transition-colors hover:bg-emerald-50/50">
                                            <td className="px-5 py-4 text-sm text-zinc-400">{entry.id}</td>
                                            <td className="px-5 py-4 text-sm font-medium capitalize text-zinc-900">{entry.name}</td>
                                            <td className="px-5 py-4">
                                                <span className={`rounded-full px-2.5 py-1 text-xs font-semibold ${isOpen ? "bg-emerald-100 text-emerald-800" : "bg-zinc-200 text-zinc-700"}`}>
                                                    {entry.status}
                                                </span>
                                            </td>
                                            <td className="px-5 py-4 text-sm tabular-nums text-zinc-600">
                                                {new Date(entry.timestamp).toLocaleString()}
                                            </td>
                                        </tr>
                                    );
                                })}
                            </tbody>
                        </table>
                    </div>
                </div>
            </section>
        </main>
    );
}