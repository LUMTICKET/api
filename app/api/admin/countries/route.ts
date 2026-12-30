import { NextRequest, NextResponse } from "next/server";
import { asc, desc, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { countries } from "@/drizzle/schema";
import { createPlatformAudit, getPlatformUser } from "@/lib/admin";
import { ensureOperationalSchema } from "@/lib/ensure-schema";

/**
 * Countries and currencies (admin Countries screen).
 * GET   /api/admin/countries — every country with currency and live flag.
 * POST  /api/admin/countries — { code, name, currency } adds a country (live = false).
 * PATCH /api/admin/countries?code=<code> — { live?, name?, currency? }.
 */
export async function GET(req: NextRequest) {
  try {
    await ensureOperationalSchema();
    const user = await getPlatformUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const rows = await db
      .select()
      .from(countries)
      .orderBy(desc(countries.live), asc(countries.name));

    return NextResponse.json({
      countries: rows.map((c) => ({
        code: c.code,
        name: c.name,
        currency: c.currency,
        flag: c.flag ?? "",
        live: c.live,
        status: c.live ? "Active" : "Pending",
      })),
    });
  } catch (err) {
    console.error("Admin list countries error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    await ensureOperationalSchema();
    const user = await getPlatformUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const body = await req.json();
    const code = String(body.code ?? "").trim().toUpperCase();
    const name = String(body.name ?? "").trim();
    const currency = String(body.currency ?? "").trim().toUpperCase();

    if (!/^[A-Z]{2}$/.test(code)) {
      return NextResponse.json({ error: "code must be a 2-letter country code" }, { status: 400 });
    }
    if (!name) return NextResponse.json({ error: "name is required" }, { status: 400 });
    if (!/^[A-Z]{3}$/.test(currency)) {
      return NextResponse.json({ error: "currency must be a 3-letter code" }, { status: 400 });
    }

    const [existing] = await db.select().from(countries).where(eq(countries.code, code)).limit(1);
    if (existing) return NextResponse.json({ error: "This country already exists" }, { status: 409 });

    const [created] = await db
      .insert(countries)
      .values({
        code,
        name,
        currency,
        flag: code,
        live: Boolean(body.live),
      })
      .returning();

    await createPlatformAudit(user.email ?? `user-${user.id}`, "Added country", `country/${code}`);

    return NextResponse.json(created, { status: 201 });
  } catch (err) {
    console.error("Admin add country error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}

export async function PATCH(req: NextRequest) {
  try {
    await ensureOperationalSchema();
    const user = await getPlatformUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const code = String(new URL(req.url).searchParams.get("code") ?? "").trim().toUpperCase();
    if (!/^[A-Z]{2}$/.test(code)) {
      return NextResponse.json({ error: "code query param required" }, { status: 400 });
    }

    const body = await req.json();
    const patch: Partial<typeof countries.$inferInsert> = {};
    if (body.live !== undefined) patch.live = Boolean(body.live);
    if (body.name !== undefined) {
      const name = String(body.name).trim();
      if (!name) return NextResponse.json({ error: "name cannot be empty" }, { status: 400 });
      patch.name = name;
    }
    if (body.currency !== undefined) {
      const currency = String(body.currency).trim().toUpperCase();
      if (!/^[A-Z]{3}$/.test(currency)) {
        return NextResponse.json({ error: "currency must be a 3-letter code" }, { status: 400 });
      }
      patch.currency = currency;
    }
    if (!Object.keys(patch).length) return NextResponse.json({ error: "No fields to update" }, { status: 400 });

    const [updated] = await db
      .update(countries)
      .set({ ...patch, updatedAt: new Date() })
      .where(eq(countries.code, code))
      .returning();
    if (!updated) return NextResponse.json({ error: "Country not found" }, { status: 404 });

    await createPlatformAudit(
      user.email ?? `user-${user.id}`,
      body.live === true ? "Activated country" : body.live === false ? "Paused country" : "Updated country",
      `country/${code}`
    );

    return NextResponse.json(updated);
  } catch (err) {
    console.error("Admin update country error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
