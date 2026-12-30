import { NextRequest, NextResponse } from "next/server";
import { and, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { businessProfiles, parcelServices } from "@/drizzle/schema";
import { ensureOperationalSchema } from "@/lib/ensure-schema";
import { toPublicParcelServiceView } from "@/lib/parcels";

/** GET /api/catalog/parcel-services/:id — one published courier service. */
export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    await ensureOperationalSchema();
    const id = Number((await params).id);
    if (!Number.isInteger(id) || id <= 0) return NextResponse.json({ error: "Not found" }, { status: 404 });

    const [row] = await db
      .select({ service: parcelServices, operator: businessProfiles })
      .from(parcelServices)
      .innerJoin(businessProfiles, eq(parcelServices.businessProfileId, businessProfiles.id))
      .where(
        and(
          eq(parcelServices.id, id),
          eq(parcelServices.status, "published"),
          eq(businessProfiles.accountStatus, "active"),
        ),
      )
      .limit(1);
    if (!row) return NextResponse.json({ error: "Not found" }, { status: 404 });

    return NextResponse.json({
      parcelService: {
        ...toPublicParcelServiceView(row.service),
        operator: {
          id: row.operator.id,
          businessName: row.operator.businessName,
          isVerified: row.operator.isVerified,
          city: row.operator.city ?? null,
          country: row.operator.country ?? null,
        },
      },
    });
  } catch (err) {
    console.error("Read public parcel service error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
