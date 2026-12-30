import { NextRequest, NextResponse } from "next/server";
import { desc, eq, inArray } from "drizzle-orm";
import { db } from "@/lib/db";
import { airports, flightRoutes } from "@/drizzle/schema";
import { getCurrentUser } from "@/lib/auth-kyb";
import { getProfileByUserId } from "@/lib/ownership";
import { ensureOperationalSchema } from "@/lib/ensure-schema";
import { createAuditLog } from "@/lib/audit";
import {
  airportsByCodeMap,
  FlightError,
  toFlightRouteView,
  validateFlightRouteInput,
} from "@/lib/flights";

/** GET /api/flights/routes — the operator's reusable airport routes. */
export async function GET(req: NextRequest) {
  try {
    await ensureOperationalSchema();
    const user = await getCurrentUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    const profile = await getProfileByUserId(user.ownerId);
    if (!profile) return NextResponse.json({ error: "Business profile not found" }, { status: 404 });

    const rows = await db
      .select()
      .from(flightRoutes)
      .where(eq(flightRoutes.businessProfileId, profile.id))
      .orderBy(desc(flightRoutes.updatedAt));
    const codes = [...new Set(rows.flatMap((row) => [row.originCode, row.destinationCode]))];
    const airportRows = codes.length ? await db.select().from(airports).where(inArray(airports.code, codes)) : [];
    const map = airportsByCodeMap(airportRows);
    return NextResponse.json({ routes: rows.map((row) => toFlightRouteView(row, map)) });
  } catch (err) {
    console.error("List flight routes error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}

/** POST /api/flights/routes — create a direct route between two airports in the directory. */
export async function POST(req: NextRequest) {
  try {
    await ensureOperationalSchema();
    const user = await getCurrentUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    const profile = await getProfileByUserId(user.ownerId);
    if (!profile) return NextResponse.json({ error: "Business profile not found" }, { status: 404 });

    const body = await req.json().catch(() => null);
    const input = validateFlightRouteInput(body);

    const airportRows = await db
      .select()
      .from(airports)
      .where(inArray(airports.code, [input.originCode, input.destinationCode]));
    const map = airportsByCodeMap(airportRows);
    const origin = map.get(input.originCode);
    const destination = map.get(input.destinationCode);
    if (!origin || !destination || !origin.isActive || !destination.isActive) {
      return NextResponse.json({ error: "Choose origin and destination airports from the active airport directory." }, { status: 400 });
    }

    const [created] = await db
      .insert(flightRoutes)
      .values({
        businessProfileId: profile.id,
        routeCode: input.routeCode,
        originCode: input.originCode,
        destinationCode: input.destinationCode,
        durationMinutes: input.durationMinutes,
        description: input.description,
        isActive: input.isActive,
      })
      .returning();

    await createAuditLog({
      actorUserId: user.id,
      businessProfileId: profile.id,
      action: "flight-route.created",
      resourceType: "flight-route",
      resourceId: created.id,
      details: { originCode: created.originCode, destinationCode: created.destinationCode, durationMinutes: created.durationMinutes },
    });

    return NextResponse.json({ route: toFlightRouteView(created, map) }, { status: 201 });
  } catch (err) {
    if (err instanceof FlightError) {
      return NextResponse.json({ error: err.message, ...(err.code ? { code: err.code } : {}) }, { status: err.status });
    }
    console.error("Create flight route error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
