import { NextRequest, NextResponse } from "next/server";
import { eq, or } from "drizzle-orm";
import { db } from "@/lib/db";
import { airports, flightInstances, flightRoutes } from "@/drizzle/schema";
import { ensureOperationalSchema } from "@/lib/ensure-schema";
import { getPlatformUser } from "@/lib/admin";
import { getCurrentUser } from "@/lib/auth-kyb";
import { getProfileByUserId } from "@/lib/ownership";
import { createAuditLog } from "@/lib/audit";
import { FlightError, toAirportView, validateAirportInput } from "@/lib/flights";
import type { Airport } from "@/drizzle/schema";

async function loadAirport(code: string) {
  const [row] = await db.select().from(airports).where(eq(airports.code, code)).limit(1);
  return row ?? null;
}

type AirportAccess = { error: NextResponse } | { actorUserId: number | null; businessProfileId: number | null };

/** Platform staff manage shared airports; an owner or team member manages only airports owned by the business. */
async function authorizeAirport(req: NextRequest, existing: Airport): Promise<AirportAccess> {
  const admin = await getPlatformUser(req);
  if (admin) return { actorUserId: null, businessProfileId: existing.businessProfileId ?? null };

  const user = await getCurrentUser(req);
  if (!user) return { error: NextResponse.json({ error: "Unauthorized" }, { status: 401 }) };
  const profile = await getProfileByUserId(user.ownerId);
  if (!profile) return { error: NextResponse.json({ error: "Business profile not found" }, { status: 404 }) };
  if (existing.businessProfileId == null) {
    return {
      error: NextResponse.json(
        { error: "This shared airport can only be changed by platform staff. Add your own airport with a different IATA code." },
        { status: 403 },
      ),
    };
  }
  if (existing.businessProfileId !== profile.id) {
    return { error: NextResponse.json({ error: "Not found" }, { status: 404 }) };
  }
  return { actorUserId: user.id, businessProfileId: profile.id };
}

/** PUT /api/flights/airports/:code — edit airport details and terminal labels. */
export async function PUT(req: NextRequest, { params }: { params: Promise<{ code: string }> }) {
  try {
    await ensureOperationalSchema();
    const code = String((await params).code ?? "").trim().toUpperCase();
    if (!/^[A-Z]{3}$/.test(code)) return NextResponse.json({ error: "Not found" }, { status: 404 });
    const existing = await loadAirport(code);
    if (!existing) return NextResponse.json({ error: "Not found" }, { status: 404 });

    const access = await authorizeAirport(req, existing);
    if ("error" in access) return access.error;

    const body = await req.json().catch(() => null);
    const input = validateAirportInput(body, existing);

    const [updated] = await db
      .update(airports)
      .set({
        icao: input.icao,
        name: input.name,
        city: input.city,
        country: input.country,
        timezone: input.timezone,
        terminals: input.terminals,
        isActive: input.isActive,
        updatedAt: new Date(),
      })
      .where(eq(airports.code, code))
      .returning();

    if (access.actorUserId && access.businessProfileId) {
      await createAuditLog({
        actorUserId: access.actorUserId,
        businessProfileId: access.businessProfileId,
        action: "flight-airport.updated",
        resourceType: "flight-airport",
        resourceId: null,
        details: { code, name: updated.name, terminals: updated.terminals },
      });
    }

    return NextResponse.json({ airport: toAirportView(updated) });
  } catch (err) {
    if (err instanceof FlightError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    console.error("Update airport error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}

/** DELETE /api/flights/airports/:code — only when no route or flight uses the airport. */
export async function DELETE(req: NextRequest, { params }: { params: Promise<{ code: string }> }) {
  try {
    await ensureOperationalSchema();
    const code = String((await params).code ?? "").trim().toUpperCase();
    if (!/^[A-Z]{3}$/.test(code)) return NextResponse.json({ error: "Not found" }, { status: 404 });
    const existing = await loadAirport(code);
    if (!existing) return NextResponse.json({ error: "Not found" }, { status: 404 });

    const access = await authorizeAirport(req, existing);
    if ("error" in access) return access.error;

    const [routeInUse] = await db
      .select({ id: flightRoutes.id })
      .from(flightRoutes)
      .where(or(eq(flightRoutes.originCode, code), eq(flightRoutes.destinationCode, code)))
      .limit(1);
    if (routeInUse) {
      return NextResponse.json({ error: "This airport is used by a flight route. Delete those routes first." }, { status: 409 });
    }
    const [flightInUse] = await db
      .select({ id: flightInstances.id })
      .from(flightInstances)
      .where(or(eq(flightInstances.originCode, code), eq(flightInstances.destinationCode, code)))
      .limit(1);
    if (flightInUse) {
      return NextResponse.json({ error: "This airport is used by a flight. Archive those flights first." }, { status: 409 });
    }

    await db.delete(airports).where(eq(airports.code, code));

    if (access.actorUserId && access.businessProfileId) {
      await createAuditLog({
        actorUserId: access.actorUserId,
        businessProfileId: access.businessProfileId,
        action: "flight-airport.deleted",
        resourceType: "flight-airport",
        resourceId: null,
        details: { code, name: existing.name },
      });
    }

    return NextResponse.json({ success: true });
  } catch (err) {
    console.error("Delete airport error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
