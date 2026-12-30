import { NextRequest, NextResponse } from "next/server";
import crypto from "crypto";
import { eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { parcelServices, payments } from "@/drizzle/schema";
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
import {
  ParcelError,
  parcelServiceHasCapacity,
  prepareParcelShipment,
  type ParcelShipmentIntent,
} from "@/lib/parcels";

const methods = ["tnm", "airtel"] as const;

/**
 * POST /api/checkout/parcels — a customer books a published courier service.
 *
 * The client sends shipment details and a mobile-money number; it never sends a price. The server
 * checks coverage, category, weight and capacity, calculates the quote, and charges it into the
 * operator's own verified PayChangu merchant account. The shipment is created only after the
 * server verifies payment (webhook or status poll). The platform then records its commission on
 * the operator's settlement invoice; the operator keeps the delivery fee.
 *
 * Signed-in customers send a Bearer token. Guests confirm their email first and send `emailToken`
 * (same flow as ticket checkout); the response then includes `accessToken` for polling.
 */
export async function POST(req: NextRequest) {
  try {
    await ensureOperationalSchema();
    const body = await req.json().catch(() => null);
    const who = await resolveBuyer(req, body);
    if (!who.ok) return NextResponse.json({ error: who.error, code: who.code }, { status: who.status });
    const buyer = who.buyer;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return NextResponse.json({ error: "Send the shipment details as JSON." }, { status: 400 });
    }
    const input = body as Record<string, unknown>;

    const serviceId = Number(input.serviceId);
    if (!Number.isInteger(serviceId) || serviceId <= 0) {
      return NextResponse.json({ error: "serviceId is required" }, { status: 400 });
    }
    const method = (input.method ?? "tnm") as (typeof methods)[number];
    if (!methods.includes(method)) return NextResponse.json({ error: "method must be tnm or airtel" }, { status: 400 });
    const phone = normalizeMsisdn(input.phone);
    if (!phone) {
      return NextResponse.json({ error: "Enter a valid Malawian mobile money number, e.g. 0999 123 456" }, { status: 400 });
    }

    if (rateLimited(`parcel-checkout:${buyer.userId}:${serviceId}`, 8, 10 * 60_000)) {
      return NextResponse.json({ error: "Too many booking attempts. Wait a few minutes and try again." }, { status: 429 });
    }

    const [service] = await db
      .select()
      .from(parcelServices)
      .where(eq(parcelServices.id, serviceId))
      .limit(1);
    if (!service || service.status !== "published") {
      return NextResponse.json({ error: "This parcel service is not available right now." }, { status: 404 });
    }
    if (service.currency.toUpperCase() !== "MWK") {
      return NextResponse.json({ error: "Only MWK parcel services can be paid right now." }, { status: 400 });
    }
    if (!(await parcelServiceHasCapacity(service))) {
      return NextResponse.json({ error: "This service has reached its capacity for today. Try again tomorrow or choose another service." }, { status: 409 });
    }

    let prepared;
    try {
      prepared = prepareParcelShipment(service, input);
    } catch (err) {
      if (err instanceof ParcelError) return NextResponse.json({ error: err.message }, { status: err.status });
      throw err;
    }
    const { shipment, quote } = prepared;

    // Money must land in the operator's verified merchant account. It is never collected into
    // the platform account for shipment sales.
    const merchant = await resolveMerchantAccount(service.businessProfileId);
    if (merchant.mode !== "business" || !merchant.secretKey) {
      return NextResponse.json({ error: SELLER_PAYMENT_NOT_SET }, { status: 400 });
    }

    const intent: ParcelShipmentIntent = {
      kind: "parcel-shipment",
      serviceId: service.id,
      businessProfileId: service.businessProfileId,
      serviceName: service.name,
      shipment,
      quote,
    };
    const reference = `LT${crypto.randomBytes(8).toString("hex").toUpperCase()}`;
    const narrative = `${service.name}: ${shipment.origin} to ${shipment.destination}`.slice(0, 100);
    const metadata = {
      paymentType: "parcel-shipment",
      intent,
      collection: "business" as const,
      buyerEmail: buyer.email,
      ...buyer.meta,
    };

    const [payment] = await db
      .insert(payments)
      .values({
        businessProfileId: service.businessProfileId,
        userId: buyer.userId,
        provider: PAYMENT_PROVIDER,
        method,
        amount: quote.total,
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
        amount: quote.total,
        title: `${service.name} parcel`.slice(0, 60),
        description: narrative,
        email: buyer.email,
        name: buyer.name,
        baseMetadata: metadata,
        audience: "buyer",
        secretKey: merchant.secretKey,
      });
      return NextResponse.json(
        {
          paymentId: payment.id,
          provider: PAYMENT_PROVIDER,
          status: "pending",
          amount: quote.total,
          currency: "MWK",
          collection: "business",
          quote,
          serviceName: service.name,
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
        console.error("PayChangu rejected parcel payment:", err.status, err.body);
        return NextResponse.json(
          {
            error: paychanguErrorDetail(err.body) ?? "PayChangu could not start the payment.",
            paymentId: payment.id,
            providerStatus: err.status,
          },
          { status: err.status >= 400 && err.status < 500 ? 400 : 502 },
        );
      }
      console.error("Parcel checkout initiation error:", err);
      return NextResponse.json({ error: "Could not start the payment. Please try again.", paymentId: payment.id }, { status: 502 });
    }
  } catch (err) {
    console.error("Parcel checkout error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
