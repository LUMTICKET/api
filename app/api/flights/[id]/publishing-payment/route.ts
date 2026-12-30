import { NextRequest, NextResponse } from "next/server";
import crypto from "crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { flightInstances, payments } from "@/drizzle/schema";
import { getCurrentUser } from "@/lib/auth-kyb";
import { getProfileByUserId } from "@/lib/ownership";
import { ensureOperationalSchema } from "@/lib/ensure-schema";
import { createAuditLog } from "@/lib/audit";
import { publishingFeeMwk } from "@/lib/fees";
import { rateLimited } from "@/lib/rate-limit";
import {
  normalizeMsisdn,
  PAYMENT_PROVIDER,
  PaychanguError,
  paychanguConfigStatus,
  paychanguErrorDetail,
  paychanguSetupHint,
  startPaychanguPayment,
  loadedKeyDescription,
} from "@/lib/paychangu";
import { FLIGHT_PAYABLE_STATUSES, flightOperatorReadiness } from "@/lib/flights";
import type { FlightListingStatus } from "@/drizzle/schema";

const methods = ["tnm", "airtel"] as const;
type Method = (typeof methods)[number];

/** GET /api/flights/:id/publishing-payment?paymentId= — poll a flight publishing payment. */
export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    await ensureOperationalSchema();
    const user = await getCurrentUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    const profile = await getProfileByUserId(user.ownerId);
    if (!profile) return NextResponse.json({ error: "Business profile not found" }, { status: 404 });

    const id = Number((await params).id);
    if (!Number.isInteger(id) || id <= 0) return NextResponse.json({ error: "Not found" }, { status: 404 });
    const [flight] = await db
      .select({ id: flightInstances.id })
      .from(flightInstances)
      .where(and(eq(flightInstances.id, id), eq(flightInstances.businessProfileId, profile.id)))
      .limit(1);
    if (!flight) return NextResponse.json({ error: "Not found" }, { status: 404 });

    const paymentId = Number(req.nextUrl.searchParams.get("paymentId"));
    if (!Number.isInteger(paymentId) || paymentId <= 0) {
      return NextResponse.json({ error: "paymentId query param required" }, { status: 400 });
    }
    const loadPayment = async () =>
      (
        await db
          .select()
          .from(payments)
          .where(and(eq(payments.id, paymentId), eq(payments.businessProfileId, profile.id)))
          .limit(1)
      )[0];
    let payment = await loadPayment();
    if (!payment) return NextResponse.json({ error: "Payment not found" }, { status: 404 });
    const meta = (payment.metadata ?? {}) as Record<string, unknown>;
    if (
      meta.paymentType !== "publishing-fee" ||
      meta.collection !== "platform" ||
      meta.service !== "flight" ||
      Number(meta.listingId) !== id
    ) {
      return NextResponse.json({ error: "Payment not found" }, { status: 404 });
    }

    // Ask PayChangu directly so a missed webhook never leaves the operator stuck on pending.
    if (payment.status === "pending" && payment.provider === PAYMENT_PROVIDER) {
      const { settlePaychanguPayment } = await import("@/lib/paychangu");
      await settlePaychanguPayment(payment.id);
      payment = (await loadPayment()) ?? payment;
    }
    return NextResponse.json({
      id: payment.id,
      status: payment.status,
      amount: payment.amount,
      currency: payment.currency,
      method: payment.method,
      reference: payment.reference,
      paidAt: payment.paidAt ?? null,
      createdAt: payment.createdAt,
      metadata: payment.metadata,
    });
  } catch (err) {
    console.error("Poll flight publishing payment error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}

/**
 * POST /api/flights/:id/publishing-payment
 * Starts the platform publishing-fee push payment for one flight. Same rules as parcel
 * services: the fee always goes to Lumticket's platform PayChangu account (never the
 * operator's merchant account), the operator must be KYB verified and merchant-ready, and a
 * client "success" flag never publishes the flight — only the verified payment claim can.
 */
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  let paymentId: number | null = null;
  try {
    await ensureOperationalSchema();
    const user = await getCurrentUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    const profile = await getProfileByUserId(user.ownerId);
    if (!profile) return NextResponse.json({ error: "Business profile not found" }, { status: 404 });

    const id = Number((await params).id);
    if (!Number.isInteger(id) || id <= 0) return NextResponse.json({ error: "Not found" }, { status: 404 });

    const [flight] = await db
      .select()
      .from(flightInstances)
      .where(and(eq(flightInstances.id, id), eq(flightInstances.businessProfileId, profile.id)))
      .limit(1);
    if (!flight) return NextResponse.json({ error: "Not found" }, { status: 404 });

    if (!FLIGHT_PAYABLE_STATUSES.includes(flight.status as FlightListingStatus)) {
      return NextResponse.json(
        {
          error:
            flight.status === "archived"
              ? "This flight is archived. Create a new flight to publish it."
              : "This flight is already published or paused. There is no publishing fee to pay right now.",
        },
        { status: 409 },
      );
    }

    const readiness = await flightOperatorReadiness(profile);
    if (!readiness.canPublish) {
      return NextResponse.json(
        { error: readiness.issues.join(" "), issues: readiness.issues, readiness },
        { status: 409 },
      );
    }

    if (rateLimited(`flight-publish:${user.id}:${id}`, 5, 10 * 60_000)) {
      return NextResponse.json({ error: "Too many publishing-payment attempts. Wait a few minutes and try again." }, { status: 429 });
    }

    const body = await req.json().catch(() => null);
    const method = (body?.method ?? "tnm") as Method;
    if (!methods.includes(method)) return NextResponse.json({ error: "method must be tnm or airtel" }, { status: 400 });
    if (body?.currency !== undefined && String(body.currency).toUpperCase() !== "MWK") {
      return NextResponse.json({ error: "Only MWK is supported" }, { status: 400 });
    }
    const phone = normalizeMsisdn(body?.phone);
    if (!phone) {
      return NextResponse.json({ error: "Enter a valid Malawian mobile money number, e.g. 0999 123 456" }, { status: 400 });
    }

    // Prevent a double charge: reuse/check an existing pending payment for this exact flight.
    const [pending] = await db
      .select({ id: payments.id })
      .from(payments)
      .where(
        and(
          eq(payments.businessProfileId, profile.id),
          eq(payments.provider, PAYMENT_PROVIDER),
          eq(payments.status, "pending"),
          sql`${payments.metadata}->>'paymentType' = 'publishing-fee'`,
          sql`${payments.metadata}->>'collection' = 'platform'`,
          sql`${payments.metadata}->>'service' = 'flight'`,
          sql`${payments.metadata}->>'listingId' = ${String(flight.id)}`,
        ),
      )
      .limit(1);
    if (pending) {
      return NextResponse.json(
        {
          error: "A publishing payment is already pending for this flight. Approve it on your phone, then check the payment instead of paying twice.",
          paymentId: pending.id,
          paymentStatus: "pending",
          code: "PAYMENT_PENDING",
        },
        { status: 409 },
      );
    }

    const amount = publishingFeeMwk();
    const reference = `LT${crypto.randomBytes(8).toString("hex").toUpperCase()}`;
    const description = `Flight ${flight.flightNumber} publishing fee${body?.description ? ` - ${String(body.description).slice(0, 40)}` : ""}`.slice(0, 100);
    const metadata = {
      paymentType: "publishing-fee",
      collection: "platform",
      service: "flight" as const,
      listingId: flight.id,
      businessProfileId: profile.id,
      initiatedByUserId: user.id,
      description: description.slice(0, 100),
    };

    const [payment] = await db
      .insert(payments)
      .values({
        businessProfileId: profile.id,
        userId: user.id,
        provider: PAYMENT_PROVIDER,
        method,
        amount,
        currency: "MWK",
        status: "pending",
        reference,
        metadata,
      })
      .returning();
    paymentId = payment.id;

    try {
      const started = await startPaychanguPayment({
        paymentId: payment.id,
        reference,
        method,
        phone,
        amount,
        title: "Flight publishing fee",
        description,
        email: user.email,
        name: user.name,
        baseMetadata: metadata,
        audience: "business",
        // No secretKey: the publishing fee always uses the platform merchant account from .env.
      });

      await db
        .update(flightInstances)
        .set({ status: "pending_payment", updatedAt: new Date() })
        .where(
          and(
            eq(flightInstances.id, flight.id),
            eq(flightInstances.businessProfileId, profile.id),
            inArray(flightInstances.status, [...FLIGHT_PAYABLE_STATUSES]),
          ),
        );

      await createAuditLog({
        actorUserId: user.id,
        businessProfileId: profile.id,
        action: "flight.publishing-payment-initiated",
        resourceType: "flight",
        resourceId: flight.id,
        details: { paymentId: payment.id, amount, currency: "MWK", method },
      });

      return NextResponse.json({ ...payment, flow: started.flow ?? "mobile-money", fee: amount }, { status: 201 });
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
        console.error("PayChangu rejected flight publishing payment:", err.status, err.body, {
          keyMode: paychanguConfigStatus().mode,
          keyPrefix: paychanguConfigStatus().keyPrefix,
        });
        const hint = paychanguSetupHint(err.status, paychanguErrorDetail(err.body));
        return NextResponse.json(
          {
            error: err.status === 401 || err.status === 403 ? `${hint} ${loadedKeyDescription()}` : hint,
            paymentId: payment.id,
            providerStatus: err.status,
          },
          { status: err.status >= 400 && err.status < 500 ? 400 : 502 },
        );
      }
      const missingEnv = err instanceof Error && err.message.startsWith("Missing env var");
      console.error("Flight publishing payment initiation error:", err);
      return NextResponse.json(
        {
          error: missingEnv
            ? `${err instanceof Error ? err.message : "Missing setting"}. Add it to the API .env and restart the API.`
            : "Could not start the payment. Please try again.",
          paymentId: payment.id,
        },
        { status: 502 },
      );
    }
  } catch (err) {
    console.error("Flight publishing payment error:", err);
    return NextResponse.json({ error: "Server error", ...(paymentId ? { paymentId } : {}) }, { status: 500 });
  }
}
