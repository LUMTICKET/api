import { NextRequest, NextResponse } from "next/server";
import { eq, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { businessProfiles, roleAssignments } from "@/drizzle/schema";
import { createPlatformAudit, getPlatformUser } from "@/lib/admin";
import { ensureOperationalSchema } from "@/lib/ensure-schema";
import { ensureTransportSchema } from "@/lib/ensure-transport";
import { parseId } from "@/lib/ownership";

function statusLabel(accountStatus: string) {
  return accountStatus === "suspended" ? "Suspended" : "Active";
}

/**
 * Ticket selling side (admin Ticket selling side screen).
 * Companies with their booking officers and counters.
 * GET  /api/admin/ticket-selling — { companies: [...] }
 * POST /api/admin/ticket-selling — { businessProfileId, name, email? } adds a
 *      booking officer (role_assignments, role ticketing-agent, status invited).
 */
export async function GET(req: NextRequest) {
  try {
    await ensureOperationalSchema();
    await ensureTransportSchema();
    const user = await getPlatformUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const rows = await db.execute<{
      id: number;
      business_name: string;
      email: string | null;
      account_status: string;
      is_verified: boolean;
      booking_officers: string;
      counters: string;
    }>(sql`
      SELECT bp."id", bp."business_name", bp."email", bp."account_status", bp."is_verified",
        (SELECT COUNT(*) FROM "role_assignments" ra
          WHERE ra."business_profile_id" = bp."id" AND ra."role" = 'ticketing-agent')::text AS booking_officers,
        (SELECT COUNT(*) FROM "retail_channels" rc
          WHERE rc."business_profile_id" = bp."id" AND rc."kind" = 'counter')::text AS counters
      FROM "business_profiles" bp
      ORDER BY bp."created_at" DESC
    `);

    return NextResponse.json({
      companies: rows.map((r) => ({
        id: r.id,
        businessName: r.business_name,
        email: r.email ?? "",
        status: statusLabel(r.account_status),
        rawStatus: r.account_status,
        bookingOfficers: Number(r.booking_officers ?? 0),
        counters: Number(r.counters ?? 0),
      })),
    });
  } catch (err) {
    console.error("Admin ticket selling overview error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    await ensureOperationalSchema();
    await ensureTransportSchema();
    const user = await getPlatformUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const body = await req.json();
    const businessProfileId = parseId(String(body.businessProfileId ?? ""));
    if (!businessProfileId) {
      return NextResponse.json({ error: "businessProfileId is required" }, { status: 400 });
    }
    const name = String(body.name ?? "").trim();
    if (!name) return NextResponse.json({ error: "name is required" }, { status: 400 });
    const email = body.email ? String(body.email).trim().toLowerCase() : null;

    const [profile] = await db
      .select({ id: businessProfiles.id, businessName: businessProfiles.businessName })
      .from(businessProfiles)
      .where(eq(businessProfiles.id, businessProfileId))
      .limit(1);
    if (!profile) return NextResponse.json({ error: "Company not found" }, { status: 404 });

    const [created] = await db
      .insert(roleAssignments)
      .values({
        businessProfileId,
        name,
        email,
        role: "ticketing-agent",
        permissions: ["sell-at-pos", "view-bookings"],
        status: "invited",
      })
      .returning();

    await createPlatformAudit(
      user.email ?? `user-${user.id}`,
      "Added booking officer",
      `business-profile/${businessProfileId}/officer/${created.id}`
    );

    return NextResponse.json(created, { status: 201 });
  } catch (err) {
    console.error("Admin add booking officer error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
