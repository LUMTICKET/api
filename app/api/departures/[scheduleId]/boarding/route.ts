import { NextRequest, NextResponse } from "next/server";
import { patchOperation } from "@/lib/departure-actions";
import { requireProfile, toOperation } from "@/lib/transport-api";

/** POST /api/departures/:scheduleId/boarding — {action: "open" | "close"} */
export async function POST(req: NextRequest, { params }: { params: Promise<{ scheduleId: string }> }) {
  try {
    const { profile, error } = await requireProfile(req);
    if (error) return error;

    const scheduleId = Number((await params).scheduleId);
    if (!Number.isInteger(scheduleId) || scheduleId <= 0) {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }

    const body = await req.json().catch(() => ({}));
    const now = new Date();
    const open = body.action !== "close";

    const operation = await patchOperation(
      profile.id,
      scheduleId,
      open
        ? { status: "boarding", boardingOpenedAt: now }
        : { status: "scheduled", boardingClosedAt: now },
      open ? "boarding" : undefined,
    );
    if (!operation) return NextResponse.json({ error: "Schedule not found" }, { status: 404 });

    return NextResponse.json(toOperation(operation));
  } catch (err) {
    console.error("Boarding action error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
