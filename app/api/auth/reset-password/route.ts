import { NextRequest, NextResponse } from "next/server";
import { isStrongEnoughPassword, MIN_PASSWORD_LENGTH } from "@/lib/auth";
import { ensureAuthSchema } from "@/lib/ensure-auth-schema";
import { resetPassword } from "@/lib/password-reset";
import { rateLimited } from "@/lib/rate-limit";

/**
 * POST /api/auth/reset-password (public) — step 3: choose the new password.
 * Body: { resetToken, newPassword }  (`password` is accepted as an alias of `newPassword`)
 * -> 200 { success: true }. The password is changed, every existing session is signed out and the
 * owner is emailed. The client then sends them to the login screen (2FA still applies at login).
 */
export async function POST(req: NextRequest) {
  try {
    await ensureAuthSchema();
    const body = await req.json().catch(() => null);
    const ip = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";
    if (rateLimited(`pw-reset:${ip}`, 15, 15 * 60_000)) {
      return NextResponse.json({ error: "Too many attempts. Please wait a few minutes and try again." }, { status: 429 });
    }
    const newPassword = body?.newPassword ?? body?.password;
    if (!isStrongEnoughPassword(newPassword)) {
      return NextResponse.json({ error: `Your new password must be at least ${MIN_PASSWORD_LENGTH} characters.` }, { status: 400 });
    }
    const result = await resetPassword(body?.resetToken, newPassword);
    if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status });
    return NextResponse.json({ success: true });
  } catch (err) {
    console.error("Reset password error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
