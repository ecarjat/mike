import { Request, Response, NextFunction } from "express";
import { createClient } from "@supabase/supabase-js";

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

function parseCsvEnv(name: string): string[] {
  return (process.env[name] ?? "")
    .split(",")
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean);
}

function isAllowedEmail(email: string): boolean {
  const allowedEmails = parseCsvEnv("AUTH_ALLOWED_EMAILS");
  const allowedDomains = parseCsvEnv("AUTH_ALLOWED_EMAIL_DOMAINS").map(
    (domain) => domain.replace(/^@/, ""),
  );

  if (allowedEmails.length === 0 && allowedDomains.length === 0) return true;
  if (allowedEmails.includes(email)) return true;

  const domain = email.split("@")[1] ?? "";
  return allowedDomains.includes(domain);
}

export async function requireAuth(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const auth = req.headers.authorization ?? "";
    if (!auth.startsWith("Bearer ")) {
      res
        .status(401)
        .json({ detail: "Missing or invalid Authorization header" });
      return;
    }
    const token = auth.slice(7).trim();

    const supabaseUrl = process.env.SUPABASE_URL ?? "";
    const serviceKey = process.env.SUPABASE_SECRET_KEY ?? "";

    if (!supabaseUrl || !serviceKey) {
      res.status(500).json({ detail: "Server auth is not configured" });
      return;
    }

    const admin = createClient(supabaseUrl, serviceKey, {
      auth: { persistSession: false },
    });
    const { data, error } = await admin.auth.getUser(token);
    if (error) {
      res.status(401).json({ detail: "Invalid or expired token" });
      return;
    }
    if (!data.user) {
      res.status(401).json({ detail: "Invalid or expired token" });
      return;
    }

    const userEmail = data.user.email?.toLowerCase() ?? "";
    if (!isAllowedEmail(userEmail)) {
      res.status(403).json({ detail: "User is not authorized" });
      return;
    }

    res.locals.userId = data.user.id;
    res.locals.userEmail = userEmail;
    res.locals.userMetadata = data.user.user_metadata ?? {};
    res.locals.token = token;
    next();
  } catch (error) {
    console.error("[auth] failed to verify token:", describeError(error));
    if (res.headersSent) {
      next(error);
      return;
    }
    res.status(503).json({ detail: "Authentication service unavailable" });
  }
}
