import { NextRequest, NextResponse } from "next/server";
import { changeCustomerPassword, getCurrentCustomer, toCustomerPublic } from "@/lib/customer-auth";
import { rateLimited } from "@/lib/rate-limit";

/**
 * POST /api/customer-auth/password/change (signed in)
 * Body: { newPassword, currentPassword? }
 * Sets a new password. A guest's temporary password needs no current password.
 */
export async function POST(req: NextRequest) {
  try {
    const customer = await getCurrentCustomer(req);
    if (!customer) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    if (rateLimited(`customer-password-change:${customer.id}`, 10, 10 * 60_000)) {
      return NextResponse.json({ error: "Too many attempts. Please wait a few minutes and try again." }, { status: 429 });
    }
    const body = await req.json().catch(() => null);
    const result = await changeCustomerPassword(customer.id, {
      currentPassword: body?.currentPassword,
      newPassword: body?.newPassword,
    });
    if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status });
    return NextResponse.json({ ok: true, customer: toCustomerPublic(result.customer) });
  } catch (err) {
    console.error("Customer password change error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
