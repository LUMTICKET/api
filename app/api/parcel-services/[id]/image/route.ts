import { NextRequest, NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { parcelServices } from "@/drizzle/schema";
import { getCurrentUser } from "@/lib/auth-kyb";
import { getProfileByUserId } from "@/lib/ownership";
import { ensureOperationalSchema } from "@/lib/ensure-schema";
import { storedImageResponse } from "@/lib/poster";

/**
 * GET /api/parcel-services/:id/image — serves a service image without exposing the stored data URL.
 * Published and paused listings are public; drafts and all other states need the owning business.
 */
export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    await ensureOperationalSchema();
    const id = Number((await params).id);
    if (!Number.isInteger(id) || id <= 0) return NextResponse.json({ error: "Not found" }, { status: 404 });

    const [service] = await db
      .select({
        id: parcelServices.id,
        businessProfileId: parcelServices.businessProfileId,
        image: parcelServices.image,
        status: parcelServices.status,
      })
      .from(parcelServices)
      .where(eq(parcelServices.id, id))
      .limit(1);
    if (!service || !service.image) return NextResponse.json({ error: "Not found" }, { status: 404 });

    if (!["published", "paused"].includes(service.status)) {
      const user = await getCurrentUser(req);
      const profile = user ? await getProfileByUserId(user.ownerId) : null;
      if (!profile || profile.id !== service.businessProfileId) {
        return NextResponse.json({ error: "Not found" }, { status: 404 });
      }
    }

    const response = storedImageResponse(service.image);
    return response ?? NextResponse.json({ error: "Not found" }, { status: 404 });
  } catch (err) {
    console.error("Parcel service image error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
