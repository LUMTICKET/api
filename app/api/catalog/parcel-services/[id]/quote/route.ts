import { NextRequest, NextResponse } from "next/server";
import { and, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { parcelServices } from "@/drizzle/schema";
import { ensureOperationalSchema } from "@/lib/ensure-schema";
import { ParcelError, quoteParcelService, toPublicParcelServiceView } from "@/lib/parcels";

/**
 * POST /api/catalog/parcel-services/:id/quote — public, server-side price for one shipment.
 * Body: { weightKg, distanceKm?, pickupType?, addHandling?, insured?, declaredValue? }
 * The client never sends a price; it gets itemised base, weight/distance, pickup, handling,
 * insurance, total and estimated delivery days.
 */
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    await ensureOperationalSchema();
    const id = Number((await params).id);
    if (!Number.isInteger(id) || id <= 0) return NextResponse.json({ error: "Not found" }, { status: 404 });

    const [service] = await db
      .select()
      .from(parcelServices)
      .where(and(eq(parcelServices.id, id), eq(parcelServices.status, "published")))
      .limit(1);
    if (!service) return NextResponse.json({ error: "Not found" }, { status: 404 });

    const body = await req.json().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return NextResponse.json({ error: "Send the shipment details as JSON." }, { status: 400 });
    }
    const input = body as Record<string, unknown>;

    const quote = quoteParcelService(service, {
      weightKg: Number(input.weightKg),
      distanceKm: input.distanceKm === undefined || input.distanceKm === null || input.distanceKm === "" ? null : Number(input.distanceKm),
      pickupType: input.pickupType === "pickup" || input.pickup === true ? "pickup" : "drop_off",
      addHandling: input.addHandling === true || input.handling === true,
      insured: input.insured === true,
      declaredValue: input.declaredValue === undefined ? 0 : Number(input.declaredValue),
    });

    const serviceView = toPublicParcelServiceView(service);
    return NextResponse.json({
      quote,
      service: {
        id: serviceView.id,
        name: serviceView.name,
        currency: serviceView.currency,
        pricingModel: serviceView.pricingModel,
        expectedDeliveryMinDays: serviceView.expectedDeliveryMinDays,
        expectedDeliveryMaxDays: serviceView.expectedDeliveryMaxDays,
        minimumWeightKg: serviceView.minimumWeightKg,
        maximumWeightKg: serviceView.maximumWeightKg,
        declaredValueLimit: serviceView.declaredValueLimit,
        pickupEnabled: serviceView.pickupEnabled,
        localDelivery: serviceView.localDelivery,
      },
    });
  } catch (err) {
    if (err instanceof ParcelError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    console.error("Parcel quote error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
