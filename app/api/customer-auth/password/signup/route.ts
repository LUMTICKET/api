import { NextRequest, NextResponse } from "next/server";
import { normalizeEmail } from "@/lib/auth";
import {
  signUpCustomerWithPassword,
  startCustomerSession,
  toCustomerPublic,
  touchCustomerRecord,
} from "@/lib/customer-auth";
import { rateLimited } from "@/lib/rate-limit";

/**
 * POST /api/customer-auth/password/signup (public)
 * Body: { email, password, name?, phone?, country? }
 * Creates a customer account with a password and returns a session.
 */
export async function POST(req: NextRequest) {
  try {
    const body = await req.json().catch(() => null);
    const ip = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";
    const email = normalizeEmail(body?.email);
    if (rateLimited(`customer-signup:${ip}`, 10, 10 * 60_000) || (email && rateLimited(`customer-signup:${email}`, 4, 10 * 60_000))) {
      return NextResponse.json({ error: "Too many attempts. Please wait a few minutes and try again." }, { status: 429 });
    }

    const result = await signUpCustomerWithPassword(body ?? {});
    if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status });
    if (result.customer.status === "suspended") {
      return NextResponse.json({ error: "This account is suspended. Contact support." }, { status: 403 });
    }

    await touchCustomerRecord(result.customer);
    const session = startCustomerSession(result.customer);
    return NextResponse.json(
      {
        ...session,
        customer: toCustomerPublic(result.customer),
        isNewAccount: result.isNewAccount === true,
        mustChangePassword: result.customer.mustChangePassword,
      },
      { status: 201 },
    );
  } catch (err) {
    console.error("Customer password signup error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
