"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

const links = [
    { label: "Dashboard",    href: "/" },
    { label: "Plants",       href: "/plants" },
    { label: "Environment",  href: "/environments" },
    { label: "History",      href: "/history" },
];

export default function Navbar()
{
    const pathname = usePathname();

    const isActive = (href: string) =>
        href === "/" ? pathname === "/" : pathname.startsWith(href);

    return (
        <header className="sticky top-0 z-50 border-b border-zinc-200 bg-white/80 backdrop-blur-md">
            <div className="mx-auto flex h-14 w-full max-w-6xl items-center justify-between px-6">
                {/* Logo / brand */}
                <Link href="/" className="text-lg font-bold tracking-tight text-emerald-700 hover:text-emerald-800">
                    EzGreen
                </Link>

                {/* Nav links */}
                <nav className="flex items-center gap-1">
                    {links.map((link) => (
                        <Link
                            key={link.href}
                            href={link.href}
                            className={`rounded-lg px-3 py-1.5 text-sm font-medium transition-colors ${
                                isActive(link.href)
                                    ? "bg-emerald-50 text-emerald-700"
                                    : "text-zinc-600 hover:bg-zinc-100 hover:text-zinc-900"
                            }`}
                        >
                            {link.label}
                        </Link>
                    ))}
                </nav>
            </div>
        </header>
    );
}
