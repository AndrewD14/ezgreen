import Image from "next/image";

type Plant = {
    id: number;
    name: string;
    moister: number;
    imageUrl?: string;
    error?: string;
};

export default function Plants()
{
    const plants: Plant[] = [
        { id: 1, name: "Tomato", moister: 70.0 },
        { id: 2, name: "Lettuce", moister: 65.0, imageUrl: "plants/lettuce.jpg", error: "Sensor error" },
        { id: 3, name: "Cucumber", moister: 75.0, imageUrl: "plants/cucumber.webp" },
    ];

    const getImageSrc = (imageUrl?: string) => {
        if (!imageUrl) return null;
        return imageUrl.startsWith("/") ? imageUrl : `/${imageUrl}`;
    };

    return (
        <main className="min-h-screen bg-gradient-to-b from-emerald-50 via-white to-lime-50 px-6 py-10 text-zinc-900">
            <section className="mx-auto w-full max-w-6xl">
                <div className="flex flex-wrap items-start justify-between gap-4">
                    <div>
                        <h1 className="text-3xl font-bold tracking-tight text-emerald-900">Plants</h1>
                        <p className="mt-2 text-sm text-emerald-800/80">Live moisture overview by plant</p>
                    </div>

                    <button
                        type="button"
                        className="inline-flex items-center gap-2 rounded-xl bg-emerald-600 px-4 py-2.5 text-sm font-semibold text-white shadow-md shadow-emerald-600/20 transition-all hover:-translate-y-0.5 hover:bg-emerald-700 hover:shadow-lg hover:shadow-emerald-700/25 focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 focus-visible:ring-offset-2"
                    >
                        <span className="text-base leading-none">+</span>
                        Add Plant
                    </button>
                </div>

                <div className="mt-8 grid grid-cols-1 gap-6 sm:grid-cols-2 lg:grid-cols-3">
                    {plants.map((plant) => {
                        const imageSrc = getImageSrc(plant.imageUrl);

                        return (
                            <article
                                key={plant.id}
                                className="group overflow-hidden rounded-2xl border border-emerald-100 bg-white shadow-sm ring-1 ring-black/5 transition-transform duration-200 hover:-translate-y-1 hover:shadow-lg"
                            >
                                <div className="relative h-40 bg-gradient-to-br from-emerald-100 to-lime-100">
                                    {plant.error && (
                                        <div className="absolute inset-x-0 top-0 z-10 border-b border-red-300/70 bg-red-600/95 px-3 py-2 text-xs font-semibold text-white backdrop-blur-sm">
                                            {plant.error}
                                        </div>
                                    )}
                                    {imageSrc ? (
                                        <Image
                                            src={imageSrc}
                                            alt={plant.name}
                                            fill
                                            className="object-cover"
                                            sizes="(max-width: 640px) 100vw, (max-width: 1024px) 50vw, 33vw"
                                        />
                                    ) : (
                                        <div className="flex h-full items-center justify-center">
                                            <span className="rounded-full border border-emerald-200 bg-white/80 px-4 py-2 text-xs font-medium uppercase tracking-wide text-emerald-800">
                                                No image
                                            </span>
                                        </div>
                                    )}
                                </div>

                                <div className="space-y-3 p-5">
                                    <div className="flex items-center justify-between gap-3">
                                        <h2 className="text-lg font-semibold text-zinc-900">{plant.name}</h2>
                                        <button
                                            type="button"
                                            aria-label={`Delete ${plant.name}`}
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

                                    <div>
                                        <div className="mb-1 flex items-center justify-between text-sm">
                                            <span className="text-zinc-600">Moisture</span>
                                            <span className="font-semibold text-emerald-700">{plant.moister.toFixed(1)}%</span>
                                        </div>
                                        <div className="h-2 rounded-full bg-emerald-100">
                                            <div
                                                className="h-2 rounded-full bg-emerald-500 transition-all"
                                                style={{ width: `${Math.min(Math.max(plant.moister, 0), 100)}%` }}
                                            />
                                        </div>
                                    </div>
                                </div>
                            </article>
                        );
                    })}
                </div>
            </section>
        </main>
    );
}