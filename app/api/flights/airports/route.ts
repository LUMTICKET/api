import { NextRequest, NextResponse } from "next/server";
import { asc, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { airports } from "@/drizzle/schema";
import { ensureOperationalSchema } from "@/lib/ensure-schema";
import { getPlatformUser } from "@/lib/admin";
import { toAirportView } from "@/lib/flights";

/** GET /api/flights/airports — public airport directory (IATA code, city, country, timezone). */
export async function GET(req: NextRequest) {
  try {
    await ensureOperationalSchema();
    const includeInactive = req.nextUrl.searchParams.get("includeInactive") === "1";
    const rows = await db
      .select()
      .from(airports)
      .where(includeInactive ? undefined : eq(airports.isActive, true))
      .orderBy(asc(airports.city));
    return NextResponse.json({ airports: rows.map(toAirportView) });
  } catch (err) {
    console.error("List airports error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}

function text(value: unknown, label: string, max: number, min = 1): string {
  if (typeof value !== "string") throw new Error(`${label} is required.`);
  const trimmed = value.trim();
  if (trimmed.length < min) throw new Error(`${label} is required.`);
  if (trimmed.length > max) throw new Error(`${label} must be ${max} characters or fewer.`);
  return trimmed;
}

/** POST /api/flights/airports — platform-admin managed directory. Operators select from it. */
export async function POST(req: NextRequest) {
  try {
    await ensureOperationalSchema();
    const admin = await getPlatformUser(req);
    if (!admin) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const body = await req.json().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return NextResponse.json({ error: "Send the airport details as JSON." }, { status: 400 });
    }
    const input = body as Record<string, unknown>;
    const code = text(input.code, "IATA code", 3, 3).toUpperCase();
    if (!/^[A-Z]{3}$/.test(code)) return NextResponse.json({ error: "IATA code must be 3 letters." }, { status: 400 });
    const icaoRaw = input.icao === undefined || input.icao === null || input.icao === "" ? null : text(input.icao, "ICAO code", 4, 4).toUpperCase();
    if (icaoRaw && !/^[A-Z]{4}$/.test(icaoRaw)) return NextResponse.json({ error: "ICAO code must be 4 letters." }, { status: 400 });
    const name = text(input.name, "Airport name", 255, 2);
    const city = text(input.city, "City", 120, 2);
    const country = text(input.country, "Country", 120, 2);
    const timezone = text(input.timezone, "Timezone", 64, 3);
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: timezone });
    } catch {
      return NextResponse.json({ error: "Use a valid IANA timezone, e.g. Africa/Blantyre." }, { status: 400 });
    }
    const terminals = Array.isArray(input.terminals)
      ? input.terminals.map((item) => String(item).trim()).filter(Boolean).slice(0, 20)
      : [];

    const [existing] = await db.select({ code: airports.code }).from(airports).where(eq(airports.code, code)).limit(1);
    if (existing) return NextResponse.json({ error: "An airport with this IATA code already exists." }, { status: 409 });

    const [created] = await db
      .insert(airports)
      .values({ code, icao: icaoRaw, name, city, country, timezone, terminals, isActive: input.isActive === false ? false : true })
      .returning();
    return NextResponse.json({ airport: toAirportView(created) }, { status: 201 });
  } catch (err) {
    if (err instanceof Error && err.message.endsWith(".")) {
      return NextResponse.json({ error: err.message }, { status: 400 });
    }
    console.error("Create airport error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
