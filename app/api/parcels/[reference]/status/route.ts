import { NextRequest, NextResponse } from "next/server";
import { and, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { couriers, parcelEvents, parcelServices, parcels } from "@/drizzle/schema";
import { getCurrentUser } from "@/lib/auth-kyb";
import { getProfileByUserId } from "@/lib/ownership";
import { ensureOperationalSchema } from "@/lib/ensure-schema";
import { createAuditLog } from "@/lib/audit";
import {
  PARCEL_STATUS_FLOW,
  syncParcelBooking,
  toParcelView,
} from "@/lib/parcels";

function textOrNull(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (!text) return null;
  return text.slice(0, max);
}

/**
 * POST /api/parcels/:reference/status — advance a shipment through the controlled delivery workflow.
 * Body: { status, location?, note?, courierId?, receivedBy?, proofNote? }
 * The server enforces allowed transitions. Marking a parcel delivered requires proof of delivery
 * (who received it). Every change adds a timeline event and an audit record.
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

    const body = await req.json().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return NextResponse.json({ error: "Send the status update as JSON." }, { status: 400 });
    }
    const input = body as Record<string, unknown>;
    const target = String(input.status ?? "").trim() as keyof typeof PARCEL_STATUS_FLOW;
    if (!target || !(target in PARCEL_STATUS_FLOW) || target === "failed") {
      return NextResponse.json({ error: "Unknown parcel status." }, { status: 400 });
    }
    if (target === parcel.status) {
      return NextResponse.json({ error: `This parcel is already ${target.replace(/-/g, " ")}.` }, { status: 409 });
    }
    const allowed = PARCEL_STATUS_FLOW[parcel.status] ?? [];
    if (!allowed.includes(target)) {
      return NextResponse.json(
        {
          error: `Cannot move this parcel from ${parcel.status.replace(/-/g, " ")} to ${target.replace(/-/g, " ")}.`,
          allowedStatuses: allowed,
        },
        { status: 409 },
      );
    }

    let courierId = parcel.courierId;
    if (Object.prototype.hasOwnProperty.call(input, "courierId")) {
      if (input.courierId === null || input.courierId === "" || input.courierId === 0) {
        courierId = null;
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
        courierId = requested;
      }
    }
    if (target === "out-for-delivery" && !courierId) {
      return NextResponse.json({ error: "Assign a rider before marking this parcel out for delivery." }, { status: 400 });
    }

    const now = new Date();
    const receivedBy = textOrNull(input.receivedBy, 160);
    const note = textOrNull(input.note, 1000);
    const proofNote = textOrNull(input.proofNote, 1000);
    if (target === "delivered" && (!receivedBy || receivedBy.length < 2)) {
      return NextResponse.json({ error: "Enter who received the parcel to complete delivery." }, { status: 400 });
    }
    if (target === "delivery-failed" && !note) {
      return NextResponse.json({ error: "Add a reason or note for the failed delivery attempt." }, { status: 400 });
    }

    const defaultLocation: Record<string, string> = {
      "picked-up": parcel.origin,
      "in-transit": parcel.origin,
      "at-branch": parcel.destination,
      "out-for-delivery": parcel.destination,
      delivered: parcel.destination,
      "delivery-failed": parcel.destination,
      cancelled: parcel.origin,
      returned: parcel.origin,
    };
    const location = (textOrNull(input.location, 255) ?? defaultLocation[target] ?? parcel.origin).slice(0, 255);

    const proofOfDelivery =
      target === "delivered"
        ? { receivedBy, note: proofNote ?? note ?? null, deliveredAt: now.toISOString() }
        : parcel.proofOfDelivery ?? null;
    const deliveryAttempts = target === "delivery-failed" ? parcel.deliveryAttempts + 1 : parcel.deliveryAttempts;

    const updated = await db.transaction(async (tx) => {
      const [saved] = await tx
        .update(parcels)
        .set({
          status: target,
          courierId,
          deliveryAttempts,
          proofOfDelivery: proofOfDelivery ?? undefined,
          deliveredAt: target === "delivered" ? now : parcel.deliveredAt,
          cancelledAt: target === "cancelled" ? now : parcel.cancelledAt,
          updatedAt: now,
        })
        .where(and(eq(parcels.id, parcel.id), eq(parcels.businessProfileId, profile.id), eq(parcels.status, parcel.status)))
        .returning();
      if (!saved) throw new Error("Parcel status changed");

      await tx.insert(parcelEvents).values({
        parcelId: saved.id,
        location,
        status: target,
        note:
          target === "delivered"
            ? note ?? `Delivered to ${receivedBy}.`
            : note ?? `Status changed to ${target.replace(/-/g, " ")}.`,
        scannedBy: user.email,
        createdByUserId: user.id,
      });

      await syncParcelBooking(tx, saved);
      return saved;
    });

    const [service] = savedOrEmpty(parcel.serviceId)
      ? await db
          .select({ name: parcelServices.name })
          .from(parcelServices)
          .where(eq(parcelServices.id, parcel.serviceId as number))
          .limit(1)
      : [];
    const [courier] = updated.courierId
      ? await db.select({ name: couriers.name }).from(couriers).where(eq(couriers.id, updated.courierId)).limit(1)
      : [];

    await createAuditLog({
      actorUserId: user.id,
      businessProfileId: profile.id,
      action: "parcel.status-updated",
      resourceType: "parcel",
      resourceId: updated.id,
      details: {
        reference: updated.reference,
        from: parcel.status,
        to: target,
        location,
        courierId: updated.courierId,
        deliveryAttempt: target === "delivery-failed" ? deliveryAttempts : undefined,
      },
    });

    return NextResponse.json({
      parcel: toParcelView(updated, {
        serviceName: service?.name ?? null,
        courierName: courier?.name ?? null,
        allowedStatuses: PARCEL_STATUS_FLOW[target] ?? [],
      }),
    });
  } catch (err) {
    if (err instanceof Error && err.message === "Parcel status changed") {
      return NextResponse.json({ error: "This parcel changed in another request. Refresh and try again." }, { status: 409 });
    }
    console.error("Update parcel status error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}

function savedOrEmpty(value: number | null): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}
