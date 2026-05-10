"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { supabase } from "@/lib/supabase";
import { Button } from "@/components/ui/button";
import { KairosVistaLogo } from "@/components/kairosvista-logo";
import { useAuth } from "@/contexts/AuthContext";

export default function SignupPage() {
    const router = useRouter();
    const { isAuthenticated, authLoading } = useAuth();
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);

    useEffect(() => {
        if (!authLoading && isAuthenticated) {
            router.replace("/assistant");
        }
    }, [authLoading, isAuthenticated, router]);

    const handleGoogleSignup = async () => {
        setLoading(true);
        setError(null);

        try {
            const { error } = await supabase.auth.signInWithOAuth({
                provider: "google",
                options: {
                    redirectTo: `${window.location.origin}/assistant`,
                    queryParams: {
                        hd: "kairosvista.com",
                    },
                },
            });

            if (error) throw error;
        } catch (error: any) {
            setError(error.message || "An error occurred during Google signup");
            setLoading(false);
        }
    };

    return (
        <div className="flex min-h-dvh flex-col bg-slate-50 text-slate-900">
            <header className="border-b border-slate-800/60 bg-[#0b1123] text-white">
                <div className="mx-auto flex h-16 w-full max-w-6xl items-center justify-between px-4 sm:px-6">
                    <KairosVistaLogo className="text-white" />
                </div>
            </header>

            <main className="mx-auto flex w-full max-w-6xl flex-1 flex-col px-4 py-10 sm:px-6">
                <div className="flex min-h-[60vh] flex-col items-center justify-center gap-6 rounded-xl border border-neutral-800 bg-neutral-950 p-6 text-neutral-50">
                    <div className="w-full max-w-sm rounded-xl border border-neutral-800 bg-neutral-900 p-8 text-center shadow-lg shadow-black/40">
                        <p className="text-sm font-medium uppercase tracking-[0.16em] text-neutral-400">
                            Mike
                        </p>
                        <h1 className="mt-3 text-2xl font-semibold">
                            Sign in to continue
                        </h1>
                        <p className="mt-2 text-sm text-neutral-300">
                            Use your KairosVista Google account to access Mike.
                        </p>
                        <Button
                            type="button"
                            disabled={loading}
                            onClick={handleGoogleSignup}
                            className="mt-6 w-full rounded-md bg-white px-4 py-2 text-sm font-medium text-neutral-900 transition hover:bg-neutral-200"
                        >
                            {loading
                                ? "Redirecting..."
                                : "Continue with Google"}
                        </Button>

                        {error && (
                            <div className="mt-4 rounded border border-red-400/40 bg-red-950/40 p-3 text-sm text-red-200">
                                {error}
                            </div>
                        )}
                    </div>
                    <p className="text-center text-xs text-neutral-400">
                        KairosVista authorized personnel only.
                    </p>
                </div>
            </main>
        </div>
    );
}
