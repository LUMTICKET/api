import { NextRequest, NextResponse } from "next/server";
import { and, desc, eq, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { flightFares, flightInstances, payments } from "@/drizzle/schema";
import { getCurrentUser } from "@/lib/auth-kyb";
import { getProfileByUserId } from "@/lib/ownership";
import { ensureOperationalSchema } from "@/lib/ensure-schema";
import { createAuditLog } from "@/lib/audit";
import { publishingFeeMwk } from "@/lib/fees";
import { PAYMENT_PROVIDER, settlePaychanguPayment } from "@/lib/paychangu";
import {
  FlightError,
  flightOperatorReadiness,
  toFlightView,
} from "@/lib/flights";

const PUBLISHABLE = ["draft", "pending_payment", "ready_to_publish", "rejected", "expired"];

async function failPublish(
  actorUserId: number,
  businessProfileId: number,
  flightId: number,
  reason: string,
  extra: Record<string, unknown> = {},
) {
  await createAuditLog({
    actorUserId,
    businessProfileId,
    action: "flight.publish-failed",
    resourceType: "flight",
    resourceId: flightId,
    details: { reason, ...extra },
  }).catch(() => undefined);
  return NextResponse.json({ error: reason, ...extra }, { status: Number(extra.httpStatus) || 400 });
}

/**
 * POST /api/flights/:id/publish — verify and atomically claim one publishing payment, then make
 * the flight public. Same rules as parcel services: the payment must be a succeeded, unused
 * platform payment tagged for this exact flight; a payment can publish only one flight and a
 * repeated request returns 409.
 */
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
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

    if (!PUBLISHABLE.includes(flight.status)) {
      const reason =
        flight.status === "published"
          ? "This flight is already published."
          : flight.status === "paused"
            ? "This flight is paused. Use Resume instead."
            : "This flight is archived and cannot be published.";
      return NextResponse.json({ error: reason }, { status: 409 });
    }

    const readiness = await flightOperatorReadiness(profile);
    if (!readiness.canPublish) {
      return failPublish(user.id, profile.id, flight.id, readiness.issues.join(" "), {
        httpStatus: 409,
        issues: readiness.issues,
      });
    }

    const body = await req.json().catch(() => ({}));
    let paymentId = Number((body as { paymentId?: unknown })?.paymentId) || null;

    // Pressing Publish without naming a payment uses the newest matching payment for this flight.
    if (!paymentId && flight.status === "pending_payment") {
      const [candidate] = await db
        .select()
        .from(payments)
        .where(
          and(
            eq(payments.businessProfileId, profile.id),
            eq(payments.provider, PAYMENT_PROVIDER),
            sql`${payments.metadata}->>'paymentType' = 'publishing-fee'`,
            sql`${payments.metadata}->>'collection' = 'platform'`,
            sql`${payments.metadata}->>'service' = 'flight'`,
            sql`${payments.metadata}->>'listingId' = ${String(flight.id)}`,
          ),
        )
        .orderBy(sql`(${payments.status} = 'succeeded') DESC`, desc(payments.createdAt))
        .limit(1);
      paymentId = candidate?.id ?? null;
    }

    const fee = publishingFeeMwk();
    if (!paymentId) {
      return failPublish(
        user.id,
        profile.id,
        flight.id,
        `Pay the publishing fee of MWK ${fee} to Lumticket before publishing this flight.`,
        { httpStatus: 402, publishingFee: fee },
      );
    }

    const loadPayment = async () =>
      (
        await db
          .select()
          .from(payments)
          .where(and(eq(payments.id, paymentId as number), eq(payments.businessProfileId, profile.id)))
          .limit(1)
      )[0];
    let payment = await loadPayment();
    if (!payment) {
      return failPublish(user.id, profile.id, flight.id, "Publishing-fee payment not found for this business.", {
        httpStatus: 404,
        paymentId,
      });
    }

    // Ask PayChangu directly when the webhook has not arrived yet. Never trust the client.
    if (payment.status === "pending" && payment.provider === PAYMENT_PROVIDER) {
      await settlePaychanguPayment(payment.id);
      payment = (await loadPayment()) ?? payment;
    }
    if (payment.status === "pending") {
      return failPublish(
        user.id,
        profile.id,
        flight.id,
        "PayChangu has not confirmed this payment yet. Approve the prompt on your phone, then press Publish again.",
        { httpStatus: 402, paymentStatus: "pending", paymentId },
      );
    }
    if (payment.status !== "succeeded") {
      return failPublish(user.id, profile.id, flight.id, "This payment did not go through. Start a new publishing-fee payment.", {
        httpStatus: 402,
        paymentStatus: payment.status,
        paymentId,
      });
    }

    const meta = (payment.metadata ?? {}) as Record<string, unknown>;
    const wrong = (reason: string) =>
      failPublish(user.id, profile.id, flight.id, reason, { httpStatus: 400, paymentId });

    if (payment.provider !== PAYMENT_PROVIDER) return wrong("This payment is not from the supported payment provider.");
    if (meta.reversed) return wrong("This payment was reversed and cannot publish a flight.");
    if (meta.paymentType !== "publishing-fee") return wrong("A publishing-fee payment is required.");
    if (meta.collection !== "platform") return wrong("This payment was not collected into Lumticket's platform account.");
    if (meta.service !== "flight") return wrong("This payment was not started for a flight.");
    if (Number(meta.listingId) !== flight.id) return wrong("This payment belongs to a different flight.");
    if (Number(meta.businessProfileId) !== profile.id) return wrong("This payment belongs to a different business.");
    if (meta.merchantAccount === "business") return wrong("The publishing fee must go to Lumticket's platform account.");
    if (meta.initiatedByUserId !== undefined && Number(meta.initiatedByUserId) !== payment.userId) {
      return wrong("This payment's initiator metadata does not match the payer.");
    }
    if (payment.currency.toUpperCase() !== "MWK" || payment.amount < fee) {
      return failPublish(
        user.id,
        profile.id,
        flight.id,
        `The publishing fee is MWK ${fee}. Start a new payment for the current fee.`,
        { httpStatus: 402, paymentId, publishingFee: fee },
      );
    }
    if (
      meta.usedFor ||
      meta.usedForFlightId ||
      meta.usedForParcelServiceId ||
      meta.usedForEventId ||
      meta.usedForScheduleId ||
      meta.usedForListingId
    ) {
      return failPublish(
        user.id,
        profile.id,
        flight.id,
        "This publishing payment has already been used. Start a new publishing-fee payment.",
        { httpStatus: 409, paymentId },
      );
    }

    const [alreadyLinked] = await db
      .select({ id: flightInstances.id })
      .from(flightInstances)
      .where(eq(flightInstances.publishingPaymentId, paymentId))
      .limit(1);
    if (alreadyLinked) {
      return failPublish(
        user.id,
        profile.id,
        flight.id,
        "This publishing payment has already been used to publish a flight.",
        { httpStatus: 409, paymentId },
      );
    }

    const publishedAt = new Date();
    let updated;
    try {
      updated = await db.transaction(async (tx) => {
        // Single-use claim, in the same transaction as the status change. A concurrent publish
        // request fails this conditional update, so one payment can only publish one flight.
        const claimed = await tx.execute(sql`
          UPDATE payments
             SET metadata = COALESCE(metadata, '{}'::jsonb) || ${JSON.stringify({
               usedAt: publishedAt.toISOString(),
               usedFor: "flight-publish",
               usedForFlightId: flight.id,
             })}::jsonb,
                 updated_at = now()
           WHERE id = ${paymentId}
             AND business_profile_id = ${profile.id}
             AND status = 'succeeded'
             AND NOT (COALESCE(metadata, '{}'::jsonb) ? 'usedFor')
             AND NOT (COALESCE(metadata, '{}'::jsonb) ? 'usedForFlightId')
             AND NOT (COALESCE(metadata, '{}'::jsonb) ? 'usedForParcelServiceId')
             AND NOT (COALESCE(metadata, '{}'::jsonb) ? 'usedForEventId')
             AND NOT (COALESCE(metadata, '{}'::jsonb) ? 'usedForScheduleId')
          RETURNING id`);
        if (!claimed.length) throw new Error("Payment already used");

        const [saved] = await tx
          .update(flightInstances)
          .set({
            status: "published",
            publishingPaymentId: paymentId as number,
            publishedAt,
            pausedAt: null,
            archivedAt: null,
            rejectedReason: null,
            updatedAt: publishedAt,
          })
          .where(
            and(
              eq(flightInstances.id, flight.id),
              eq(flightInstances.businessProfileId, profile.id),
              sql`${flightInstances.status} IN ('draft', 'pending_payment', 'ready_to_publish', 'rejected', 'expired')`,
              sql`(${flightInstances.publishingPaymentId} IS NULL OR ${flightInstances.publishingPaymentId} = ${paymentId})`,
            ),
          )
          .returning();
        if (!saved) throw new Error("Flight not publishable");
        return saved;
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : "";
      if (message === "Payment already used" || message === "Flight not publishable") {
        return failPublish(
          user.id,
          profile.id,
          flight.id,
          "This payment has already been used or the flight changed. Start a new publishing-fee payment.",
          { httpStatus: 409, paymentId },
        );
      }
      const pgCode = (err as { code?: string; cause?: { code?: string } })?.code ?? (err as { cause?: { code?: string } })?.cause?.code;
      if (pgCode === "23505") {
        return failPublish(
          user.id,
          profile.id,
          flight.id,
          "This publishing payment has already been used to publish a flight.",
          { httpStatus: 409, paymentId },
        );
      }
      throw err;
    }

    await createAuditLog({
      actorUserId: user.id,
      businessProfileId: profile.id,
      action: "flight.published",
      resourceType: "flight",
      resourceId: flight.id,
      details: {
        paymentId,
        amount: payment.amount,
        currency: payment.currency,
        publishedAt: publishedAt.toISOString(),
      },
    });

    const fares = await db.select().from(flightFares).where(eq(flightFares.flightId, flight.id));
    return NextResponse.json({
      flight: toFlightView(updated, fares),
      readiness,
      paymentId,
    });
  } catch (err) {
    if (err instanceof FlightError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    console.error("Publish flight error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
