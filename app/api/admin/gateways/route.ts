import { NextRequest, NextResponse } from "next/server";
import { eq, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { paymentGateways } from "@/drizzle/schema";
import { createPlatformAudit, getPlatformUser } from "@/lib/admin";
import { ensureOperationalSchema } from "@/lib/ensure-schema";
import { parseId } from "@/lib/ownership";

const statuses = ["active", "paused"] as const;

function readCountries(value: unknown): string[] {
  if (Array.isArray(value)) return value.map((v) => String(v).trim()).filter(Boolean);
  if (typeof value === "string") {
    return value
      .split(",")
      .map((v) => v.trim())
      .filter(Boolean);
  }
  return [];
}

/**
 * Payment gateways (admin Payment gateways screen).
 * GET   /api/admin/gateways — gateways with country list and connected providers.
 * POST  /api/admin/gateways — { name required, countries?, status? } adds a gateway.
 * PATCH /api/admin/gateways?id=<id> — { name?, countries?, status? } updates one.
 */
export async function GET(req: NextRequest) {
  try {
    await ensureOperationalSchema();
    const user = await getPlatformUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const rows = await db.execute<{
      id: number;
      name: string;
      provider: string;
      countries: unknown;
      status: string;
      created_at: string | Date;
      connected: string;
    }>(sql`
      SELECT g."id", g."name", g."provider", g."countries", g."status", g."created_at",
        (SELECT COUNT(*) FROM (
           SELECT p."business_profile_id" FROM "payments" p WHERE lower(p."provider") = lower(g."provider")
           UNION
           SELECT s."business_profile_id" FROM "business_payment_settings" s
            WHERE lower(s."provider") = lower(g."provider") AND s."status" = 'active'
         ) x)::text AS connected
      FROM "payment_gateways" g
      ORDER BY g."id" ASC
    `);

    return NextResponse.json({
      gateways: rows.map((r) => ({
        id: r.id,
        name: r.name,
        provider: r.provider,
        countries: readCountries(r.countries),
        status: r.status === "paused" ? "Paused" : "Active",
        rawStatus: r.status,
        providersConnected: Number(r.connected ?? 0),
        createdAt: r.created_at,
      })),
    });
  } catch (err) {
    console.error("Admin list gateways error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    await ensureOperationalSchema();
    const user = await getPlatformUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const body = await req.json();
    const name = String(body.name ?? "").trim();
    if (!name) return NextResponse.json({ error: "name is required" }, { status: 400 });
    const status = body.status ?? "active";
    if (!statuses.includes(status)) {
      return NextResponse.json({ error: "status must be active or paused" }, { status: 400 });
    }

    const [existing] = await db
      .select()
      .from(paymentGateways)
      .where(sql`lower(${paymentGateways.name}) = ${name.toLowerCase()}`)
      .limit(1);
    if (existing) return NextResponse.json({ error: "A gateway with this name already exists" }, { status: 409 });

    const provider =
      body.provider !== undefined && String(body.provider).trim()
        ? String(body.provider).trim().toLowerCase().replace(/[^a-z0-9]/g, "")
        : name.toLowerCase().replace(/[^a-z0-9]/g, "");

    const [created] = await db
      .insert(paymentGateways)
      .values({
        name,
        provider: provider || "paychangu",
        countries: readCountries(body.countries),
        status,
      })
      .returning();

    await createPlatformAudit(user.email ?? `user-${user.id}`, "Added gateway", `gateway/${created.name}`);

    return NextResponse.json(created, { status: 201 });
  } catch (err) {
    console.error("Admin add gateway error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}

export async function PATCH(req: NextRequest) {
  try {
    await ensureOperationalSchema();
    const user = await getPlatformUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const id = parseId(new URL(req.url).searchParams.get("id") ?? "");
    if (!id) return NextResponse.json({ error: "id query param required" }, { status: 400 });

    const body = await req.json();
    const patch: Partial<typeof paymentGateways.$inferInsert> = {};
    if (body.name !== undefined) {
      const name = String(body.name).trim();
      if (!name) return NextResponse.json({ error: "name cannot be empty" }, { status: 400 });
      patch.name = name;
    }
    if (body.countries !== undefined) patch.countries = readCountries(body.countries);
    if (body.status !== undefined) {
      if (!statuses.includes(body.status)) {
        return NextResponse.json({ error: "status must be active or paused" }, { status: 400 });
      }
      patch.status = body.status;
    }
    if (!Object.keys(patch).length) return NextResponse.json({ error: "No fields to update" }, { status: 400 });

    const [updated] = await db
      .update(paymentGateways)
      .set({ ...patch, updatedAt: new Date() })
      .where(eq(paymentGateways.id, id))
      .returning();
    if (!updated) return NextResponse.json({ error: "Gateway not found" }, { status: 404 });

    await createPlatformAudit(
      user.email ?? `user-${user.id}`,
      body.status === "paused" ? "Paused gateway" : body.status === "active" ? "Activated gateway" : "Updated gateway",
      `gateway/${updated.name}`
    );

    return NextResponse.json(updated);
  } catch (err) {
    console.error("Admin update gateway error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
