import { NextRequest, NextResponse } from "next/server";
import { and, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { flightFares, flightInstances } from "@/drizzle/schema";
import { getCurrentUser } from "@/lib/auth-kyb";
import { getProfileByUserId } from "@/lib/ownership";
import { ensureOperationalSchema } from "@/lib/ensure-schema";
import { createAuditLog } from "@/lib/audit";
import { toFlightView } from "@/lib/flights";

/** POST /api/flights/:id/pause — stop new bookings while keeping the paid listing. */
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    await ensureOperationalSchema();
    const user = await getCurrentUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    const profile = await getProfileByUserId(user.ownerId);
    if (!profile) return NextResponse.json({ error: "Business profile not found" }, { status: 404 });

    const id = Number((await params).id);
    if (!Number.isInteger(id) || id <= 0) return NextResponse.json({ error: "Not found" }, { status: 404 });

    const [flight] = await db
      .select()
      .from(flightInstances)
      .where(and(eq(flightInstances.id, id), eq(flightInstances.businessProfileId, profile.id)))
      .limit(1);
    if (!flight) return NextResponse.json({ error: "Not found" }, { status: 404 });
    if (flight.status === "paused") {
      const fares = await db.select().from(flightFares).where(eq(flightFares.flightId, id));
      return NextResponse.json({ flight: toFlightView(flight, fares) });
    }
    if (flight.status !== "published") {
      return NextResponse.json({ error: "Only a published flight can be paused." }, { status: 409 });
    }

    const now = new Date();
    const [updated] = await db
      .update(flightInstances)
      .set({ status: "paused", pausedAt: now, updatedAt: now })
      .where(and(eq(flightInstances.id, id), eq(flightInstances.businessProfileId, profile.id), eq(flightInstances.status, "published")))
      .returning();
    if (!updated) return NextResponse.json({ error: "The flight changed. Refresh and try again." }, { status: 409 });

    await createAuditLog({
      actorUserId: user.id,
      businessProfileId: profile.id,
      action: "flight.paused",
      resourceType: "flight",
      resourceId: id,
      details: { previousStatus: "published", publishingPaymentId: flight.publishingPaymentId },
    });

    const fares = await db.select().from(flightFares).where(eq(flightFares.flightId, id));
    return NextResponse.json({ flight: toFlightView(updated, fares) });
  } catch (err) {
    console.error("Pause flight error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
