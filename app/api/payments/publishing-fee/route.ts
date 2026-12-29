import { NextResponse } from "next/server";
import { platformCommissionPercent, publishingFeeMwk } from "@/lib/fees";
import { platformAccountName } from "@/lib/merchant";

/**
 * GET /api/payments/publishing-fee — public.
 * The business app shows and charges exactly this amount. It is paid to the PLATFORM merchant
 * account in .env (not the business's own account).
 */
export async function GET() {
  return NextResponse.json({
    amount: publishingFeeMwk(),
    currency: "MWK",
    paidTo: platformAccountName(),
    commissionRate: platformCommissionPercent(),
  });
}
