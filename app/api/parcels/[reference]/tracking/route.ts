import { NextRequest, NextResponse } from "next/server";
import { and, asc, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { businessProfiles, couriers, parcelEvents, parcelServices, parcels } from "@/drizzle/schema";
import { getCurrentUser } from "@/lib/auth-kyb";
import { ensureOperationalSchema } from "@/lib/ensure-schema";

/**
 * GET /api/parcels/:reference/tracking — public parcel tracking timeline.
 * Anonymous callers get masked names and no contact details or money information.
 * The owning business (or a team member with parcel access) sees the full shipment record.
 */
export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ reference: string }> },
) {
  try {
    await ensureOperationalSchema();
    const reference = decodeURIComponent((await params).reference).trim().toUpperCase();

    const [row] = await db
      .select({
        parcel: parcels,
        serviceName: parcelServices.name,
        serviceMinDays: parcelServices.expectedDeliveryMinDays,
        serviceMaxDays: parcelServices.expectedDeliveryMaxDays,
        courierName: couriers.name,
      })
      .from(parcels)
      .leftJoin(parcelServices, eq(parcels.serviceId, parcelServices.id))
      .leftJoin(couriers, eq(parcels.courierId, couriers.id))
      .where(eq(parcels.reference, reference))
      .limit(1);
    if (!row) return NextResponse.json({ error: "Not found" }, { status: 404 });
    const parcel = row.parcel;

    const events = await db
      .select()
      .from(parcelEvents)
      .where(eq(parcelEvents.parcelId, parcel.id))
      .orderBy(asc(parcelEvents.occurredAt));

    const user = await getCurrentUser(req);
    let isOwner = false;
    if (user) {
      const [owned] = await db
        .select({ id: businessProfiles.id })
        .from(businessProfiles)
        .where(
          and(
            eq(businessProfiles.id, parcel.businessProfileId),
            eq(businessProfiles.userId, user.ownerId),
          ),
        )
        .limit(1);
      isOwner = Boolean(owned);
    }

    const publicView = {
      reference: parcel.reference,
      status: parcel.status,
      origin: parcel.origin,
      destination: parcel.destination,
      senderName: mask(parcel.senderName),
      recipientName: mask(parcel.recipientName),
      category: parcel.category ?? null,
      weightKg: parcel.weightKg,
      serviceName: row.serviceName ?? null,
      courierName: row.courierName ?? null,
      pickupType: parcel.pickupType,
      estimatedDelivery:
        row.serviceMinDays !== null && row.serviceMaxDays !== null
          ? { minDays: row.serviceMinDays, maxDays: row.serviceMaxDays }
          : null,
      deliveredAt: parcel.deliveredAt ?? null,
      timeline: events.map((event) => ({
        location: event.location,
        status: event.status,
        note: event.note ?? null,
        occurredAt: event.occurredAt,
      })),
    };

    if (!isOwner) return NextResponse.json(publicView);

    return NextResponse.json({
      ...publicView,
      id: parcel.id,
      businessProfileId: parcel.businessProfileId,
      serviceId: parcel.serviceId ?? null,
      senderName: parcel.senderName,
      senderPhone: parcel.senderPhone ?? null,
      senderEmail: parcel.senderEmail ?? null,
      recipientName: parcel.recipientName,
      recipientPhone: parcel.recipientPhone ?? null,
      recipientEmail: parcel.recipientEmail ?? null,
      pickupAddress: parcel.pickupAddress ?? null,
      deliveryAddress: parcel.deliveryAddress ?? null,
      itemDescription: parcel.itemDescription ?? null,
      declaredValue: parcel.declaredValue,
      pricingBreakdown: parcel.pricingBreakdown ?? null,
      pickupDate: parcel.pickupDate ?? null,
      pickupWindow: parcel.pickupWindow ?? null,
      deliveryInstructions: parcel.deliveryInstructions ?? null,
      amount: parcel.amount,
      currency: parcel.currency,
      paymentStatus: parcel.paymentStatus,
      commissionRate: parcel.commissionRate ? Number(parcel.commissionRate) : null,
      commissionAmount: parcel.commissionAmount,
      deliveryAttempts: parcel.deliveryAttempts,
      proofOfDelivery: parcel.proofOfDelivery ?? null,
      cancelledAt: parcel.cancelledAt ?? null,
      courierId: parcel.courierId ?? null,
      timeline: events.map((event) => ({
        location: event.location,
        status: event.status,
        note: event.note ?? null,
        scannedBy: event.scannedBy,
        occurredAt: event.occurredAt,
      })),
    });
  } catch (err) {
    console.error("Track parcel error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}

function mask(name: string) {
  const clean = name.trim();
  if (!clean) return "***";
  const parts = clean.split(/\s+/);
  return parts.length > 1 ? `${parts[0].slice(0, 1)}*** ${parts[parts.length - 1].slice(0, 1)}***` : `${clean.slice(0, 1)}***`;
}
