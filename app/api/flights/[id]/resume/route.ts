import { NextRequest, NextResponse } from "next/server";
import { and, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { flightFares, flightInstances, payments } from "@/drizzle/schema";
import { getCurrentUser } from "@/lib/auth-kyb";
import { getProfileByUserId } from "@/lib/ownership";
import { ensureOperationalSchema } from "@/lib/ensure-schema";
import { createAuditLog } from "@/lib/audit";
import { PAYMENT_PROVIDER } from "@/lib/paychangu";
import { flightOperatorReadiness, toFlightView } from "@/lib/flights";

/**
 * POST /api/flights/:id/resume — make a paused flight bookable again after re-checking KYB,
 * merchant readiness, and that the original publishing payment is still valid and unused.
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

    const [flight] = await db
      .select()
      .from(flightInstances)
      .where(and(eq(flightInstances.id, id), eq(flightInstances.businessProfileId, profile.id)))
      .limit(1);
    if (!flight) return NextResponse.json({ error: "Not found" }, { status: 404 });
    if (flight.status === "published") {
      const fares = await db.select().from(flightFares).where(eq(flightFares.flightId, id));
      return NextResponse.json({ flight: toFlightView(flight, fares) });
    }
    if (flight.status !== "paused") {
      return NextResponse.json({ error: "Only a paused flight can be resumed." }, { status: 409 });
    }
    if (["cancelled", "departed", "arrived", "completed"].includes(flight.operationStatus)) {
      return NextResponse.json({ error: `This flight is ${flight.operationStatus} and cannot be resumed.` }, { status: 409 });
    }

    const readiness = await flightOperatorReadiness(profile);
    if (!readiness.canPublish) {
      return NextResponse.json({ error: readiness.issues.join(" "), issues: readiness.issues, readiness }, { status: 409 });
    }

    if (!flight.publishingPaymentId) {
      return NextResponse.json({ error: "This flight has no publishing payment on record. Republish it with a new payment." }, { status: 409 });
    }
    const [payment] = await db.select().from(payments).where(eq(payments.id, flight.publishingPaymentId)).limit(1);
    if (!payment || payment.status !== "succeeded") {
      return NextResponse.json({ error: "The publishing payment for this flight is no longer valid. Republish it with a new payment." }, { status: 409 });
    }
    const meta = (payment.metadata ?? {}) as Record<string, unknown>;
    if (
      payment.provider !== PAYMENT_PROVIDER ||
      payment.businessProfileId !== profile.id ||
      meta.paymentType !== "publishing-fee" ||
      meta.collection !== "platform" ||
      meta.service !== "flight" ||
      Number(meta.listingId) !== flight.id ||
      meta.reversed
    ) {
      return NextResponse.json({ error: "The publishing payment for this flight is no longer valid. Republish it with a new payment." }, { status: 409 });
    }

    const now = new Date();
    const [updated] = await db
      .update(flightInstances)
      .set({ status: "published", pausedAt: null, updatedAt: now })
      .where(and(eq(flightInstances.id, id), eq(flightInstances.businessProfileId, profile.id), eq(flightInstances.status, "paused")))
      .returning();
    if (!updated) return NextResponse.json({ error: "The flight changed. Refresh and try again." }, { status: 409 });

    await createAuditLog({
      actorUserId: user.id,
      businessProfileId: profile.id,
      action: "flight.resumed",
      resourceType: "flight",
      resourceId: id,
      details: { publishingPaymentId: flight.publishingPaymentId },
    });

    const fares = await db.select().from(flightFares).where(eq(flightFares.flightId, id));
    return NextResponse.json({ flight: toFlightView(updated, fares), readiness });
  } catch (err) {
    console.error("Resume flight error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
