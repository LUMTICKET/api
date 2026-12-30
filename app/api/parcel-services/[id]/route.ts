import { NextRequest, NextResponse } from "next/server";
import { and, desc, eq, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { parcelServices, parcels, payments } from "@/drizzle/schema";
import { getCurrentUser } from "@/lib/auth-kyb";
import { getProfileByUserId } from "@/lib/ownership";
import { ensureOperationalSchema } from "@/lib/ensure-schema";
import { createAuditLog } from "@/lib/audit";
import {
  materialParcelServiceChanges,
  ParcelError,
  parcelServiceCanEdit,
  parcelServiceReadiness,
  toParcelServiceView,
  validateParcelServiceInput,
} from "@/lib/parcels";

async function loadOwnedService(id: number, profileId: number) {
  const [row] = await db
    .select()
    .from(parcelServices)
    .where(and(eq(parcelServices.id, id), eq(parcelServices.businessProfileId, profileId)))
    .limit(1);
  return row ?? null;
}

async function publishingPaymentsFor(serviceId: number, businessProfileId: number) {
  const rows = await db
    .select()
    .from(payments)
    .where(
      and(
        eq(payments.businessProfileId, businessProfileId),
        sql`${payments.metadata}->>'paymentType' = 'publishing-fee'`,
        sql`${payments.metadata}->>'service' = 'parcel'`,
        sql`${payments.metadata}->>'listingId' = ${String(serviceId)}`,
      ),
    )
    .orderBy(desc(payments.createdAt))
    .limit(10);
  return rows.map((payment) => ({
    id: payment.id,
    status: payment.status,
    amount: payment.amount,
    currency: payment.currency,
    method: payment.method,
    reference: payment.reference,
    paidAt: payment.paidAt ?? null,
    createdAt: payment.createdAt,
    metadata: payment.metadata,
  }));
}

/** GET /api/parcel-services/:id — one owned service, its readiness and recent publishing payments. */
export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    await ensureOperationalSchema();
    const user = await getCurrentUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    const profile = await getProfileByUserId(user.ownerId);
    if (!profile) return NextResponse.json({ error: "Business profile not found" }, { status: 404 });

    const id = Number((await params).id);
    if (!Number.isInteger(id) || id <= 0) return NextResponse.json({ error: "Not found" }, { status: 404 });
    const existing = await loadOwnedService(id, profile.id);
    if (!existing) return NextResponse.json({ error: "Not found" }, { status: 404 });

    const [readiness, publishingPayments, shipmentCount] = await Promise.all([
      parcelServiceReadiness(profile),
      publishingPaymentsFor(id, profile.id),
      db
        .select({ count: sql<number>`count(*)::int` })
        .from(parcels)
        .where(eq(parcels.serviceId, id))
        .then((rows) => rows[0]?.count ?? 0),
    ]);

    return NextResponse.json({
      parcelService: toParcelServiceView(existing, { shipmentCount }),
      readiness,
      publishingPayments,
    });
  } catch (err) {
    console.error("Read parcel service error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}

/**
 * PUT /api/parcel-services/:id — edit a service.
 * Material changes to a published or paused listing need `republish: true` and a fresh publishing fee.
 * Status, ownership and payment links can never be changed directly from the request body.
 */
export async function PUT(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    await ensureOperationalSchema();
    const user = await getCurrentUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    const profile = await getProfileByUserId(user.ownerId);
    if (!profile) return NextResponse.json({ error: "Business profile not found" }, { status: 404 });

    const id = Number((await params).id);
    if (!Number.isInteger(id) || id <= 0) return NextResponse.json({ error: "Not found" }, { status: 404 });
    const existing = await loadOwnedService(id, profile.id);
    if (!existing) return NextResponse.json({ error: "Not found" }, { status: 404 });
    if (!parcelServiceCanEdit(existing.status)) {
      return NextResponse.json({ error: "An archived parcel service cannot be edited. Create a new service instead." }, { status: 409 });
    }

    const body = await req.json().catch(() => null);
    const input = validateParcelServiceInput(body, existing);
    const changes = materialParcelServiceChanges(existing, input);
    const activeListing = existing.status === "published" || existing.status === "paused" || existing.status === "ready_to_publish";

    if (existing.status === "pending_payment" && changes.length > 0) {
      return NextResponse.json(
        {
          error: "A publishing payment is pending for this service. Wait for it to settle, then edit and republish if needed.",
          code: "PAYMENT_PENDING",
        },
        { status: 409 },
      );
    }

    if (activeListing && changes.length > 0) {
      const republish = Boolean((body as { republish?: unknown } | null)?.republish);
      if (!republish) {
        return NextResponse.json(
          {
            error: "This change affects coverage, pricing or the service identity. Confirm republish and pay the publishing fee again.",
            code: "REPUBLISH_REQUIRED",
            changes,
          },
          { status: 409 },
        );
      }
    }

    const republishing = activeListing && changes.length > 0;
    const nextStatus = republishing ? "pending_payment" : existing.status;
    const [updated] = await db
      .update(parcelServices)
      .set({
        ...input,
        status: nextStatus,
        ...(republishing ? { publishingPaymentId: null, publishedAt: null, pausedAt: null } : {}),
        updatedAt: new Date(),
      })
      .where(and(eq(parcelServices.id, id), eq(parcelServices.businessProfileId, profile.id)))
      .returning();

    await createAuditLog({
      actorUserId: user.id,
      businessProfileId: profile.id,
      action: "parcel-service.updated",
      resourceType: "parcel-service",
      resourceId: id,
      details: {
        changes,
        republishRequired: republishing,
        previousStatus: existing.status,
        status: nextStatus,
      },
    });

    const [readiness, publishingPayments, shipmentCount] = await Promise.all([
      parcelServiceReadiness(profile),
      publishingPaymentsFor(id, profile.id),
      db
        .select({ count: sql<number>`count(*)::int` })
        .from(parcels)
        .where(eq(parcels.serviceId, id))
        .then((rows) => rows[0]?.count ?? 0),
    ]);

    return NextResponse.json({
      parcelService: toParcelServiceView(updated, { shipmentCount }),
      readiness,
      publishingPayments,
      ...(republishing ? { republishRequired: true, changes } : {}),
    });
  } catch (err) {
    if (err instanceof ParcelError) {
      return NextResponse.json({ error: err.message, ...(err.code ? { code: err.code } : {}) }, { status: err.status });
    }
    console.error("Update parcel service error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}

/** DELETE /api/parcel-services/:id — archive safely. Payment and shipment history is preserved. */
export async function DELETE(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    await ensureOperationalSchema();
    const user = await getCurrentUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    const profile = await getProfileByUserId(user.ownerId);
    if (!profile) return NextResponse.json({ error: "Business profile not found" }, { status: 404 });

    const id = Number((await params).id);
    if (!Number.isInteger(id) || id <= 0) return NextResponse.json({ error: "Not found" }, { status: 404 });
    const existing = await loadOwnedService(id, profile.id);
    if (!existing) return NextResponse.json({ error: "Not found" }, { status: 404 });

    if (existing.status === "archived") {
      return NextResponse.json({ success: true, parcelService: toParcelServiceView(existing) });
    }

    const [updated] = await db
      .update(parcelServices)
      .set({ status: "archived", archivedAt: new Date(), pausedAt: null, updatedAt: new Date() })
      .where(and(eq(parcelServices.id, id), eq(parcelServices.businessProfileId, profile.id)))
      .returning();

    await createAuditLog({
      actorUserId: user.id,
      businessProfileId: profile.id,
      action: "parcel-service.archived",
      resourceType: "parcel-service",
      resourceId: id,
      details: { previousStatus: existing.status, publishingPaymentId: existing.publishingPaymentId },
    });

    return NextResponse.json({ success: true, parcelService: toParcelServiceView(updated) });
  } catch (err) {
    console.error("Archive parcel service error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
