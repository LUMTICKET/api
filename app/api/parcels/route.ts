import { NextRequest, NextResponse } from "next/server";
import { and, desc, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { couriers, parcelEvents, parcelServices, parcels } from "@/drizzle/schema";
import { getCurrentUser } from "@/lib/auth-kyb";
import { getProfileByUserId } from "@/lib/ownership";
import { ensureOperationalSchema } from "@/lib/ensure-schema";
import { createAuditLog } from "@/lib/audit";
import {
  PARCEL_STATUS_FLOW,
  ParcelError,
  parcelReference,
  parcelServiceHasCapacity,
  prepareParcelShipment,
  toParcelView,
} from "@/lib/parcels";

const LEGACY_BASE_FEE = 5000; // minor units
const LEGACY_PER_KG = 2500; // minor units per kg

/**
 * GET /api/parcels — the business's parcel queue (owned profile).
 * Optional ?status=registered|in-transit|... and ?serviceId= filters.
 * POST /api/parcels — register a shipment at the counter, or through a published service.
 * When serviceId is sent, coverage, category, weight, capacity and price are all checked and
 * calculated on the server from that service; client-supplied amount/status are ignored.
 */
export async function GET(req: NextRequest) {
  try {
    await ensureOperationalSchema();
    const user = await getCurrentUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const profile = await getProfileByUserId(user.ownerId);
    if (!profile) return NextResponse.json({ error: "Business profile not found" }, { status: 404 });

    const params = req.nextUrl.searchParams;
    const status = params.get("status");
    if (status && !(status in PARCEL_STATUS_FLOW)) {
      return NextResponse.json({ error: "Unknown parcel status" }, { status: 400 });
    }
    const serviceId = Number(params.get("serviceId"));
    const serviceFilter = Number.isInteger(serviceId) && serviceId > 0 ? serviceId : null;

    const rows = await db
      .select({
        parcel: parcels,
        serviceName: parcelServices.name,
        courierName: couriers.name,
      })
      .from(parcels)
      .leftJoin(parcelServices, eq(parcels.serviceId, parcelServices.id))
      .leftJoin(couriers, eq(parcels.courierId, couriers.id))
      .where(
        and(
          eq(parcels.businessProfileId, profile.id),
          status ? eq(parcels.status, status as keyof typeof PARCEL_STATUS_FLOW) : undefined,
          serviceFilter ? eq(parcels.serviceId, serviceFilter) : undefined,
        ),
      )
      .orderBy(desc(parcels.createdAt));

    return NextResponse.json({
      parcels: rows.map((row) =>
        toParcelView(row.parcel, {
          serviceName: row.serviceName ?? null,
          courierName: row.courierName ?? null,
        }),
      ),
      count: rows.length,
    });
  } catch (err) {
    console.error("List parcels error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    await ensureOperationalSchema();
    const user = await getCurrentUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const profile = await getProfileByUserId(user.ownerId);
    if (!profile) return NextResponse.json({ error: "Business profile not found" }, { status: 404 });

    const body = await req.json().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return NextResponse.json({ error: "Send the parcel details as JSON." }, { status: 400 });
    }
    const input = body as Record<string, unknown>;
    const serviceId = Number(input.serviceId);

    /* ── Service-based shipment: validated and priced by the server ── */
    if (Number.isInteger(serviceId) && serviceId > 0) {
      const [service] = await db
        .select()
        .from(parcelServices)
        .where(and(eq(parcelServices.id, serviceId), eq(parcelServices.businessProfileId, profile.id)))
        .limit(1);
      if (!service) return NextResponse.json({ error: "Parcel service not found for this business" }, { status: 404 });
      if (service.status !== "published") {
        return NextResponse.json({ error: "Publish this parcel service before registering shipments on it." }, { status: 409 });
      }
      if (!(await parcelServiceHasCapacity(service))) {
        return NextResponse.json({ error: "This service has reached its capacity for today." }, { status: 409 });
      }

      let prepared;
      try {
        prepared = prepareParcelShipment(service, input);
      } catch (err) {
        if (err instanceof ParcelError) return NextResponse.json({ error: err.message }, { status: err.status });
        throw err;
      }
      const { shipment: s, quote } = prepared;

      const courierId = Number(input.courierId) || null;
      if (courierId) {
        const [courier] = await db
          .select({ id: couriers.id })
          .from(couriers)
          .where(and(eq(couriers.id, courierId), eq(couriers.businessProfileId, profile.id)))
          .limit(1);
        if (!courier) return NextResponse.json({ error: "Rider not found for this business" }, { status: 404 });
      }

      const reference = parcelReference();
      const paymentStatus = input.paymentStatus === "paid" ? "paid" : "unpaid";
      const created = await db.transaction(async (tx) => {
        const [parcel] = await tx
          .insert(parcels)
          .values({
            businessProfileId: profile.id,
            serviceId: service.id,
            reference,
            senderName: s.senderName,
            senderPhone: s.senderPhone,
            senderEmail: s.senderEmail,
            recipientName: s.recipientName,
            recipientPhone: s.recipientPhone,
            recipientEmail: s.recipientEmail,
            origin: s.origin,
            destination: s.destination,
            pickupAddress: s.pickupAddress,
            deliveryAddress: s.deliveryAddress,
            category: s.category,
            itemDescription: s.itemDescription,
            declaredValue: s.declaredValue,
            pricingBreakdown: quote,
            pickupType: s.pickupType,
            pickupDate: s.pickupDate ? new Date(s.pickupDate) : null,
            pickupWindow: s.pickupWindow,
            deliveryInstructions: s.deliveryInstructions,
            weightKg: s.weightKg.toFixed(2),
            courierId,
            status: "registered",
            amount: quote.total,
            currency: service.currency,
            paymentStatus,
            createdByUserId: user.id,
          })
          .returning();

        await tx.insert(parcelEvents).values({
          parcelId: parcel.id,
          location: parcel.origin,
          status: "registered",
          note:
            paymentStatus === "paid"
              ? "Shipment registered at the counter. Delivery fee collected."
              : "Shipment registered at the counter. Delivery fee is due.",
          scannedBy: user.email,
          createdByUserId: user.id,
        });
        return parcel;
      });

      await createAuditLog({
        actorUserId: user.id,
        businessProfileId: profile.id,
        action: "parcel.registered",
        resourceType: "parcel",
        resourceId: created.id,
        details: { reference: created.reference, serviceId: service.id, amount: quote.total, paymentStatus },
      });

      return NextResponse.json(
        toParcelView(created, { serviceName: service.name, courierName: null }),
        { status: 201 },
      );
    }

    /* ── Legacy walk-in registration (no service selected) ── */
    const senderName = typeof input.senderName === "string" ? input.senderName.trim() : "";
    const recipientName = typeof input.recipientName === "string" ? input.recipientName.trim() : "";
    const origin = typeof input.origin === "string" ? input.origin.trim() : "";
    const destination = typeof input.destination === "string" ? input.destination.trim() : "";
    if (!senderName || !recipientName || !origin || !destination) {
      return NextResponse.json(
        { error: "senderName, recipientName, origin, and destination are required" },
        { status: 400 },
      );
    }

    const weightKg = input.weightKg !== undefined && input.weightKg !== null && input.weightKg !== ""
      ? Number(input.weightKg)
      : null;
    if (weightKg !== null && (!Number.isFinite(weightKg) || weightKg < 0 || weightKg > 100_000)) {
      return NextResponse.json({ error: "weightKg must be a non-negative number" }, { status: 400 });
    }

    const suppliedAmount = Number(input.amount);
    const amount =
      input.amount !== undefined && Number.isInteger(suppliedAmount) && suppliedAmount >= 0
        ? suppliedAmount
        : Math.round(LEGACY_BASE_FEE + (weightKg ?? 0) * LEGACY_PER_KG);

    let courierId = Number(input.courierId) || null;
    if (courierId) {
      const [courier] = await db
        .select({ id: couriers.id })
        .from(couriers)
        .where(and(eq(couriers.id, courierId), eq(couriers.businessProfileId, profile.id)))
        .limit(1);
      if (!courier) courierId = null;
    }

    const reference = parcelReference();
    const created = await db.transaction(async (tx) => {
      const [parcel] = await tx
        .insert(parcels)
        .values({
          businessProfileId: profile.id,
          reference,
          senderName: senderName.slice(0, 255),
          senderPhone: typeof input.senderPhone === "string" ? input.senderPhone.trim().slice(0, 50) || null : null,
          senderEmail: typeof input.senderEmail === "string" ? input.senderEmail.trim().slice(0, 255) || null : null,
          recipientName: recipientName.slice(0, 255),
          recipientPhone: typeof input.recipientPhone === "string" ? input.recipientPhone.trim().slice(0, 50) || null : null,
          recipientEmail: typeof input.recipientEmail === "string" ? input.recipientEmail.trim().slice(0, 255) || null : null,
          origin: origin.slice(0, 255),
          destination: destination.slice(0, 255),
          pickupAddress: typeof input.pickupAddress === "string" ? input.pickupAddress.trim().slice(0, 500) || null : null,
          deliveryAddress: typeof input.deliveryAddress === "string" ? input.deliveryAddress.trim().slice(0, 500) || null : null,
          category: typeof input.category === "string" ? input.category.trim().slice(0, 50) || null : null,
          itemDescription: typeof input.itemDescription === "string" ? input.itemDescription.trim().slice(0, 1000) || null : null,
          weightKg: weightKg !== null ? weightKg.toFixed(2) : null,
          courierId,
          status: "registered",
          amount,
          currency: typeof input.currency === "string" ? input.currency.toUpperCase().slice(0, 3) || "MWK" : "MWK",
          paymentStatus: input.paymentStatus === "paid" ? "paid" : "unpaid",
          createdByUserId: user.id,
        })
        .returning();

      await tx.insert(parcelEvents).values({
        parcelId: parcel.id,
        location: parcel.origin,
        status: "registered",
        note: "Shipment registered.",
        scannedBy: user.email,
        createdByUserId: user.id,
      });
      return parcel;
    });

    await createAuditLog({
      actorUserId: user.id,
      businessProfileId: profile.id,
      action: "parcel.registered",
      resourceType: "parcel",
      resourceId: created.id,
      details: { reference: created.reference, amount, channel: "walk-in" },
    }).catch(() => undefined);

    return NextResponse.json(toParcelView(created), { status: 201 });
  } catch (err) {
    console.error("Create parcel error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
