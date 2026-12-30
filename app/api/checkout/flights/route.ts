import { NextRequest, NextResponse } from "next/server";
import crypto from "crypto";
import { eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { flightAircraft, flightFares, flightInstances, payments } from "@/drizzle/schema";
import { resolveBuyer } from "@/lib/buyer";
import { ensureOperationalSchema } from "@/lib/ensure-schema";
import { resolveMerchantAccount, SELLER_PAYMENT_NOT_SET } from "@/lib/merchant";
import {
  normalizeMsisdn,
  PAYMENT_PROVIDER,
  PaychanguError,
  paychanguErrorDetail,
  startPaychanguPayment,
} from "@/lib/paychangu";
import { rateLimited } from "@/lib/rate-limit";
import { createAuditLog } from "@/lib/audit";
import {
  fareBookedCounts,
  FlightError,
  isFlightBookable,
  prepareFlightBooking,
  type FlightBookingIntent,
} from "@/lib/flights";
import { parseFlightSeatChoice, takenFlightSeats } from "@/lib/flight-seats";

const methods = ["tnm", "airtel"] as const;

/**
 * POST /api/checkout/flights — a customer books one published flight fare.
 *
 * The client sends the flight, fare, passenger names and a mobile-money number; it never sends
 * a price. The server checks the booking window, fare and inventory, calculates the total from
 * the stored fare, and charges it into the operator's own verified PayChangu merchant account.
 * The booking and e-tickets are created only after the server verifies payment. The platform
 * records its commission on the operator's settlement invoice; the operator keeps the fare.
 *
 * Signed-in customers send a Bearer token. Guests confirm their email first and send `emailToken`
 * (same flow as ticket and parcel checkout); the response then includes `accessToken` for polling.
 */
export async function POST(req: NextRequest) {
  try {
    await ensureOperationalSchema();
    const body = await req.json().catch(() => null);
    const who = await resolveBuyer(req, body);
    if (!who.ok) return NextResponse.json({ error: who.error, code: who.code }, { status: who.status });
    const buyer = who.buyer;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return NextResponse.json({ error: "Send the booking details as JSON." }, { status: 400 });
    }
    const input = body as Record<string, unknown>;

    const flightId = Number(input.flightId);
    const fareId = Number(input.fareId);
    if (!Number.isInteger(flightId) || flightId <= 0) {
      return NextResponse.json({ error: "flightId is required" }, { status: 400 });
    }
    if (!Number.isInteger(fareId) || fareId <= 0) {
      return NextResponse.json({ error: "fareId is required" }, { status: 400 });
    }
    const method = (input.method ?? "tnm") as (typeof methods)[number];
    if (!methods.includes(method)) return NextResponse.json({ error: "method must be tnm or airtel" }, { status: 400 });
    const phone = normalizeMsisdn(input.phone);
    if (!phone) {
      return NextResponse.json({ error: "Enter a valid Malawian mobile money number, e.g. 0999 123 456" }, { status: 400 });
    }

    if (rateLimited(`flight-checkout:${buyer.userId}:${flightId}`, 8, 10 * 60_000)) {
      return NextResponse.json({ error: "Too many booking attempts. Wait a few minutes and try again." }, { status: 429 });
    }

    const [flight] = await db.select().from(flightInstances).where(eq(flightInstances.id, flightId)).limit(1);
    if (!flight || !isFlightBookable(flight.status, flight.operationStatus)) {
      return NextResponse.json({ error: "This flight is not available for booking right now." }, { status: 404 });
    }
    const now = new Date();
    if (new Date(flight.departureAt).getTime() <= now.getTime()) {
      return NextResponse.json({ error: "This flight has already departed." }, { status: 409 });
    }
    if (flight.bookingOpensAt && new Date(flight.bookingOpensAt).getTime() > now.getTime()) {
      return NextResponse.json({ error: "Booking is not open for this flight yet." }, { status: 409 });
    }
    if (flight.bookingClosesAt && new Date(flight.bookingClosesAt).getTime() < now.getTime()) {
      return NextResponse.json({ error: "Booking is closed for this flight." }, { status: 409 });
    }

    const [fare] = await db
      .select()
      .from(flightFares)
      .where(eq(flightFares.id, fareId))
      .limit(1);
    if (!fare || fare.flightId !== flight.id) {
      return NextResponse.json({ error: "Choose a fare that belongs to this flight." }, { status: 404 });
    }
    if (fare.currency.toUpperCase() !== "MWK") {
      return NextResponse.json({ error: "Only MWK flight fares can be paid right now." }, { status: 400 });
    }
    if (fare.salesOpenAt && new Date(fare.salesOpenAt).getTime() > now.getTime()) {
      return NextResponse.json({ error: "Sales for this fare have not opened yet." }, { status: 409 });
    }
    if (fare.salesCloseAt && new Date(fare.salesCloseAt).getTime() < now.getTime()) {
      return NextResponse.json({ error: "Sales for this fare have closed." }, { status: 409 });
    }

    let prepared;
    try {
      prepared = prepareFlightBooking(fare, input, buyer.email);
    } catch (err) {
      if (err instanceof FlightError) return NextResponse.json({ error: err.message }, { status: err.status });
      throw err;
    }

    const booked = await fareBookedCounts([fare.id]);
    const remaining = Math.max(0, fare.seatsAllocated - (booked.get(fare.id) ?? 0));
    if (remaining < prepared.passengers.length) {
      return NextResponse.json(
        {
          error:
            remaining === 0
              ? "This fare is sold out."
              : `Only ${remaining} seat${remaining === 1 ? "" : "s"} remain on this fare.`,
        },
        { status: 409 },
      );
    }

    // Optional seat choice, as on buses: every seat must be free, sellable and in the fare's cabin.
    let seats: string[] | undefined;
    if (input.seats !== undefined && input.seats !== null) {
      if (!fare.seatSelection) {
        return NextResponse.json({ error: "Seats on this fare are assigned later." }, { status: 400 });
      }
      const [aircraft] = flight.aircraftId
        ? await db.select().from(flightAircraft).where(eq(flightAircraft.id, flight.aircraftId)).limit(1)
        : [];
      const choice = parseFlightSeatChoice(input.seats, prepared.passengers.length, aircraft?.seats ?? [], fare.cabinClass);
      if (!choice) {
        return NextResponse.json({ error: "Choose one valid seat in this cabin for each passenger." }, { status: 400 });
      }
      const taken = await takenFlightSeats(flight.id);
      const clash = choice.filter((seat) => taken.has(seat.toUpperCase()));
      if (clash.length) {
        return NextResponse.json({ error: `Seat ${clash.join(", ")} is no longer available.` }, { status: 409 });
      }
      seats = choice;
    }

    // Money must land in the operator's verified merchant account. It is never collected into
    // the platform account for fare sales.
    const merchant = await resolveMerchantAccount(flight.businessProfileId);
    if (merchant.mode !== "business" || !merchant.secretKey) {
      return NextResponse.json({ error: SELLER_PAYMENT_NOT_SET }, { status: 400 });
    }

    const intent: FlightBookingIntent = {
      kind: "flight-booking",
      flightId: flight.id,
      fareId: fare.id,
      businessProfileId: flight.businessProfileId,
      flightNumber: flight.flightNumber,
      originCode: flight.originCode,
      destinationCode: flight.destinationCode,
      cabinClass: fare.cabinClass,
      passengers: prepared.passengers,
      contactName: prepared.contactName,
      contactEmail: prepared.contactEmail,
      contactPhone: prepared.contactPhone,
      totalAmount: prepared.totalAmount,
      ...(seats ? { seats } : {}),
    };
    const reference = `LT${crypto.randomBytes(8).toString("hex").toUpperCase()}`;
    const narrative = `Flight ${flight.flightNumber} ${flight.originCode} to ${flight.destinationCode} - ${fare.fareName}`.slice(0, 100);
    const metadata = {
      paymentType: "flight-booking",
      intent,
      collection: "business" as const,
      buyerEmail: buyer.email,
      ...buyer.meta,
    };

    const [payment] = await db
      .insert(payments)
      .values({
        businessProfileId: flight.businessProfileId,
        userId: buyer.userId,
        provider: PAYMENT_PROVIDER,
        method,
        amount: prepared.totalAmount,
        currency: "MWK",
        status: "pending",
        reference,
        metadata,
      })
      .returning();

    try {
      const started = await startPaychanguPayment({
        paymentId: payment.id,
        reference,
        method,
        phone,
        amount: prepared.totalAmount,
        title: `Flight ${flight.flightNumber}`.slice(0, 60),
        description: narrative,
        email: buyer.email,
        name: buyer.name,
        baseMetadata: metadata,
        audience: "buyer",
        secretKey: merchant.secretKey,
      });

      await createAuditLog({
        actorUserId: payment.userId,
        businessProfileId: flight.businessProfileId,
        action: "flight.booking-payment-initiated",
        resourceType: "flight",
        resourceId: flight.id,
        details: { paymentId: payment.id, fareId: fare.id, passengers: prepared.passengers.length, amount: prepared.totalAmount },
      });

      return NextResponse.json(
        {
          paymentId: payment.id,
          provider: PAYMENT_PROVIDER,
          status: "pending",
          amount: prepared.totalAmount,
          currency: "MWK",
          collection: "business",
          flightId: flight.id,
          fareId: fare.id,
          flightNumber: flight.flightNumber,
          fareName: fare.fareName,
          cabinClass: fare.cabinClass,
          passengerCount: prepared.passengers.length,
          flow: started.flow ?? "mobile-money",
          ...(buyer.signedIn ? {} : { accessToken: buyer.meta.accessToken as string }),
        },
        { status: 201 },
      );
    } catch (err) {
      await db
        .update(payments)
        .set({
          status: "failed",
          metadata: { ...metadata, initiationError: err instanceof PaychanguError ? err.body : String(err) },
          updatedAt: new Date(),
        })
        .where(eq(payments.id, payment.id));
      if (err instanceof PaychanguError) {
        console.error("PayChangu rejected flight payment:", err.status, err.body);
        return NextResponse.json(
          {
            error: paychanguErrorDetail(err.body) ?? "PayChangu could not start the payment.",
            paymentId: payment.id,
            providerStatus: err.status,
          },
          { status: err.status >= 400 && err.status < 500 ? 400 : 502 },
        );
      }
      console.error("Flight checkout initiation error:", err);
      return NextResponse.json({ error: "Could not start the payment. Please try again.", paymentId: payment.id }, { status: 502 });
    }
  } catch (err) {
    console.error("Flight checkout error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
