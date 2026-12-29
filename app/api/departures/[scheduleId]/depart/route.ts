import { NextRequest, NextResponse } from "next/server";
import { patchOperation } from "@/lib/departure-actions";
import { requireProfile, toOperation } from "@/lib/transport-api";

/** POST /api/departures/:scheduleId/depart — record the real departure time. */
export async function POST(req: NextRequest, { params }: { params: Promise<{ scheduleId: string }> }) {
  try {
    const { profile, error } = await requireProfile(req);
    if (error) return error;

    const scheduleId = Number((await params).scheduleId);
    if (!Number.isInteger(scheduleId) || scheduleId <= 0) {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }

    const body = await req.json().catch(() => ({}));
    const at = body.at && !Number.isNaN(new Date(body.at).getTime()) ? new Date(body.at) : new Date();

    const operation = await patchOperation(
      profile.id,
      scheduleId,
      { status: "departed", actualDepartureAt: at, boardingClosedAt: new Date() },
      "departed",
    );
    if (!operation) return NextResponse.json({ error: "Schedule not found" }, { status: 404 });

    return NextResponse.json(toOperation(operation));
  } catch (err) {
    console.error("Departure action error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
