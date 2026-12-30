import { NextRequest, NextResponse } from "next/server";
import { and, desc, eq, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { parcelServices, payments } from "@/drizzle/schema";
import { getCurrentUser } from "@/lib/auth-kyb";
import { getProfileByUserId } from "@/lib/ownership";
import { ensureOperationalSchema } from "@/lib/ensure-schema";
import { createAuditLog } from "@/lib/audit";
import { publishingFeeMwk } from "@/lib/fees";
import { PAYMENT_PROVIDER, settlePaychanguPayment } from "@/lib/paychangu";
import {
  ParcelError,
  parcelServiceReadiness,
  toParcelServiceView,
} from "@/lib/parcels";

const PUBLISHABLE = ["draft", "pending_payment", "ready_to_publish", "rejected", "expired"];

async function failPublish(
  req: NextRequest,
  actorUserId: number,
  businessProfileId: number,
  serviceId: number,
  reason: string,
  extra: Record<string, unknown> = {},
) {
  await createAuditLog({
    actorUserId,
    businessProfileId,
    action: "parcel-service.publish-failed",
    resourceType: "parcel-service",
    resourceId: serviceId,
    details: { reason, ...extra },
  }).catch(() => undefined);
  return NextResponse.json({ error: reason, ...extra }, { status: Number(extra.httpStatus) || 400 });
}

/**
 * POST /api/parcel-services/:id/publish — verify and atomically claim one publishing payment,
 * then make the courier service public. The payment must be a succeeded, unused platform payment
 * tagged for this exact parcel listing. Repeating the request returns 409.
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
    const [service] = await db
      .select()
      .from(parcelServices)
      .where(and(eq(parcelServices.id, id), eq(parcelServices.businessProfileId, profile.id)))
      .limit(1);
    if (!service) return NextResponse.json({ error: "Not found" }, { status: 404 });

    if (!PUBLISHABLE.includes(service.status)) {
      const reason =
        service.status === "published"
          ? "This parcel service is already published."
          : service.status === "paused"
            ? "This parcel service is paused. Use Resume instead."
            : "This parcel service is archived and cannot be published.";
      return NextResponse.json({ error: reason }, { status: 409 });
    }

    const readiness = await parcelServiceReadiness(profile);
    if (!readiness.canPublish) {
      return failPublish(req, user.id, profile.id, service.id, readiness.issues.join(" "), {
        httpStatus: 409,
        issues: readiness.issues,
      });
    }

    const body = await req.json().catch(() => ({}));
    let paymentId = Number((body as { paymentId?: unknown })?.paymentId) || null;

    // Pressing Publish without naming a payment uses the newest matching payment for this listing.
    if (!paymentId && service.status === "pending_payment") {
      const [candidate] = await db
        .select()
        .from(payments)
        .where(
          and(
            eq(payments.businessProfileId, profile.id),
            eq(payments.provider, PAYMENT_PROVIDER),
            sql`${payments.metadata}->>'paymentType' = 'publishing-fee'`,
            sql`${payments.metadata}->>'collection' = 'platform'`,
            sql`${payments.metadata}->>'service' = 'parcel'`,
            sql`${payments.metadata}->>'listingId' = ${String(service.id)}`,
          ),
        )
        .orderBy(sql`(${payments.status} = 'succeeded') DESC`, desc(payments.createdAt))
        .limit(1);
      paymentId = candidate?.id ?? null;
    }

    const fee = publishingFeeMwk();
    if (!paymentId) {
      return failPublish(req, user.id, profile.id, service.id, `Pay the publishing fee of MWK ${fee} to Lumticket before publishing this parcel service.`, {
        httpStatus: 402,
        publishingFee: fee,
      });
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
      return failPublish(req, user.id, profile.id, service.id, "Publishing-fee payment not found for this business.", {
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
      return failPublish(req, user.id, profile.id, service.id, "PayChangu has not confirmed this payment yet. Approve the prompt on your phone, then press Publish again.", {
        httpStatus: 402,
        paymentStatus: "pending",
        paymentId,
      });
    }
    if (payment.status !== "succeeded") {
      return failPublish(req, user.id, profile.id, service.id, "This payment did not go through. Start a new publishing-fee payment.", {
        httpStatus: 402,
        paymentStatus: payment.status,
        paymentId,
      });
    }

    const meta = (payment.metadata ?? {}) as Record<string, unknown>;
    const wrong = (reason: string) =>
      failPublish(req, user.id, profile.id, service.id, reason, { httpStatus: 400, paymentId });

    if (payment.provider !== PAYMENT_PROVIDER) return wrong("This payment is not from the supported payment provider.");
    if (meta.reversed) return wrong("This payment was reversed and cannot publish a listing.");
    if (meta.paymentType !== "publishing-fee") return wrong("A publishing-fee payment is required.");
    if (meta.collection !== "platform") return wrong("This payment was not collected into Lumticket's platform account.");
    if (meta.service !== "parcel") return wrong("This payment was not started for a parcel service.");
    if (Number(meta.listingId) !== service.id) return wrong("This payment belongs to a different parcel service.");
    if (Number(meta.businessProfileId) !== profile.id) return wrong("This payment belongs to a different business.");
    if (meta.merchantAccount === "business") return wrong("The publishing fee must go to Lumticket's platform account.");
    if (meta.initiatedByUserId !== undefined && Number(meta.initiatedByUserId) !== payment.userId) {
      return wrong("This payment's initiator metadata does not match the payer.");
    }
    if (payment.currency.toUpperCase() !== "MWK" || payment.amount < fee) {
      return failPublish(req, user.id, profile.id, service.id, `The publishing fee is MWK ${fee}. Start a new payment for the current fee.`, {
        httpStatus: 402,
        paymentId,
        publishingFee: fee,
      });
    }
    if (
      meta.usedFor ||
      meta.usedForParcelServiceId ||
      meta.usedForEventId ||
      meta.usedForScheduleId ||
      meta.usedForListingId
    ) {
      return failPublish(req, user.id, profile.id, service.id, "This publishing payment has already been used. Start a new publishing-fee payment.", {
        httpStatus: 409,
        paymentId,
      });
    }

    const [alreadyLinked] = await db
      .select({ id: parcelServices.id })
      .from(parcelServices)
      .where(eq(parcelServices.publishingPaymentId, paymentId))
      .limit(1);
    if (alreadyLinked) {
      return failPublish(req, user.id, profile.id, service.id, "This publishing payment has already been used to publish a service.", {
        httpStatus: 409,
        paymentId,
      });
    }

    const publishedAt = new Date();
    let updated;
    try {
      updated = await db.transaction(async (tx) => {
        // Single-use claim, in the same transaction as the status change. A concurrent publish
        // request fails this conditional update, so one payment can only publish one service.
        const claimed = await tx.execute(sql`
          UPDATE payments
             SET metadata = COALESCE(metadata, '{}'::jsonb) || ${JSON.stringify({
               usedAt: publishedAt.toISOString(),
               usedFor: "parcel-service-publish",
               usedForParcelServiceId: service.id,
             })}::jsonb,
                 updated_at = now()
           WHERE id = ${paymentId}
             AND business_profile_id = ${profile.id}
             AND status = 'succeeded'
             AND NOT (COALESCE(metadata, '{}'::jsonb) ? 'usedFor')
             AND NOT (COALESCE(metadata, '{}'::jsonb) ? 'usedForParcelServiceId')
             AND NOT (COALESCE(metadata, '{}'::jsonb) ? 'usedForEventId')
             AND NOT (COALESCE(metadata, '{}'::jsonb) ? 'usedForScheduleId')
          RETURNING id`);
        if (!claimed.length) throw new Error("Payment already used");

        const [saved] = await tx
          .update(parcelServices)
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
              eq(parcelServices.id, service.id),
              eq(parcelServices.businessProfileId, profile.id),
              sql`${parcelServices.status} IN ('draft', 'pending_payment', 'ready_to_publish', 'rejected', 'expired')`,
              sql`(${parcelServices.publishingPaymentId} IS NULL OR ${parcelServices.publishingPaymentId} = ${paymentId})`,
            ),
          )
          .returning();
        if (!saved) throw new Error("Service not publishable");
        return saved;
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : "";
      if (message === "Payment already used" || message === "Service not publishable") {
        return failPublish(req, user.id, profile.id, service.id, "This payment has already been used or the service changed. Start a new publishing-fee payment.", {
          httpStatus: 409,
          paymentId,
        });
      }
      const pgCode = (err as { code?: string; cause?: { code?: string } })?.code ?? (err as { cause?: { code?: string } })?.cause?.code;
      if (pgCode === "23505") {
        return failPublish(req, user.id, profile.id, service.id, "This publishing payment has already been used to publish a service.", {
          httpStatus: 409,
          paymentId,
        });
      }
      throw err;
    }

    await createAuditLog({
      actorUserId: user.id,
      businessProfileId: profile.id,
      action: "parcel-service.published",
      resourceType: "parcel-service",
      resourceId: service.id,
      details: {
        paymentId,
        amount: payment.amount,
        currency: payment.currency,
        publishedAt: publishedAt.toISOString(),
      },
    });

    return NextResponse.json({
      parcelService: toParcelServiceView(updated, { shipmentCount: 0 }),
      readiness,
      paymentId,
    });
  } catch (err) {
    if (err instanceof ParcelError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    console.error("Publish parcel service error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
