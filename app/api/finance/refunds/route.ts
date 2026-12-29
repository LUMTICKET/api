import { NextRequest, NextResponse } from "next/server";
import { and, desc, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { refunds } from "@/drizzle/schema";
import { requireProfile, toRefund } from "@/lib/transport-api";

/** GET /api/finance/refunds — money returned to bus customers. PUT marks one paid. */
export async function GET(req: NextRequest) {
  try {
    const { profile, error } = await requireProfile(req);
    if (error) return error;

    const rows = await db
      .select()
      .from(refunds)
      .where(eq(refunds.businessProfileId, profile.id))
      .orderBy(desc(refunds.requestedAt));

    return NextResponse.json({ refunds: rows.map(toRefund) });
  } catch (err) {
    console.error("List refunds error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}

export async function PUT(req: NextRequest) {
  try {
    const { profile, error } = await requireProfile(req);
    if (error) return error;

    const id = Number(new URL(req.url).searchParams.get("id"));
    if (!Number.isInteger(id) || id <= 0) return NextResponse.json({ error: "id query param required" }, { status: 400 });

    const body = await req.json().catch(() => ({}));
    const status = ["pending", "paid", "failed"].includes(body.status) ? body.status : "paid";

    const [updated] = await db
      .update(refunds)
      .set({ status, paidAt: status === "paid" ? new Date() : null })
      .where(and(eq(refunds.id, id), eq(refunds.businessProfileId, profile.id)))
      .returning();
    if (!updated) return NextResponse.json({ error: "Not found" }, { status: 404 });

    return NextResponse.json(toRefund(updated));
  } catch (err) {
    console.error("Update refund error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
