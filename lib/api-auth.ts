import { timingSafeEqual } from "crypto";
import { auth, clerkClient } from "@clerk/nextjs/server";
import { redirect } from "next/navigation";
import { NextResponse } from "next/server";
import { isAdminRole, type SessionClaims } from "@/lib/roles";

export type AdminSessionStatus = 200 | 401 | 403;

/**
 * Pure decision: no user → 401; admin role in the session claims or in the
 * user's Clerk publicMetadata → 200; otherwise 403.
 */
export function getAdminSessionStatus(
  userId: string | null | undefined,
  sessionClaims: SessionClaims | null | undefined,
  publicMetadataRole?: unknown
): AdminSessionStatus {
  if (!userId) return 401;
  if (isAdminRole(sessionClaims)) return 200;
  return publicMetadataRole === "admin" ? 200 : 403;
}

/**
 * Resolves the current Clerk session's admin status. Uses the session claims
 * when the JWT template exposes the role, otherwise reads publicMetadata from
 * Clerk. Throws if Clerk is unavailable; callers treat that as unauthorized.
 */
export async function resolveAdminSessionStatus(): Promise<AdminSessionStatus> {
  const { userId, sessionClaims } = await auth();
  const fromClaims = getAdminSessionStatus(userId, sessionClaims as SessionClaims | null);
  if (fromClaims !== 403 || !userId) return fromClaims;

  try {
    const client = await clerkClient();
    const user = await client.users.getUser(userId);
    return getAdminSessionStatus(userId, null, user.publicMetadata?.role);
  } catch {
    return 403;
  }
}

/**
 * Server-component guard for admin pages that read service-role data.
 * Dev mode is bypassed like requireAdmin; non-admins are sent to the dashboard.
 */
export async function requireAdminPage(): Promise<void> {
  if (process.env.NODE_ENV === "development") return;

  let status: AdminSessionStatus = 401;
  try {
    status = await resolveAdminSessionStatus();
  } catch {
    // Clerk unavailable — treat as signed out.
  }

  if (status === 401) redirect("/sign-in");
  if (status !== 200) redirect("/dashboard");
}

/** Constant-time comparison so the secret cannot be brute-forced via timing. */
function secretsMatch(provided: string, expected: string): boolean {
  const providedBuffer = Buffer.from(provided);
  const expectedBuffer = Buffer.from(expected);
  return (
    providedBuffer.length === expectedBuffer.length &&
    timingSafeEqual(providedBuffer, expectedBuffer)
  );
}

/**
 * Extracts the automation secret from the places cron/webhook systems can
 * realistically put it:
 *  - `x-admin-secret` header (preferred)
 *  - `Authorization: Bearer <secret>` header (Vercel Cron style)
 *  - `?admin_secret=` or `?secret=` query param (systems that cannot set headers)
 */
function getProvidedAutomationSecret(req: Request): string | null {
  const headerSecret = req.headers.get("x-admin-secret");
  if (headerSecret) return headerSecret;

  const authHeader = req.headers.get("authorization");
  if (authHeader?.startsWith("Bearer ")) {
    return authHeader.slice("Bearer ".length).trim() || null;
  }

  try {
    const url = new URL(req.url);
    return url.searchParams.get("admin_secret") || url.searchParams.get("secret");
  } catch {
    return null;
  }
}

/**
 * Shared guard for admin-only API routes.
 *
 * Allows the request when any of these hold:
 *  - development mode (local testing)
 *  - a valid `x-admin-secret` header matching ADMIN_PROCESS_SECRET (server-to-server)
 *  - a signed-in Clerk user with role "admin" (dashboard clients)
 *
 * Returns a 401/403 response to short-circuit with, or null when authorized.
 */
export async function requireAdmin(req: Request): Promise<NextResponse | null> {
  if (process.env.NODE_ENV === "development") {
    return null;
  }

  const adminSecret = process.env.ADMIN_PROCESS_SECRET?.trim();
  const providedSecret = req.headers.get("x-admin-secret");
  if (adminSecret && providedSecret && secretsMatch(providedSecret, adminSecret)) {
    return null;
  }

  try {
    const status = await resolveAdminSessionStatus();
    if (status === 200) {
      return null;
    }
    if (status === 403) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }
  } catch {
    // Clerk unavailable (e.g. missing keys) — fall through to 401.
  }

  return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
}

/**
 * Guard for automation/webhook routes hit by cron systems and server-to-server
 * callers (no Clerk session available). Accepts ADMIN_PROCESS_SECRET via the
 * `x-admin-secret` header, an `Authorization: Bearer` header, or an
 * `admin_secret`/`secret` query param. A signed-in Clerk user is also accepted
 * so dashboard-triggered calls keep working.
 *
 * Returns a response to short-circuit with (401/500), or null when authorized.
 */
export async function requireAutomationSecret(req: Request): Promise<NextResponse | null> {
  if (process.env.NODE_ENV === "development") {
    return null;
  }

  const adminSecret = process.env.ADMIN_PROCESS_SECRET?.trim();

  if (!adminSecret) {
    // Fail closed: without a configured secret this route would be wide open.
    console.error(
      "[api-auth] ADMIN_PROCESS_SECRET is not configured — rejecting automation request."
    );
    return NextResponse.json(
      { error: "Automation secret is not configured on the server." },
      { status: 500 }
    );
  }

  const providedSecret = getProvidedAutomationSecret(req);
  if (providedSecret && secretsMatch(providedSecret, adminSecret)) {
    return null;
  }

  try {
    const { userId } = await auth();
    if (userId) {
      return null;
    }
  } catch {
    // Clerk unavailable (e.g. missing keys) — fall through to 401.
  }

  return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
}

export type ServerSecretCheck = "ok" | "not_configured" | "unauthorized";

/**
 * Header-only ADMIN_PROCESS_SECRET check (`x-admin-secret` or
 * `Authorization: Bearer`). No query param, no Clerk session, no dev bypass.
 */
export function checkServerSecret(
  headers: Headers,
  expected: string | undefined
): ServerSecretCheck {
  const secret = expected?.trim();
  if (!secret) return "not_configured";

  const bearer = headers.get("authorization")?.match(/^Bearer\s+(.+)$/i)?.[1]?.trim();
  const provided = headers.get("x-admin-secret")?.trim() || bearer;
  return provided && secretsMatch(provided, secret) ? "ok" : "unauthorized";
}

/**
 * Guard for server-to-server routes that must never be reachable from a
 * browser session. Returns a response to short-circuit with, or null.
 */
export function requireServerSecret(req: Request): NextResponse | null {
  const result = checkServerSecret(req.headers, process.env.ADMIN_PROCESS_SECRET);
  if (result === "ok") return null;
  if (result === "not_configured") {
    console.error("[api-auth] ADMIN_PROCESS_SECRET is not configured — rejecting server request.");
    return NextResponse.json({ error: "Server secret is not configured." }, { status: 500 });
  }
  return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
}

/** Parses a JSON request body without throwing on malformed input. */
export async function safeParseBody<T = Record<string, unknown>>(req: Request): Promise<T | null> {
  try {
    return (await req.json()) as T;
  } catch {
    return null;
  }
}
