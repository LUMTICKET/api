import { NextRequest, NextResponse } from "next/server";
import { eq, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { businessTypes } from "@/drizzle/schema";
import { createPlatformAudit, getPlatformUser } from "@/lib/admin";
import { ensureBusinessTypes } from "@/lib/business-types";
import { parseId } from "@/lib/ownership";

function slugify(value: string) {
  return value
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/(^-|-$)/g, "");
}

/**
 * Service categories (admin Service categories screen), backed by business_types.
 * GET   /api/admin/categories — categories with provider counts.
 * POST  /api/admin/categories — { name required, description? } creates a category.
 * PATCH /api/admin/categories?id=<id> — { name?, description?, isActive? } updates one.
 */
export async function GET(req: NextRequest) {
  try {
    await ensureBusinessTypes();
    const user = await getPlatformUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const rows = await db.execute<{
      id: number;
      name: string;
      slug: string;
      description: string | null;
      is_active: boolean;
      created_at: string | Date;
      providers: string;
    }>(sql`
      SELECT bt."id", bt."name", bt."slug", bt."description", bt."is_active", bt."created_at",
        (SELECT COUNT(*) FROM "business_profiles" bp
           LEFT JOIN "users" u ON u."id" = bp."user_id"
          WHERE COALESCE(bp."business_type_id", u."business_type_id") = bt."id")::text AS providers
      FROM "business_types" bt
      ORDER BY bt."is_active" DESC, bt."name" ASC
    `);

    return NextResponse.json({
      categories: rows.map((r) => ({
        id: r.id,
        name: r.name,
        slug: r.slug,
        description: r.description ?? "",
        isActive: r.is_active,
        status: r.is_active ? "Active" : "Paused",
        providers: Number(r.providers ?? 0),
        createdAt: r.created_at,
      })),
    });
  } catch (err) {
    console.error("List categories error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    await ensureBusinessTypes();
    const user = await getPlatformUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const body = await req.json();
    const name = String(body.name ?? "").trim();
    if (!name) return NextResponse.json({ error: "name is required" }, { status: 400 });
    const slug = slugify(name);
    if (!slug) return NextResponse.json({ error: "name must contain letters or numbers" }, { status: 400 });

    const [already] = await db
      .select({ id: businessTypes.id })
      .from(businessTypes)
      .where(sql`lower(${businessTypes.name}) = ${name.toLowerCase()} OR ${businessTypes.slug} = ${slug}`)
      .limit(1);
    if (already) return NextResponse.json({ error: "A category with this name already exists" }, { status: 409 });

    const [created] = await db
      .insert(businessTypes)
      .values({
        name,
        slug,
        description: body.description ? String(body.description) : null,
        isActive: body.isActive === undefined ? true : Boolean(body.isActive),
      })
      .returning();

    await createPlatformAudit(user.email ?? `user-${user.id}`, "Created category", `category/${created.name}`);

    return NextResponse.json(created, { status: 201 });
  } catch (err) {
    console.error("Create category error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}

export async function PATCH(req: NextRequest) {
  try {
    await ensureBusinessTypes();
    const user = await getPlatformUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const id = parseId(new URL(req.url).searchParams.get("id") ?? "");
    if (!id) return NextResponse.json({ error: "id query param required" }, { status: 400 });

    const body = await req.json();
    const patch: Partial<typeof businessTypes.$inferInsert> = {};
    if (body.name !== undefined) {
      const name = String(body.name).trim();
      if (!name) return NextResponse.json({ error: "name cannot be empty" }, { status: 400 });
      patch.name = name;
    }
    if (body.description !== undefined) patch.description = body.description ? String(body.description) : null;
    if (body.isActive !== undefined) patch.isActive = Boolean(body.isActive);
    if (!Object.keys(patch).length) return NextResponse.json({ error: "No fields to update" }, { status: 400 });

    const [updated] = await db
      .update(businessTypes)
      .set({ ...patch, updatedAt: new Date() })
      .where(eq(businessTypes.id, id))
      .returning();
    if (!updated) return NextResponse.json({ error: "Category not found" }, { status: 404 });

    await createPlatformAudit(
      user.email ?? `user-${user.id}`,
      body.isActive === false ? "Paused category" : body.isActive === true ? "Activated category" : "Updated category",
      `category/${updated.name}`
    );

    return NextResponse.json(updated);
  } catch (err) {
    console.error("Update category error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
