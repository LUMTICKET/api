import { NextRequest, NextResponse } from "next/server";
import { and, eq, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { busRoutes, payments, schedules, tripOperations } from "@/drizzle/schema";
import { publishingFeeMwk } from "@/lib/fees";
import { publishBlockers } from "@/lib/publish-readiness";
import { requireProfile, toSchedule } from "@/lib/transport-api";

/**
 * POST /api/schedules/:id/publish — make one schedule bookable.
 * The business pays the publishing fee to the PLATFORM PayChangu account first (key in .env);
 * the trip goes live only after that payment is confirmed.
 */
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { profile, error } = await requireProfile(req);
    if (error) return error;

    const id = Number((await params).id);
    if (!Number.isInteger(id) || id <= 0) return NextResponse.json({ error: "Not found" }, { status: 404 });

    const [row] = await db
      .select({ schedule: schedules, currency: busRoutes.currency })
      .from(schedules)
      .innerJoin(busRoutes, eq(schedules.routeId, busRoutes.id))
      .where(and(eq(schedules.id, id), eq(schedules.businessProfileId, profile.id)))
      .limit(1);
    if (!row) return NextResponse.json({ error: "Not found" }, { status: 404 });

    const blockers = await publishBlockers(profile);
    if (blockers.length) return NextResponse.json({ error: blockers.join(" "), issues: blockers }, { status: 403 });
    if (row.schedule.status === "published" || row.schedule.status === "cancelled") {
      return NextResponse.json({ error: `This trip is ${row.schedule.status}, so there is no fee to pay.` }, { status: 409 });
    }
    if (row.schedule.departureAt <= new Date()) {
      return NextResponse.json({ error: "Change the departure to a future time before you publish." }, { status: 409 });
    }
    if (!row.schedule.vehicleId) {
      return NextResponse.json({ error: "Assign a bus before you publish this trip" }, { status: 409 });
    }
    if (row.schedule.seatsTotal <= 0) {
      return NextResponse.json({ error: "Set the seat count before you publish this trip" }, { status: 409 });
    }

    const body = await req.json().catch(() => ({}));
    const paymentId = Number((body as { paymentId?: unknown }).paymentId);
    if (!paymentId) {
      return NextResponse.json(
        {
          error: `Pay the publishing fee of MWK ${publishingFeeMwk()} to Lumticket before publishing this trip.`,
          publishingFee: publishingFeeMwk(),
        },
        { status: 402 },
      );
    }

    const [payment] = await db
      .select()
      .from(payments)
      .where(
        and(
          eq(payments.id, paymentId),
          eq(payments.businessProfileId, profile.id),
        ),
      )
      .limit(1);
    if (!payment) return NextResponse.json({ error: "Publishing-fee payment not found for this business" }, { status: 404 });
    if (payment.status !== "succeeded") {
      return NextResponse.json({ error: "The publishing fee has not been paid yet" }, { status: 402 });
    }
    const meta = (payment.metadata ?? {}) as Record<string, unknown>;
    if (meta.reversed || meta.paymentType === "ticket-purchase" || meta.intent) {
      return NextResponse.json({ error: "This payment cannot be used to publish a trip" }, { status: 400 });
    }
    if (meta.paymentType !== "publishing-fee" || meta.service) {
      return NextResponse.json({ error: "A publishing-fee payment is required" }, { status: 400 });
    }
    if (payment.currency !== "MWK" || payment.amount < publishingFeeMwk()) {
      return NextResponse.json({ error: `The publishing fee is MWK ${publishingFeeMwk()}` }, { status: 402 });
    }
    if (meta.usedFor || meta.usedForScheduleId || meta.usedForEventId) {
      return NextResponse.json({ error: "This payment has already been used to publish" }, { status: 409 });
    }

    const [updated] = await db.transaction(async (transaction) => {
      const claimed = await transaction.execute(sql`
        UPDATE payments
           SET metadata = COALESCE(metadata, '{}'::jsonb) || ${JSON.stringify({ usedAt: new Date().toISOString(), usedFor: "schedule-publish" })}::jsonb,
               updated_at = now()
         WHERE id = ${paymentId} AND NOT (COALESCE(metadata, '{}'::jsonb) ? 'usedFor') AND NOT (COALESCE(metadata, '{}'::jsonb) ? 'usedForEventId')
        RETURNING id`);
      if (!claimed.length) throw new Error("Payment already used");

      const [saved] = await transaction
        .update(schedules)
        .set({ status: "published", updatedAt: new Date() })
        .where(eq(schedules.id, id))
        .returning();

      await transaction
        .update(busRoutes)
        .set({ isPublished: true, updatedAt: new Date() })
        .where(eq(busRoutes.id, row.schedule.routeId));

      await transaction.execute(sql`
        UPDATE payments SET metadata = COALESCE(metadata, '{}'::jsonb) || ${JSON.stringify({ usedForScheduleId: id })}::jsonb WHERE id = ${paymentId}`);

      const [operation] = await transaction
        .insert(tripOperations)
        .values({ businessProfileId: profile.id, scheduleId: id, status: "scheduled" })
        .onConflictDoUpdate({
          target: tripOperations.scheduleId,
          set: { status: "scheduled", updatedAt: new Date() },
        })
        .returning();

      return [{ schedule: saved, operation }];
    });

    return NextResponse.json({
      schedule: toSchedule(updated.schedule, row.currency),
      trip: { id: updated.operation.scheduleId },
    });
  } catch (err) {
    if (err instanceof Error && err.message === "Payment already used") {
      return NextResponse.json({ error: "This payment has already been used to publish" }, { status: 409 });
    }
    console.error("Publish schedule error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
