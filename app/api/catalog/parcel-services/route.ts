import { NextRequest, NextResponse } from "next/server";
import { and, desc, eq, ilike, or } from "drizzle-orm";
import { db } from "@/lib/db";
import { businessProfiles, parcelServices } from "@/drizzle/schema";
import { ensureOperationalSchema } from "@/lib/ensure-schema";
import {
  PARCEL_CATEGORIES,
  parcelCoverageMatches,
  toPublicParcelServiceView,
} from "@/lib/parcels";

/**
 * GET /api/catalog/parcel-services — public discovery of published courier services.
 * Filters: ?origin= &destination= &category= &q= . Drafts, pending, paused, rejected and archived
 * services are never returned here.
 */
export async function GET(req: NextRequest) {
  try {
    await ensureOperationalSchema();
    const params = req.nextUrl.searchParams;
    const origin = params.get("origin")?.trim() ?? "";
    const destination = params.get("destination")?.trim() ?? "";
    const category = params.get("category")?.trim() ?? "";
    const q = params.get("q")?.trim() ?? "";

    if (category && !PARCEL_CATEGORIES.includes(category as (typeof PARCEL_CATEGORIES)[number])) {
      return NextResponse.json({ error: "Unsupported parcel category" }, { status: 400 });
    }

    const rows = await db
      .select({ service: parcelServices, operator: businessProfiles })
      .from(parcelServices)
      .innerJoin(businessProfiles, eq(parcelServices.businessProfileId, businessProfiles.id))
      .where(
        and(
          eq(parcelServices.status, "published"),
          eq(businessProfiles.accountStatus, "active"),
          q ? or(ilike(parcelServices.name, `%${q}%`), ilike(parcelServices.description, `%${q}%`)) : undefined,
        ),
      )
      .orderBy(desc(parcelServices.publishedAt))
      .limit(200);

    const services = rows
      .filter(({ service }) => !origin || parcelCoverageMatches(service.originCoverage ?? [], origin))
      .filter(({ service }) => !destination || parcelCoverageMatches(service.destinationCoverage ?? [], destination))
      .filter(({ service }) => !category || (service.acceptedParcelCategories ?? []).includes(category))
      .map(({ service, operator }) => ({
        ...toPublicParcelServiceView(service),
        operator: {
          id: operator.id,
          businessName: operator.businessName,
          isVerified: operator.isVerified,
          city: operator.city ?? null,
          country: operator.country ?? null,
        },
      }));

    return NextResponse.json({ parcelServices: services, count: services.length });
  } catch (err) {
    console.error("List public parcel services error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
