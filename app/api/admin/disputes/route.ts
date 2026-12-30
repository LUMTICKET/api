import { NextRequest, NextResponse } from "next/server";
import { desc, eq, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { businessProfiles, disputes } from "@/drizzle/schema";
import { createPlatformAudit, getPlatformUser } from "@/lib/admin";
import { ensureOperationalSchema } from "@/lib/ensure-schema";
import { parseId } from "@/lib/ownership";

const actions = ["resolve", "ask_provider", "reject"] as const;

function statusLabel(status: string) {
  if (status === "resolved") return "Resolved";
  if (status === "rejected") return "Cancelled";
  return "Open";
}

/**
 * Disputes (admin Disputes screen).
 * GET  /api/admin/disputes — open disputes first, each with provider and amount.
 * POST /api/admin/disputes — { customerName, subject, amount?, businessProfileId?, bookingRef? }.
 * PATCH /api/admin/disputes?id=<id> — { action: resolve|ask_provider|reject, note? }.
 */
export async function GET(req: NextRequest) {
  try {
    await ensureOperationalSchema();
    const user = await getPlatformUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const rows = await db.execute<{
      id: number;
      reference: string;
      customer_name: string;
      booking_ref: string | null;
      subject: string | null;
      amount: number;
      currency: string;
      status: string;
      note: string | null;
      provider_name: string | null;
      business_profile_id: number | null;
      created_at: string | Date;
      resolved_at: string | Date | null;
    }>(sql`
      SELECT d."id", d."reference", d."customer_name", d."booking_ref", d."subject", d."amount",
        d."currency", d."status", d."note", d."business_profile_id", d."created_at", d."resolved_at",
        bp."business_name" AS provider_name
      FROM "disputes" d
      LEFT JOIN "business_profiles" bp ON bp."id" = d."business_profile_id"
      ORDER BY (d."status" = 'open') DESC, d."created_at" DESC
      LIMIT 300
    `);

    return NextResponse.json({
      disputes: rows.map((r) => ({
        id: r.id,
        reference: r.reference,
        customerName: r.customer_name,
        provider: r.provider_name ?? "—",
        businessProfileId: r.business_profile_id,
        bookingRef: r.booking_ref ?? "",
        subject: r.subject ?? "",
        amount: r.amount,
        currency: r.currency,
        status: statusLabel(r.status),
        rawStatus: r.status,
        note: r.note ?? "",
        createdAt: r.created_at,
        resolvedAt: r.resolved_at,
      })),
    });
  } catch (err) {
    console.error("Admin list disputes error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    await ensureOperationalSchema();
    const user = await getPlatformUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const body = await req.json();
    const customerName = String(body.customerName ?? "").trim();
    const subject = String(body.subject ?? "").trim();
    if (!customerName || !subject) {
      return NextResponse.json({ error: "customerName and subject are required" }, { status: 400 });
    }
    const amount = Number(body.amount ?? 0);
    if (!Number.isFinite(amount) || amount < 0) {
      return NextResponse.json({ error: "amount must be a non-negative number" }, { status: 400 });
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
      if (!profile) return NextResponse.json({ error: "Provider not found" }, { status: 404 });
      businessProfileId = profileId;
    }

    const reference = `DS-${Math.random().toString(36).slice(2, 8).toUpperCase()}`;
    const [created] = await db
      .insert(disputes)
      .values({
        reference,
        customerName,
        businessProfileId,
        bookingRef: body.bookingRef ? String(body.bookingRef).trim() : null,
        subject,
        amount: Math.round(amount),
        currency: String(body.currency ?? "MWK").toUpperCase().slice(0, 3),
        status: "open",
      })
      .returning();

    await createPlatformAudit(user.email ?? `user-${user.id}`, "Opened dispute", `dispute/${reference}`);

    return NextResponse.json(created, { status: 201 });
  } catch (err) {
    console.error("Admin create dispute error:", err);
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
    const action = body.action ?? "resolve";
    if (!actions.includes(action)) {
      return NextResponse.json({ error: "action must be resolve, ask_provider or reject" }, { status: 400 });
    }
    const note = body.note !== undefined && body.note !== null ? String(body.note).trim() : "";

    const [existing] = await db.select().from(disputes).where(eq(disputes.id, id)).limit(1);
    if (!existing) return NextResponse.json({ error: "Dispute not found" }, { status: 404 });

    if (action === "ask_provider") {
      const message = `Asked provider: ${note || "Please review this dispute."}`;
      const combined = existing.note ? `${existing.note}\n${message}` : message;
      const [updated] = await db
        .update(disputes)
        .set({ note: combined, updatedAt: new Date() })
        .where(eq(disputes.id, id))
        .returning();
      await createPlatformAudit(
        user.email ?? `user-${user.id}`,
        "Asked provider about dispute",
        `dispute/${existing.reference}`
      );
      return NextResponse.json(updated);
    }

    const status = action === "resolve" ? "resolved" : "rejected";
    const [updated] = await db
      .update(disputes)
      .set({
        status,
        note: note || existing.note,
        resolvedBy: user.id,
        resolvedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(disputes.id, id))
      .returning();

    await createPlatformAudit(
      user.email ?? `user-${user.id}`,
      action === "resolve" ? "Resolved dispute" : "Rejected dispute",
      `dispute/${existing.reference}`
    );

    return NextResponse.json(updated);
  } catch (err) {
    console.error("Admin update dispute error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
