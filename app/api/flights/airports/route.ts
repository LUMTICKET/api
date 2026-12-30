import { NextRequest, NextResponse } from "next/server";
import { and, asc, eq, isNull, or } from "drizzle-orm";
import { db } from "@/lib/db";
import { airports } from "@/drizzle/schema";
import { ensureOperationalSchema } from "@/lib/ensure-schema";
import { getPlatformUser } from "@/lib/admin";
import { getCurrentUser } from "@/lib/auth-kyb";
import { getProfileByUserId } from "@/lib/ownership";
import { createAuditLog } from "@/lib/audit";
import { FlightError, toAirportView, validateAirportInput } from "@/lib/flights";

/**
 * GET /api/flights/airports — active airports for routes and booking.
 * With includeInactive=1, a signed-in business sees shared airports plus the ones it owns.
 */
export async function GET(req: NextRequest) {
  try {
    await ensureOperationalSchema();
    const includeInactive = req.nextUrl.searchParams.get("includeInactive") === "1";

    if (includeInactive) {
      const admin = await getPlatformUser(req);
      if (admin) {
        const rows = await db.select().from(airports).orderBy(asc(airports.city));
        return NextResponse.json({ airports: rows.map(toAirportView) });
      }
      const user = await getCurrentUser(req);
      if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
      const profile = await getProfileByUserId(user.ownerId);
      if (!profile) return NextResponse.json({ error: "Business profile not found" }, { status: 404 });
      const rows = await db
        .select()
        .from(airports)
        .where(or(isNull(airports.businessProfileId), eq(airports.businessProfileId, profile.id)))
        .orderBy(asc(airports.city));
      return NextResponse.json({ airports: rows.map(toAirportView) });
    }

    const rows = await db
      .select()
      .from(airports)
      .where(eq(airports.isActive, true))
      .orderBy(asc(airports.city));
    return NextResponse.json({ airports: rows.map(toAirportView) });
  } catch (err) {
    console.error("List airports error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}

/** POST /api/flights/airports — platform staff add shared airports; owners add their own airports. */
export async function POST(req: NextRequest) {
  try {
    await ensureOperationalSchema();
    const admin = await getPlatformUser(req);
    let businessProfileId: number | null = null;
    let actorUserId: number | null = null;

    if (!admin) {
      const user = await getCurrentUser(req);
      if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
      const profile = await getProfileByUserId(user.ownerId);
      if (!profile) return NextResponse.json({ error: "Business profile not found" }, { status: 404 });
      businessProfileId = profile.id;
      actorUserId = user.id;
    }

    const body = await req.json().catch(() => null);
    const input = validateAirportInput(body);

    const [existing] = await db.select({ code: airports.code }).from(airports).where(eq(airports.code, input.code)).limit(1);
    if (existing) {
      return NextResponse.json(
        { error: "An airport with this IATA code already exists. Choose a different 3-letter code." },
        { status: 409 },
      );
    }

    const [created] = await db
      .insert(airports)
      .values({
        code: input.code,
        businessProfileId,
        icao: input.icao,
        name: input.name,
        city: input.city,
        country: input.country,
        timezone: input.timezone,
        terminals: input.terminals,
        isActive: input.isActive,
      })
      .returning();

    if (actorUserId && businessProfileId) {
      await createAuditLog({
        actorUserId,
        businessProfileId,
        action: "flight-airport.created",
        resourceType: "flight-airport",
        resourceId: null,
        details: { code: created.code, city: created.city, terminals: created.terminals },
      });
    }

    return NextResponse.json({ airport: toAirportView(created) }, { status: 201 });
  } catch (err) {
    if (err instanceof FlightError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    console.error("Create airport error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
