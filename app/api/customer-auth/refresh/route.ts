import { NextRequest, NextResponse } from "next/server";
import {
  findCustomerById,
  refreshCustomerSession,
  startCustomerSession,
  toCustomerPublic,
} from "@/lib/customer-auth";

/** POST /api/customer-auth/refresh — Body: { refreshToken } -> a fresh customer session. */
export async function POST(req: NextRequest) {
  try {
    const body = await req.json().catch(() => null);
    const customerId = refreshCustomerSession(body?.refreshToken);
    if (!customerId) return NextResponse.json({ error: "Invalid refresh token" }, { status: 401 });
    const customer = await findCustomerById(customerId);
    if (!customer || customer.status === "suspended") {
      return NextResponse.json({ error: "Account unavailable" }, { status: 401 });
    }
    const session = startCustomerSession(customer);
    return NextResponse.json({ ...session, customer: toCustomerPublic(customer) });
  } catch (err) {
    console.error("Customer refresh error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
