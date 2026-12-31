import { NextRequest, NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { payments } from "@/drizzle/schema";
import { accessTokenMatches } from "@/lib/buyer";
import { getCurrentUser } from "@/lib/auth-kyb";
import { ensureOperationalSchema } from "@/lib/ensure-schema";
import { linkCustomerForPayment } from "@/lib/customers";
import { settlePaychanguPayment } from "@/lib/paychangu";
import { fulfilParcelShipment, isParcelShipmentPayment, toParcelView } from "@/lib/parcels";

/**
 * GET /api/checkout/parcels/:paymentId?token= — poll a parcel-shipment payment.
 * Signed-in buyers use their Bearer token; email buyers use the accessToken from checkout.
 * When PayChangu confirms the charge, the shipment is created and its tracking number returned.
 */
export async function GET(req: NextRequest, { params }: { params: Promise<{ paymentId: string }> }) {
  try {
    await ensureOperationalSchema();
    const id = Number((await params).paymentId);
    if (!Number.isInteger(id) || id <= 0) return NextResponse.json({ error: "Not found" }, { status: 404 });

    let [payment] = await db.select().from(payments).where(eq(payments.id, id)).limit(1);
    if (!payment || !isParcelShipmentPayment(payment.metadata)) {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }

    const token = req.nextUrl.searchParams.get("token");
    if (!accessTokenMatches(payment.metadata, token)) {
      const user = await getCurrentUser(req);
      if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
      if (user.id !== payment.userId) return NextResponse.json({ error: "Not found" }, { status: 404 });
    }

    // Ask PayChangu directly when the webhook has not arrived yet.
    if (payment.provider === "paychangu" && payment.status === "pending") {
      await settlePaychanguPayment(payment.id);
      [payment] = await db.select().from(payments).where(eq(payments.id, id)).limit(1);
    }
    if (payment.status !== "succeeded") {
      return NextResponse.json({ status: payment.status, paymentId: id, amount: payment.amount, currency: payment.currency });
    }

    const result = await fulfilParcelShipment(id);
    if (result.parcel) {
      await linkCustomerForPayment(id).catch((err) => console.error("linkCustomerForPayment failed:", err));
      return NextResponse.json({
        status: "succeeded",
        paymentId: id,
        parcel: toParcelView(result.parcel, { trackingUrl: `/api/parcels/${result.parcel.reference}/tracking` }),
      });
    }
    return NextResponse.json({ status: "succeeded", paymentId: id, problem: result.problem });
  } catch (err) {
    console.error("Parcel checkout status error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
