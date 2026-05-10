interface KairosVistaLogoProps {
    className?: string;
}

export function KairosVistaLogo({ className = "" }: KairosVistaLogoProps) {
    return (
        <div
            className={`flex items-center justify-center gap-2 text-[#050C2E] ${className}`}
            aria-label="Kairos Vista"
        >
            <svg
                viewBox="0 0 40 40"
                className="h-7 w-7"
                role="img"
                aria-hidden="true"
            >
                <circle cx="20" cy="20" r="18" fill="#050C2E" />
                <path
                    d="M8.5 22.5c7.3 4.2 11.4 1.1 15.8-4.4 2.2-2.7 4.2-4.5 7.2-4.8"
                    fill="none"
                    stroke="#FFFFFF"
                    strokeLinecap="round"
                    strokeWidth="4.2"
                />
                <path
                    d="M9 28.4c6.8 1.7 12.4-.2 17.6-6.3 1.9-2.2 3.7-3.3 5.8-3.5"
                    fill="none"
                    stroke="#FFFFFF"
                    strokeLinecap="round"
                    strokeWidth="4.2"
                />
            </svg>
            <span className="font-sans text-2xl font-semibold tracking-normal">
                Kairos Vista
            </span>
        </div>
    );
}
