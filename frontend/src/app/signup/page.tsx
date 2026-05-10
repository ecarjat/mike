"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { supabase } from "@/lib/supabase";
import { Button } from "@/components/ui/button";
import { KairosVistaLogo } from "@/components/kairosvista-logo";
import Link from "next/link";
import { SiteLogo } from "@/components/site-logo";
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
        <div className="min-h-dvh bg-white flex items-start justify-center px-6 pt-32 md:pt-40 pb-10 relative">
            <div className="absolute top-4 md:top-8 left-1/2 -translate-x-1/2 flex flex-col items-center gap-3">
                <SiteLogo size="md" className="md:text-4xl" asLink />
                <KairosVistaLogo />
            </div>
            <div className="w-full max-w-md">
                <div className="bg-white border border-gray-200 rounded-2xl p-8 mb-4">
                    <div className="flex justify-between items-center mb-6">
                        <h2 className="text-left text-2xl font-serif">
                            Access Mike
                        </h2>
                        <Link
                            href="/login"
                            className="text-xs font-medium text-gray-500 hover:text-gray-900"
                        >
                            Log in
                        </Link>
                    </div>

                    <Button
                        type="button"
                        disabled={loading}
                        onClick={handleGoogleSignup}
                        className="w-full bg-black hover:bg-gray-900 text-white"
                    >
                        {loading ? "Redirecting..." : "Continue with Google"}
                    </Button>

                    {error && (
                        <div className="mt-4 text-red-600 text-sm bg-red-50 p-3 rounded">
                            {error}
                        </div>
                    )}

                    <div className="mt-4 text-center text-xs text-gray-500">
                        By continuing, you agree to our{" "}
                        <Link
                            href="https://mikeoss.com/terms"
                            target="_blank"
                            rel="noopener noreferrer"
                            className="text-blue-600 hover:underline"
                        >
                            Terms of Use
                        </Link>{" "}
                        and{" "}
                        <Link
                            href="https://mikeoss.com/privacy"
                            target="_blank"
                            rel="noopener noreferrer"
                            className="text-blue-600 hover:underline"
                        >
                            Privacy Policy
                        </Link>
                    </div>
                </div>
                <p className="text-center text-xs text-gray-500 leading-relaxed px-2">
                    KairosVista authorized personnel only.
                </p>
            </div>
        </div>
    );
}
