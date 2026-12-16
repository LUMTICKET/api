import { NextRequest, NextResponse } from "next/server";
import { ensureAuthSchema } from "@/lib/ensure-auth-schema";
import { requestPasswordReset } from "@/lib/password-reset";
import { rateLimited } from "@/lib/rate-limit";

/**
 * POST /api/auth/forgot-password (public) — step 1 of a password reset.
 * Body: { identifier }  (Business ID, email or phone; `email` is accepted as an alias).
 * Emails a 6-digit code to the email address ON THE ACCOUNT (valid 10 minutes).
 * -> 200 { challengeToken, expiresIn, maskedDestination }  (devCode too, outside production only)
 * The answer is the same whether or not the account exists, so this can't be used to look people up.
 * Calling it again (after 60 seconds) sends a fresh code and cancels the old one.
 */
export async function POST(req: NextRequest) {
  try {
    await ensureAuthSchema();
    const body = await req.json().catch(() => null);
    const identifier = String(body?.identifier ?? body?.email ?? body?.phone ?? body?.businessId ?? "").trim();
    if (!identifier || identifier.length > 255) {
      return NextResponse.json({ error: "Enter your Business ID, email or mobile number." }, { status: 400 });
    }
    const ip = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";
    if (rateLimited(`pw-forgot:${ip}`, 10, 15 * 60_000) || rateLimited(`pw-forgot:${identifier.toLowerCase()}`, 4, 15 * 60_000)) {
      return NextResponse.json({ error: "Too many attempts. Please wait a few minutes and try again." }, { status: 429 });
    }

    const result = await requestPasswordReset(identifier);
    if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status });
    return NextResponse.json({
      sent: true,
      challengeToken: result.challengeToken,
      expiresIn: result.expiresIn,
      maskedDestination: result.maskedDestination ?? "the email on your account",
      ...(result.devCode ? { devCode: result.devCode } : {}),
    });
  } catch (err) {
    console.error("Forgot password error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
