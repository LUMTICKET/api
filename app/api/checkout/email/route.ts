import { NextRequest, NextResponse } from "next/server";
import { isValidEmail, normalizeEmail } from "@/lib/auth";
import { ensureOperationalSchema } from "@/lib/ensure-schema";
import { startEmailVerification } from "@/lib/email-verify";
import { rateLimited } from "@/lib/rate-limit";

/**
 * POST /api/checkout/email (public) — step 1 of buying a ticket without an account.
 * Body: { email }. Emails a 6-digit code to that address (valid 10 minutes).
 * -> 201 { challengeToken, expiresIn, maskedEmail }   (devCode too, outside production only)
 * Send `challengeToken` + the code the buyer types to POST /api/checkout/email/confirm.
 * Calling this again for the same address sends a fresh code and cancels the previous one.
 */
export async function POST(req: NextRequest) {
  try {
    const body = await req.json().catch(() => null);
    if (!isValidEmail(body?.email)) {
      return NextResponse.json({ error: "Enter a valid email address. We send your ticket there." }, { status: 400 });
    }
    const email = normalizeEmail(body.email);
    const ip = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";
    if (rateLimited(`buyer-email:${ip}`, 12, 10 * 60_000) || rateLimited(`buyer-email:${email}`, 4, 10 * 60_000)) {
      return NextResponse.json({ error: "Too many attempts. Please wait a few minutes and try again." }, { status: 429 });
    }

    await ensureOperationalSchema();
    const result = await startEmailVerification(email);
    if (!result.ok) {
      return NextResponse.json({ error: "We couldn't send the confirmation email. Check the address and try again." }, { status: 502 });
    }
    return NextResponse.json(
      {
        challengeToken: result.challengeToken,
        expiresIn: result.expiresIn,
        maskedEmail: result.maskedEmail,
        ...("devCode" in result ? { devCode: result.devCode } : {}),
      },
      { status: 201 },
    );
  } catch (err) {
    console.error("Buyer email confirmation start error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
