import { NextRequest, NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { flightInstances } from "@/drizzle/schema";
import { getCurrentUser } from "@/lib/auth-kyb";
import { getProfileByUserId } from "@/lib/ownership";
import { ensureOperationalSchema } from "@/lib/ensure-schema";
import { storedImageResponse } from "@/lib/poster";

/**
 * GET /api/flights/:id/image — serves a flight image without exposing the stored data URL.
 * Published and paused listings are public; drafts and all other states need the owning business.
 */
export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    await ensureOperationalSchema();
    const id = Number((await params).id);
    if (!Number.isInteger(id) || id <= 0) return NextResponse.json({ error: "Not found" }, { status: 404 });

    const [flight] = await db
      .select({
        id: flightInstances.id,
        businessProfileId: flightInstances.businessProfileId,
        image: flightInstances.image,
        status: flightInstances.status,
      })
      .from(flightInstances)
      .where(eq(flightInstances.id, id))
      .limit(1);
    if (!flight || !flight.image) return NextResponse.json({ error: "Not found" }, { status: 404 });

    if (!["published", "paused"].includes(flight.status)) {
      const user = await getCurrentUser(req);
      const profile = user ? await getProfileByUserId(user.ownerId) : null;
      if (!profile || profile.id !== flight.businessProfileId) {
        return NextResponse.json({ error: "Not found" }, { status: 404 });
      }
    }

    const response = storedImageResponse(flight.image);
    return response ?? NextResponse.json({ error: "Not found" }, { status: 404 });
  } catch (err) {
    console.error("Flight image error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
