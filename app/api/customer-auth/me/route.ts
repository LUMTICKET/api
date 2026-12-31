import { NextRequest, NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { customers } from "@/drizzle/schema";
import {
  getCurrentCustomer,
  toCustomerPublic,
  updateCustomerProfile,
} from "@/lib/customer-auth";

/** GET /api/customer-auth/me — the signed-in customer's profile. */
export async function GET(req: NextRequest) {
  try {
    const customer = await getCurrentCustomer(req);
    if (!customer) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    return NextResponse.json({ customer: toCustomerPublic(customer) });
  } catch (err) {
    console.error("Customer me error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}

/**
 * PATCH /api/customer-auth/me — update name, phone, country or preferences.
 * Body: { name?, phone?, country?, preferences?: { currency, language, smsUpdates, emailUpdates, departureReminders } }
 */
export async function PATCH(req: NextRequest) {
  try {
    const customer = await getCurrentCustomer(req);
    if (!customer) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    const body = await req.json().catch(() => null);
    const updated = await updateCustomerProfile(customer.id, body ?? {});
    if (!updated) return NextResponse.json({ error: "Customer not found" }, { status: 404 });
    return NextResponse.json({ customer: toCustomerPublic(updated) });
  } catch (err) {
    console.error("Customer update error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}

/**
 * DELETE /api/customer-auth/me — closes the signed-in customer account.
 * The row is anonymized (admin history stays intact) and can no longer sign in.
 */
export async function DELETE(req: NextRequest) {
  try {
    const customer = await getCurrentCustomer(req);
    if (!customer) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    await db
      .update(customers)
      .set({
        name: "Deleted customer",
        email: null,
        phone: null,
        googleId: null,
        avatar: null,
        status: "suspended",
        preferences: {},
        updatedAt: new Date(),
      })
      .where(eq(customers.id, customer.id));
    return NextResponse.json({ ok: true });
  } catch (err) {
    console.error("Customer delete error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
