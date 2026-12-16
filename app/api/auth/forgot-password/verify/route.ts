import { NextRequest, NextResponse } from "next/server";
import { ensureAuthSchema } from "@/lib/ensure-auth-schema";
import { verifyResetCode } from "@/lib/password-reset";
import { rateLimited } from "@/lib/rate-limit";

/**
 * POST /api/auth/forgot-password/verify (public) — step 2: the code from the inbox.
 * Body: { challengeToken, code }
 * -> 200 { resetToken, expiresIn }   send `resetToken` to POST /api/auth/reset-password within 15 minutes.
 * Errors: 401 wrong code · 410 expired · 429 five wrong tries (request a new code).
 */
export async function POST(req: NextRequest) {
  try {
    await ensureAuthSchema();
    const body = await req.json().catch(() => null);
    const ip = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";
    if (rateLimited(`pw-verify:${ip}`, 30, 15 * 60_000)) {
      return NextResponse.json({ error: "Too many attempts. Please wait a few minutes and try again." }, { status: 429 });
    }
    const result = await verifyResetCode(body?.challengeToken, body?.code);
    if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status });
    return NextResponse.json({ resetToken: result.resetToken, expiresIn: result.expiresIn });
  } catch (err) {
    console.error("Password reset verify error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
