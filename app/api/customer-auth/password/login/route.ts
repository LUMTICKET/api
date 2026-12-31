import { NextRequest, NextResponse } from "next/server";
import { normalizeEmail } from "@/lib/auth";
import {
  signInCustomerWithPassword,
  startCustomerSession,
  toCustomerPublic,
  touchCustomerRecord,
} from "@/lib/customer-auth";
import { rateLimited } from "@/lib/rate-limit";

/**
 * POST /api/customer-auth/password/login (public)
 * Body: { email, password }
 * Signs in with an account password or a guest's emailed temporary password.
 */
export async function POST(req: NextRequest) {
  try {
    const body = await req.json().catch(() => null);
    const ip = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";
    const email = normalizeEmail(body?.email);
    if (rateLimited(`customer-login:${ip}`, 30, 10 * 60_000) || (email && rateLimited(`customer-login:${email}`, 8, 10 * 60_000))) {
      return NextResponse.json({ error: "Too many attempts. Please wait a few minutes and try again." }, { status: 429 });
    }

    const result = await signInCustomerWithPassword(body?.email, body?.password);
    if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status });

    await touchCustomerRecord(result.customer);
    const session = startCustomerSession(result.customer);
    return NextResponse.json({
      ...session,
      customer: toCustomerPublic(result.customer),
      mustChangePassword: result.customer.mustChangePassword,
    });
  } catch (err) {
    console.error("Customer password login error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
