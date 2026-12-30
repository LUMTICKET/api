import { NextRequest, NextResponse } from "next/server";
import { and, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { parcelServices, payments } from "@/drizzle/schema";
import { getCurrentUser } from "@/lib/auth-kyb";
import { getProfileByUserId } from "@/lib/ownership";
import { ensureOperationalSchema } from "@/lib/ensure-schema";
import { createAuditLog } from "@/lib/audit";
import { PAYMENT_PROVIDER } from "@/lib/paychangu";
import { parcelServiceReadiness, toParcelServiceView } from "@/lib/parcels";

/**
 * POST /api/parcel-services/:id/resume — make a paused service bookable again after re-checking
 * KYB, merchant readiness, and that the original publishing payment is still valid and unused.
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
    if (service.status === "published") {
      return NextResponse.json({ parcelService: toParcelServiceView(service) });
    }
    if (service.status !== "paused") {
      return NextResponse.json({ error: "Only a paused service can be resumed." }, { status: 409 });
    }

    const readiness = await parcelServiceReadiness(profile);
    if (!readiness.canPublish) {
      return NextResponse.json({ error: readiness.issues.join(" "), issues: readiness.issues, readiness }, { status: 409 });
    }

    if (!service.publishingPaymentId) {
      return NextResponse.json({ error: "This service has no publishing payment on record. Republish it with a new payment." }, { status: 409 });
    }
    const [payment] = await db.select().from(payments).where(eq(payments.id, service.publishingPaymentId)).limit(1);
    if (!payment || payment.status !== "succeeded") {
      return NextResponse.json({ error: "The publishing payment for this service is no longer valid. Republish it with a new payment." }, { status: 409 });
    }
    const meta = (payment.metadata ?? {}) as Record<string, unknown>;
    if (
      payment.provider !== PAYMENT_PROVIDER ||
      payment.businessProfileId !== profile.id ||
      meta.paymentType !== "publishing-fee" ||
      meta.collection !== "platform" ||
      meta.service !== "parcel" ||
      Number(meta.listingId) !== service.id ||
      meta.reversed
    ) {
      return NextResponse.json({ error: "The publishing payment for this service is no longer valid. Republish it with a new payment." }, { status: 409 });
    }

    const now = new Date();
    const [updated] = await db
      .update(parcelServices)
      .set({ status: "published", pausedAt: null, updatedAt: now })
      .where(and(eq(parcelServices.id, id), eq(parcelServices.businessProfileId, profile.id), eq(parcelServices.status, "paused")))
      .returning();
    if (!updated) return NextResponse.json({ error: "The service changed. Refresh and try again." }, { status: 409 });

    await createAuditLog({
      actorUserId: user.id,
      businessProfileId: profile.id,
      action: "parcel-service.resumed",
      resourceType: "parcel-service",
      resourceId: id,
      details: { publishingPaymentId: service.publishingPaymentId },
    });

    return NextResponse.json({ parcelService: toParcelServiceView(updated), readiness });
  } catch (err) {
    console.error("Resume parcel service error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
