import { NextRequest, NextResponse } from "next/server";
import { and, asc, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { couriers, parcelEvents, parcelServices, parcels } from "@/drizzle/schema";
import { getCurrentUser } from "@/lib/auth-kyb";
import { getProfileByUserId } from "@/lib/ownership";
import { ensureOperationalSchema } from "@/lib/ensure-schema";
import { createAuditLog } from "@/lib/audit";
import { PARCEL_STATUS_FLOW, toParcelView } from "@/lib/parcels";

const CLOSED_STATUSES = ["delivered", "cancelled", "returned"];

type TextField = {
  key: "senderName" | "senderPhone" | "senderEmail" | "recipientName" | "recipientPhone" | "recipientEmail" | "pickupAddress" | "deliveryAddress" | "itemDescription" | "pickupWindow" | "deliveryInstructions";
  max: number;
  required?: boolean;
};

const TEXT_FIELDS: TextField[] = [
  { key: "senderName", max: 255, required: true },
  { key: "senderPhone", max: 50 },
  { key: "senderEmail", max: 255 },
  { key: "recipientName", max: 255, required: true },
  { key: "recipientPhone", max: 50 },
  { key: "recipientEmail", max: 255 },
  { key: "pickupAddress", max: 500 },
  { key: "deliveryAddress", max: 500 },
  { key: "itemDescription", max: 1000 },
  { key: "pickupWindow", max: 120 },
  { key: "deliveryInstructions", max: 1000 },
];

/**
 * GET /api/parcels/:reference — one owned shipment with its timeline.
 * PATCH /api/parcels/:reference — edit contact, address and handling details.
 * DELETE /api/parcels/:reference — delete an unpaid shipment that has not moved yet.
 */
export async function GET(req: NextRequest, { params }: { params: Promise<{ reference: string }> }) {
  try {
    await ensureOperationalSchema();
    const user = await getCurrentUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    const profile = await getProfileByUserId(user.ownerId);
    if (!profile) return NextResponse.json({ error: "Business profile not found" }, { status: 404 });

    const reference = decodeURIComponent((await params).reference).trim().toUpperCase();
    const [row] = await db
      .select({ parcel: parcels, serviceName: parcelServices.name, courierName: couriers.name })
      .from(parcels)
      .leftJoin(parcelServices, eq(parcels.serviceId, parcelServices.id))
      .leftJoin(couriers, eq(parcels.courierId, couriers.id))
      .where(and(eq(parcels.reference, reference), eq(parcels.businessProfileId, profile.id)))
      .limit(1);
    if (!row) return NextResponse.json({ error: "Parcel not found" }, { status: 404 });

    const events = await db
      .select()
      .from(parcelEvents)
      .where(eq(parcelEvents.parcelId, row.parcel.id))
      .orderBy(asc(parcelEvents.occurredAt));

    return NextResponse.json({
      parcel: toParcelView(row.parcel, {
        serviceName: row.serviceName ?? null,
        courierName: row.courierName ?? null,
        allowedStatuses: PARCEL_STATUS_FLOW[row.parcel.status] ?? [],
      }),
      timeline: events,
    });
  } catch (err) {
    console.error("Read parcel error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}

export async function PATCH(req: NextRequest, { params }: { params: Promise<{ reference: string }> }) {
  try {
    await ensureOperationalSchema();
    const user = await getCurrentUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    const profile = await getProfileByUserId(user.ownerId);
    if (!profile) return NextResponse.json({ error: "Business profile not found" }, { status: 404 });

    const reference = decodeURIComponent((await params).reference).trim().toUpperCase();
    const [parcel] = await db
      .select()
      .from(parcels)
      .where(and(eq(parcels.reference, reference), eq(parcels.businessProfileId, profile.id)))
      .limit(1);
    if (!parcel) return NextResponse.json({ error: "Parcel not found" }, { status: 404 });
    if (CLOSED_STATUSES.includes(parcel.status)) {
      return NextResponse.json({ error: "A delivered, cancelled or returned parcel cannot be edited." }, { status: 409 });
    }

    const body = await req.json().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return NextResponse.json({ error: "Send the parcel changes as JSON." }, { status: 400 });
    }
    const input = body as Record<string, unknown>;

    type ParcelUpdates = {
      senderName?: string;
      senderPhone?: string | null;
      senderEmail?: string | null;
      recipientName?: string;
      recipientPhone?: string | null;
      recipientEmail?: string | null;
      pickupAddress?: string | null;
      deliveryAddress?: string | null;
      itemDescription?: string | null;
      pickupWindow?: string | null;
      deliveryInstructions?: string | null;
      courierId?: number | null;
    };
    const updates: ParcelUpdates = {};

    for (const field of TEXT_FIELDS) {
      if (!Object.prototype.hasOwnProperty.call(input, field.key)) continue;
      const raw = input[field.key];
      if (raw !== null && raw !== undefined && typeof raw !== "string") {
        return NextResponse.json({ error: `${field.key} must be text.` }, { status: 400 });
      }
      const clean = typeof raw === "string" ? raw.trim().slice(0, field.max) : "";
      if (field.required && !clean) {
        return NextResponse.json({ error: `${field.key} cannot be empty.` }, { status: 400 });
      }
      (updates as Record<string, unknown>)[field.key] = field.required ? clean : clean || null;
    }

    if (Object.prototype.hasOwnProperty.call(input, "courierId")) {
      if (input.courierId === null || input.courierId === "" || input.courierId === 0) {
        updates.courierId = null;
      } else {
        const requested = Number(input.courierId);
        if (!Number.isInteger(requested) || requested <= 0) {
          return NextResponse.json({ error: "courierId is not valid." }, { status: 400 });
        }
        const [courier] = await db
          .select({ id: couriers.id })
          .from(couriers)
          .where(and(eq(couriers.id, requested), eq(couriers.businessProfileId, profile.id)))
          .limit(1);
        if (!courier) return NextResponse.json({ error: "Rider not found for this business." }, { status: 404 });
        updates.courierId = courier.id;
      }
    }

    if (Object.keys(updates).length === 0) {
      return NextResponse.json({ error: "Send at least one field to update." }, { status: 400 });
    }

    const now = new Date();
    const [updated] = await db
      .update(parcels)
      .set({ ...updates, updatedAt: now })
      .where(and(eq(parcels.id, parcel.id), eq(parcels.businessProfileId, profile.id)))
      .returning();

    await createAuditLog({
      actorUserId: user.id,
      businessProfileId: profile.id,
      action: "parcel.updated",
      resourceType: "parcel",
      resourceId: updated.id,
      details: { reference: updated.reference, fields: Object.keys(updates) },
    });

    const [service] = parcel.serviceId
      ? await db.select({ name: parcelServices.name }).from(parcelServices).where(eq(parcelServices.id, parcel.serviceId)).limit(1)
      : [];
    const [courier] = updated.courierId
      ? await db.select({ name: couriers.name }).from(couriers).where(eq(couriers.id, updated.courierId)).limit(1)
      : [];

    return NextResponse.json({
      parcel: toParcelView(updated, {
        serviceName: service?.name ?? null,
        courierName: courier?.name ?? null,
        allowedStatuses: PARCEL_STATUS_FLOW[updated.status] ?? [],
      }),
    });
  } catch (err) {
    console.error("Update parcel error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}

export async function DELETE(req: NextRequest, { params }: { params: Promise<{ reference: string }> }) {
  try {
    await ensureOperationalSchema();
    const user = await getCurrentUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    const profile = await getProfileByUserId(user.ownerId);
    if (!profile) return NextResponse.json({ error: "Business profile not found" }, { status: 404 });

    const reference = decodeURIComponent((await params).reference).trim().toUpperCase();
    const [parcel] = await db
      .select()
      .from(parcels)
      .where(and(eq(parcels.reference, reference), eq(parcels.businessProfileId, profile.id)))
      .limit(1);
    if (!parcel) return NextResponse.json({ error: "Parcel not found" }, { status: 404 });
    if (parcel.status !== "registered" || parcel.paymentStatus === "paid" || parcel.paymentId) {
      return NextResponse.json(
        {
          error:
            parcel.paymentStatus === "paid" || parcel.paymentId
              ? "A paid shipment cannot be deleted. Cancel it from the status update instead."
              : "Only a shipment that has not started delivery can be deleted. Cancel it from the status update instead.",
        },
        { status: 409 },
      );
    }

    await db.transaction(async (tx) => {
      await tx.delete(parcelEvents).where(eq(parcelEvents.parcelId, parcel.id));
      await tx
        .delete(parcels)
        .where(and(eq(parcels.id, parcel.id), eq(parcels.businessProfileId, profile.id), eq(parcels.status, "registered")));
    });

    await createAuditLog({
      actorUserId: user.id,
      businessProfileId: profile.id,
      action: "parcel.deleted",
      resourceType: "parcel",
      resourceId: parcel.id,
      details: { reference: parcel.reference, amount: parcel.amount },
    });

    return NextResponse.json({ success: true });
  } catch (err) {
    console.error("Delete parcel error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
