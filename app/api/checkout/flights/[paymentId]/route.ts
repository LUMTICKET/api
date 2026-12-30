import { NextRequest, NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { flightInstances, payments } from "@/drizzle/schema";
import { accessTokenMatches } from "@/lib/buyer";
import { getCurrentUser } from "@/lib/auth-kyb";
import { ensureOperationalSchema } from "@/lib/ensure-schema";
import { settlePaychanguPayment } from "@/lib/paychangu";
import { fulfilFlightBooking, isFlightBookingPayment, toFlightBookingView } from "@/lib/flights";

/**
 * GET /api/checkout/flights/:paymentId?token= — poll a flight-booking payment.
 * Signed-in buyers use their Bearer token; email buyers use the accessToken from checkout.
 * When PayChangu confirms the charge, the booking, e-tickets and seats are created.
 */
export async function GET(req: NextRequest, { params }: { params: Promise<{ paymentId: string }> }) {
  try {
    await ensureOperationalSchema();
    const id = Number((await params).paymentId);
    if (!Number.isInteger(id) || id <= 0) return NextResponse.json({ error: "Not found" }, { status: 404 });

    let [payment] = await db.select().from(payments).where(eq(payments.id, id)).limit(1);
    if (!payment || !isFlightBookingPayment(payment.metadata)) {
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

    const result = await fulfilFlightBooking(id);
    if (result.booking) {
      const [flight] = await db.select().from(flightInstances).where(eq(flightInstances.id, result.booking.flightId)).limit(1);
      return NextResponse.json({
        status: "succeeded",
        paymentId: id,
        booking: toFlightBookingView(result.booking, result.passengers, {
          flight: flight
            ? {
                id: flight.id,
                flightNumber: flight.flightNumber,
                originCode: flight.originCode,
                destinationCode: flight.destinationCode,
                departureAt: flight.departureAt,
                arrivalAt: flight.arrivalAt,
              }
            : null,
        }),
      });
    }
    return NextResponse.json({ status: "succeeded", paymentId: id, problem: result.problem });
  } catch (err) {
    console.error("Flight checkout status error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
