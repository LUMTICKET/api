import { NextRequest, NextResponse } from "next/server";
import { and, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { tripOperations } from "@/drizzle/schema";
import type { TripIncidentJson } from "@/drizzle/schema";
import { patchOperation } from "@/lib/departure-actions";
import { requireProfile, toOperation } from "@/lib/transport-api";

const KINDS = ["delay", "breakdown", "accident", "weather", "other"] as const;

/** POST /api/departures/:scheduleId/incident — record a delay or an incident. */
export async function POST(req: NextRequest, { params }: { params: Promise<{ scheduleId: string }> }) {
  try {
    const { profile, error } = await requireProfile(req);
    if (error) return error;

    const scheduleId = Number((await params).scheduleId);
    if (!Number.isInteger(scheduleId) || scheduleId <= 0) {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }

    const body = await req.json().catch(() => ({}));
    const kind = KINDS.includes(body.kind) ? body.kind : "delay";
    const minutes = Math.max(0, Number(body.minutes) || 0);
    const incident: TripIncidentJson = {
      kind,
      minutes: minutes || undefined,
      note: String(body.note ?? "Incident recorded"),
      reportedAt: new Date().toISOString(),
    };

    const [existing] = await db
      .select({ incidents: tripOperations.incidents })
      .from(tripOperations)
      .where(and(eq(tripOperations.scheduleId, scheduleId), eq(tripOperations.businessProfileId, profile.id)))
      .limit(1);

    const operation = await patchOperation(profile.id, scheduleId, {
      incidents: [...(existing?.incidents ?? []), incident],
      delayMinutes: minutes || undefined,
    });
    if (!operation) return NextResponse.json({ error: "Schedule not found" }, { status: 404 });

    return NextResponse.json(toOperation(operation));
  } catch (err) {
    console.error("Incident action error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
