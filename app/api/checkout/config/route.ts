import { NextResponse } from "next/server";
import { mobileMoneyAvailable, PAYMENT_PROVIDER } from "@/lib/paychangu";

/**
 * GET /api/checkout/config (public) - tells the front end how to collect payment through PayChangu.
 * Direct charge only: ticket buyers and business owners pick TNM / Airtel and enter a number, then
 * PayChangu sends a push payment (PIN prompt) to that phone. There is no hosted checkout page.
 * `directCharge` says whether the API could read PayChangu's operator list just now.
 */
export async function GET() {
  const directCharge = await mobileMoneyAvailable();
  return NextResponse.json({ provider: PAYMENT_PROVIDER, hosted: false, directCharge, methods: ["tnm", "airtel"] });
}
