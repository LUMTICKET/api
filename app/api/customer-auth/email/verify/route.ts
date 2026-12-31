import { NextRequest, NextResponse } from "next/server";
import { confirmEmailCode } from "@/lib/email-verify";
import { ensureCustomerSchema } from "@/lib/ensure-customer-schema";
import {
  signInCustomerByEmail,
  startCustomerSession,
  toCustomerPublic,
  touchCustomerRecord,
} from "@/lib/customer-auth";
import { rateLimited } from "@/lib/rate-limit";

/**
 * POST /api/customer-auth/email/verify (public)
 * Body: { challengeToken, code, name?, phone?, country? }
 * Confirms the emailed code, creates the customer account on first sign-in,
 * and returns a customer session. New accounts are marked `isNewAccount`.
 */
export async function POST(req: NextRequest) {
  try {
    const body = await req.json().catch(() => null);
    const ip = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";
    if (rateLimited(`customer-email-verify:${ip}`, 40, 10 * 60_000)) {
      return NextResponse.json({ error: "Too many attempts. Please wait a few minutes and try again." }, { status: 429 });
    }

    await ensureCustomerSchema();
    const result = await confirmEmailCode(body?.challengeToken, body?.code);
    if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status });

    const { customer, isNewAccount } = await signInCustomerByEmail(result.email, {
      name: typeof body?.name === "string" ? body.name : null,
      phone: typeof body?.phone === "string" ? body.phone : null,
      country: typeof body?.country === "string" ? body.country : null,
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
    console.error("Customer email verify error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
