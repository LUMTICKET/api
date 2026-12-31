import { NextRequest, NextResponse } from "next/server";
import { isValidEmail, normalizeEmail } from "@/lib/auth";
import { startEmailVerification } from "@/lib/email-verify";
import { ensureCustomerSchema } from "@/lib/ensure-customer-schema";
import { rateLimited } from "@/lib/rate-limit";

/**
 * POST /api/customer-auth/email/start (public)
 * Body: { email }
 * Emails a 6-digit code so the customer can sign in or create an account.
 * This is the same verified-email code service that guest checkout uses.
 */
export async function POST(req: NextRequest) {
  try {
    const body = await req.json().catch(() => null);
    if (!isValidEmail(body?.email)) {
      return NextResponse.json({ error: "Enter a valid email address" }, { status: 400 });
    }
    const email = normalizeEmail(body.email);
    const ip = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";
    if (rateLimited(`customer-email:${ip}`, 20, 10 * 60_000) || rateLimited(`customer-email:${email}`, 6, 10 * 60_000)) {
      return NextResponse.json({ error: "Too many attempts. Please wait a few minutes and try again." }, { status: 429 });
    }

    await ensureCustomerSchema();
    const result = await startEmailVerification(email);
    if (!result.ok) {
      return NextResponse.json(
        { error: "We couldn't send the sign-in code. Check the address and try again." },
        { status: 502 },
      );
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
    console.error("Customer email code start error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
