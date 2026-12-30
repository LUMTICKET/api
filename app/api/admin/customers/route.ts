import { NextRequest, NextResponse } from "next/server";
import { eq, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { customers } from "@/drizzle/schema";
import { createPlatformAudit, getPlatformUser } from "@/lib/admin";
import { ensureOperationalSchema } from "@/lib/ensure-schema";
import { parseId } from "@/lib/ownership";

const statuses = ["active", "suspended"] as const;

/**
 * Customer management (admin Customer management screen).
 * GET  /api/admin/customers — customers with their booking count.
 * POST /api/admin/customers — { name required, phone?, email?, country? }.
 * PATCH /api/admin/customers?id=<id> — { name?, phone?, email?, country?, status? }.
 */
export async function GET(req: NextRequest) {
  try {
    await ensureOperationalSchema();
    const user = await getPlatformUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const rows = await db.execute<{
      id: number;
      user_id: number | null;
      name: string;
      phone: string | null;
      email: string | null;
      country: string | null;
      status: string;
      created_at: string | Date;
      bookings: string;
    }>(sql`
      SELECT c."id", c."user_id", c."name", c."phone", c."email", c."country", c."status", c."created_at",
        (SELECT COUNT(*) FROM "bookings" b WHERE b."user_id" = c."user_id")::text AS bookings
      FROM "customers" c
      ORDER BY c."created_at" DESC
      LIMIT 500
    `);

    return NextResponse.json({
      customers: rows.map((r) => ({
        id: r.id,
        userId: r.user_id,
        name: r.name,
        phone: r.phone ?? "",
        email: r.email ?? "",
        country: r.country ?? "",
        status: r.status === "suspended" ? "Suspended" : "Active",
        rawStatus: r.status,
        bookings: Number(r.bookings ?? 0),
        createdAt: r.created_at,
      })),
    });
  } catch (err) {
    console.error("List customers error:", err);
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
      return NextResponse.json({ error: "status must be active or suspended" }, { status: 400 });
    }

    const [created] = await db
      .insert(customers)
      .values({
        userId: Number.isInteger(Number(body.userId)) && Number(body.userId) > 0 ? Number(body.userId) : null,
        name,
        phone: body.phone ? String(body.phone).trim() : null,
        email: body.email ? String(body.email).trim().toLowerCase() : null,
        country: body.country ? String(body.country).trim() : null,
        status,
      })
      .returning();

    await createPlatformAudit(user.email ?? `user-${user.id}`, "Created customer", `customer/${created.id}`);

    return NextResponse.json(created, { status: 201 });
  } catch (err) {
    console.error("Create customer error:", err);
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
    const patch: Partial<typeof customers.$inferInsert> = {};
    if (body.name !== undefined) {
      const name = String(body.name).trim();
      if (!name) return NextResponse.json({ error: "name cannot be empty" }, { status: 400 });
      patch.name = name;
    }
    if (body.phone !== undefined) patch.phone = body.phone ? String(body.phone).trim() : null;
    if (body.email !== undefined) patch.email = body.email ? String(body.email).trim().toLowerCase() : null;
    if (body.country !== undefined) patch.country = body.country ? String(body.country).trim() : null;
    if (body.status !== undefined) {
      if (!statuses.includes(body.status)) {
        return NextResponse.json({ error: "status must be active or suspended" }, { status: 400 });
      }
      patch.status = body.status;
    }
    if (!Object.keys(patch).length) {
      return NextResponse.json({ error: "No fields to update" }, { status: 400 });
    }

    const [updated] = await db
      .update(customers)
      .set({ ...patch, updatedAt: new Date() })
      .where(eq(customers.id, id))
      .returning();
    if (!updated) return NextResponse.json({ error: "Customer not found" }, { status: 404 });

    await createPlatformAudit(
      user.email ?? `user-${user.id}`,
      body.status === "suspended" ? "Suspended customer" : "Updated customer",
      `customer/${id}`
    );

    return NextResponse.json(updated);
  } catch (err) {
    console.error("Update customer error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
