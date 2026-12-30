import { NextRequest, NextResponse } from "next/server";
import { and, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { parcelServices } from "@/drizzle/schema";
import { getCurrentUser } from "@/lib/auth-kyb";
import { getProfileByUserId } from "@/lib/ownership";
import { ensureOperationalSchema } from "@/lib/ensure-schema";
import { createAuditLog } from "@/lib/audit";
import { toParcelServiceView } from "@/lib/parcels";

/** POST /api/parcel-services/:id/pause — stop new bookings while keeping the paid listing. */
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
    if (service.status === "paused") {
      return NextResponse.json({ parcelService: toParcelServiceView(service) });
    }
    if (service.status !== "published") {
      return NextResponse.json({ error: "Only a published service can be paused." }, { status: 409 });
    }

    const now = new Date();
    const [updated] = await db
      .update(parcelServices)
      .set({ status: "paused", pausedAt: now, updatedAt: now })
      .where(and(eq(parcelServices.id, id), eq(parcelServices.businessProfileId, profile.id), eq(parcelServices.status, "published")))
      .returning();
    if (!updated) return NextResponse.json({ error: "The service changed. Refresh and try again." }, { status: 409 });

    await createAuditLog({
      actorUserId: user.id,
      businessProfileId: profile.id,
      action: "parcel-service.paused",
      resourceType: "parcel-service",
      resourceId: id,
      details: { previousStatus: "published", publishingPaymentId: service.publishingPaymentId },
    });

    return NextResponse.json({ parcelService: toParcelServiceView(updated) });
  } catch (err) {
    console.error("Pause parcel service error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
