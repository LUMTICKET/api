import { NextRequest, NextResponse } from "next/server";
import { eq, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { businessProfiles, retailChannels } from "@/drizzle/schema";
import { createPlatformAudit, getPlatformUser } from "@/lib/admin";
import { ensureOperationalSchema } from "@/lib/ensure-schema";
import { parseId } from "@/lib/ownership";
import { channelTypeLabel } from "@/lib/admin-labels";

const kinds = ["retailer", "agent", "counter"] as const;
const statuses = ["active", "pending", "suspended"] as const;

function statusLabel(status: string) {
  if (status === "pending") return "Pending";
  if (status === "suspended") return "Suspended";
  return "Active";
}

/**
 * Retailer and payment channels (admin Retailer and payment channels screen).
 * A channel is a retailer, an agent or a company counter that can sell at POS.
 * GET   /api/admin/channels — channels with company, type, location and status.
 * POST  /api/admin/channels — { name required, kind?, location?, city?, phone?, businessProfileId? }.
 * PATCH /api/admin/channels?id=<id> — { name?, kind?, location?, city?, phone?, businessProfileId?, status? }.
 */
export async function GET(req: NextRequest) {
  try {
    await ensureOperationalSchema();
    const user = await getPlatformUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const rows = await db.execute<{
      id: number;
      name: string;
      kind: string;
      location: string | null;
      city: string | null;
      phone: string | null;
      status: string;
      business_profile_id: number | null;
      business_name: string | null;
      created_at: string | Date;
    }>(sql`
      SELECT rc."id", rc."name", rc."kind", rc."location", rc."city", rc."phone", rc."status",
        rc."business_profile_id", bp."business_name", rc."created_at"
      FROM "retail_channels" rc
      LEFT JOIN "business_profiles" bp ON bp."id" = rc."business_profile_id"
      ORDER BY rc."created_at" DESC
    `);

    return NextResponse.json({
      channels: rows.map((r) => ({
        id: r.id,
        name: r.name,
        kind: r.kind,
        type: channelTypeLabel(r.kind),
        location: r.location || r.city || "",
        city: r.city ?? "",
        phone: r.phone ?? "",
        status: statusLabel(r.status),
        rawStatus: r.status,
        businessProfileId: r.business_profile_id,
        businessName: r.business_name ?? "",
        createdAt: r.created_at,
      })),
    });
  } catch (err) {
    console.error("Admin list channels error:", err);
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

    const kind = body.kind ?? "retailer";
    if (!kinds.includes(kind)) {
      return NextResponse.json({ error: "kind must be retailer, agent or counter" }, { status: 400 });
    }
    const status = body.status ?? "active";
    if (!statuses.includes(status)) {
      return NextResponse.json({ error: "status must be active, pending or suspended" }, { status: 400 });
    }

    let businessProfileId: number | null = null;
    if (body.businessProfileId !== undefined && body.businessProfileId !== null && body.businessProfileId !== "") {
      const profileId = parseId(String(body.businessProfileId));
      if (!profileId) return NextResponse.json({ error: "businessProfileId is invalid" }, { status: 400 });
      const [profile] = await db
        .select({ id: businessProfiles.id })
        .from(businessProfiles)
        .where(eq(businessProfiles.id, profileId))
        .limit(1);
      if (!profile) return NextResponse.json({ error: "Company not found" }, { status: 404 });
      businessProfileId = profileId;
    }

    const [created] = await db
      .insert(retailChannels)
      .values({
        name,
        kind,
        businessProfileId,
        location: body.location ? String(body.location).trim() : null,
        city: body.city ? String(body.city).trim() : null,
        phone: body.phone ? String(body.phone).trim() : null,
        status,
      })
      .returning();

    await createPlatformAudit(user.email ?? `user-${user.id}`, "Added retail channel", `channel/${created.name}`);

    return NextResponse.json(created, { status: 201 });
  } catch (err) {
    console.error("Admin create channel error:", err);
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
    const patch: Partial<typeof retailChannels.$inferInsert> = {};
    if (body.name !== undefined) {
      const name = String(body.name).trim();
      if (!name) return NextResponse.json({ error: "name cannot be empty" }, { status: 400 });
      patch.name = name;
    }
    if (body.kind !== undefined) {
      if (!kinds.includes(body.kind)) {
        return NextResponse.json({ error: "kind must be retailer, agent or counter" }, { status: 400 });
      }
      patch.kind = body.kind;
    }
    if (body.status !== undefined) {
      if (!statuses.includes(body.status)) {
        return NextResponse.json({ error: "status must be active, pending or suspended" }, { status: 400 });
      }
      patch.status = body.status;
    }
    if (body.location !== undefined) patch.location = body.location ? String(body.location).trim() : null;
    if (body.city !== undefined) patch.city = body.city ? String(body.city).trim() : null;
    if (body.phone !== undefined) patch.phone = body.phone ? String(body.phone).trim() : null;
    if (body.businessProfileId !== undefined) {
      if (body.businessProfileId === null || body.businessProfileId === "") {
        patch.businessProfileId = null;
      } else {
        const profileId = parseId(String(body.businessProfileId));
        if (!profileId) return NextResponse.json({ error: "businessProfileId is invalid" }, { status: 400 });
        const [profile] = await db
          .select({ id: businessProfiles.id })
          .from(businessProfiles)
          .where(eq(businessProfiles.id, profileId))
          .limit(1);
        if (!profile) return NextResponse.json({ error: "Company not found" }, { status: 404 });
        patch.businessProfileId = profileId;
      }
    }
    if (!Object.keys(patch).length) return NextResponse.json({ error: "No fields to update" }, { status: 400 });

    const [updated] = await db
      .update(retailChannels)
      .set({ ...patch, updatedAt: new Date() })
      .where(eq(retailChannels.id, id))
      .returning();
    if (!updated) return NextResponse.json({ error: "Channel not found" }, { status: 404 });

    await createPlatformAudit(
      user.email ?? `user-${user.id}`,
      body.status === "suspended"
        ? "Suspended retail channel"
        : body.status === "active"
          ? "Activated retail channel"
          : "Updated retail channel",
      `channel/${updated.name}`
    );

    return NextResponse.json(updated);
  } catch (err) {
    console.error("Admin update channel error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
