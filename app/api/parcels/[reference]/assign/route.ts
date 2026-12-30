import { NextRequest, NextResponse } from "next/server";
import { and, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { couriers, parcelEvents, parcelServices, parcels } from "@/drizzle/schema";
import { getCurrentUser } from "@/lib/auth-kyb";
import { getProfileByUserId } from "@/lib/ownership";
import { ensureOperationalSchema } from "@/lib/ensure-schema";
import { createAuditLog } from "@/lib/audit";
import { toParcelView } from "@/lib/parcels";

/**
 * POST /api/parcels/:reference/assign — assign or change the rider on an open shipment.
 * Body: { courierId: number | null }. Delivered, cancelled and returned parcels are closed.
 */
export async function POST(req: NextRequest, { params }: { params: Promise<{ reference: string }> }) {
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
    if (["delivered", "cancelled", "returned"].includes(parcel.status)) {
      return NextResponse.json({ error: "A closed parcel cannot be reassigned." }, { status: 409 });
    }

    const body = await req.json().catch(() => null);
    const raw = (body as { courierId?: unknown } | null)?.courierId;
    let courierId: number | null = null;
    if (raw !== null && raw !== undefined && raw !== "" && raw !== 0) {
      const requested = Number(raw);
      if (!Number.isInteger(requested) || requested <= 0) {
        return NextResponse.json({ error: "courierId is not valid." }, { status: 400 });
      }
      const [courier] = await db
        .select()
        .from(couriers)
        .where(and(eq(couriers.id, requested), eq(couriers.businessProfileId, profile.id)))
        .limit(1);
      if (!courier) return NextResponse.json({ error: "Rider not found for this business." }, { status: 404 });
      courierId = courier.id;
    }

    const [updated] = await db
      .update(parcels)
      .set({ courierId, updatedAt: new Date() })
      .where(and(eq(parcels.id, parcel.id), eq(parcels.businessProfileId, profile.id)))
      .returning();

    await db.insert(parcelEvents).values({
      parcelId: updated.id,
      location: parcel.origin,
      status: updated.status,
      note: courierId ? "Rider assignment updated." : "Rider unassigned.",
      scannedBy: user.email,
      createdByUserId: user.id,
    });

    await createAuditLog({
      actorUserId: user.id,
      businessProfileId: profile.id,
      action: "parcel.rider-assigned",
      resourceType: "parcel",
      resourceId: updated.id,
      details: { reference: updated.reference, previousCourierId: parcel.courierId, courierId },
    });

    const [courier] = courierId
      ? await db.select({ name: couriers.name }).from(couriers).where(eq(couriers.id, courierId)).limit(1)
      : [];
    const [service] = parcel.serviceId
      ? await db.select({ name: parcelServices.name }).from(parcelServices).where(eq(parcelServices.id, parcel.serviceId)).limit(1)
      : [];

    return NextResponse.json({
      parcel: toParcelView(updated, { courierName: courier?.name ?? null, serviceName: service?.name ?? null }),
    });
  } catch (err) {
    console.error("Assign parcel rider error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
