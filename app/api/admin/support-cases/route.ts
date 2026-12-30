import { NextRequest, NextResponse } from "next/server";
import { desc, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { supportCases } from "@/drizzle/schema";
import { createPlatformAudit, getPlatformUser } from "@/lib/admin";
import { ensureOperationalSchema } from "@/lib/ensure-schema";
import { parseId } from "@/lib/ownership";

const statuses = ["open", "waiting", "resolved"] as const;

function statusLabel(status: string) {
  if (status === "resolved") return "Resolved";
  if (status === "waiting") return "Waiting";
  return "Open";
}

export async function GET(req: NextRequest) {
  try {
    await ensureOperationalSchema();
    const user = await getPlatformUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const rows = await db
      .select()
      .from(supportCases)
      .orderBy(desc(supportCases.createdAt))
      .limit(300);

    return NextResponse.json({
      cases: rows.map((r) => ({
        id: r.id,
        reference: r.reference ?? `#${r.id}`,
        customerName: r.customerName,
        subject: r.subject,
        kind: r.kind,
        status: statusLabel(r.status),
        rawStatus: r.status,
        openedAt: r.openedAt,
        createdAt: r.createdAt,
      })),
    });
  } catch (err) {
    console.error("Admin list support cases error:", err);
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
    const status = String(body.status ?? "").toLowerCase();
    if (!statuses.includes(status as (typeof statuses)[number])) {
      return NextResponse.json({ error: "status must be open, waiting or resolved" }, { status: 400 });
    }

    const [existing] = await db.select().from(supportCases).where(eq(supportCases.id, id)).limit(1);
    if (!existing) return NextResponse.json({ error: "Support case not found" }, { status: 404 });

    const [updated] = await db
      .update(supportCases)
      .set({ status: status as (typeof statuses)[number], updatedAt: new Date() })
      .where(eq(supportCases.id, id))
      .returning();

    await createPlatformAudit(user.email ?? `user-${user.id}`, "Updated support case", `support-case/${existing.reference ?? id}`);

    return NextResponse.json(updated);
  } catch (err) {
    console.error("Admin update support case error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}