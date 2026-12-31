import { NextRequest, NextResponse } from "next/server";
import { isValidEmail, normalizeEmail } from "@/lib/auth";
import {
  signInCustomerByGoogle,
  startCustomerSession,
  toCustomerPublic,
  touchCustomerRecord,
} from "@/lib/customer-auth";
import { rateLimited } from "@/lib/rate-limit";

interface GoogleTokenInfo {
  aud?: string;
  sub?: string;
  email?: string;
  email_verified?: string | boolean;
  name?: string;
  picture?: string;
}

/**
 * POST /api/customer-auth/google (public)
 * Body: { credential } (a Google ID token from Google Identity Services)
 * Verifies the token with Google, then signs in or creates the customer.
 */
export async function POST(req: NextRequest) {
  try {
    const clientId = process.env.GOOGLE_CLIENT_ID;
    if (!clientId) {
      return NextResponse.json(
        { error: "Google sign-in is not configured yet. Use your email code instead." },
        { status: 503 },
      );
    }

    const body = await req.json().catch(() => null);
    const credential = typeof body?.credential === "string"
      ? body.credential
      : typeof body?.idToken === "string"
        ? body.idToken
        : "";
    if (!credential) return NextResponse.json({ error: "Missing Google credential" }, { status: 400 });

    const ip = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";
    if (rateLimited(`customer-google:${ip}`, 30, 10 * 60_000)) {
      return NextResponse.json({ error: "Too many attempts. Please wait a few minutes and try again." }, { status: 429 });
    }

    const response = await fetch(
      `https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(credential)}`,
      { cache: "no-store" },
    );
    if (!response.ok) {
      return NextResponse.json({ error: "Google sign-in could not be verified. Please try again." }, { status: 401 });
    }
    const info = (await response.json()) as GoogleTokenInfo;
    if (info.aud !== clientId) {
      return NextResponse.json({ error: "Google sign-in audience does not match this app." }, { status: 401 });
    }
    if (!info.sub || !isValidEmail(info.email) || info.email_verified === "false" || info.email_verified === false) {
      return NextResponse.json({ error: "Google did not provide a verified email address." }, { status: 400 });
    }

    const { customer, isNewAccount } = await signInCustomerByGoogle({
      googleId: info.sub,
      email: normalizeEmail(info.email),
      name: info.name ?? null,
      avatar: info.picture ?? null,
    });
    if (customer.status === "suspended") {
      return NextResponse.json({ error: "This account is suspended. Contact support." }, { status: 403 });
    }

    await touchCustomerRecord(customer);
    const session = startCustomerSession(customer);
    return NextResponse.json({
      ...session,
      customer: toCustomerPublic(customer),
      isNewAccount,
    });
  } catch (err) {
    console.error("Customer Google sign-in error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
