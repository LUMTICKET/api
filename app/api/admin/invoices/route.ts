import { NextRequest, NextResponse } from "next/server";
import { sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { getPlatformUser } from "@/lib/admin";
import { ensureOperationalSchema } from "@/lib/ensure-schema";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function periodLabel(value: unknown): string {
  const text = String(value ?? "");
  const m = /^(\d{4})-(\d{2})/.exec(text);
  if (m) return `${MONTHS[Number(m[2]) - 1] ?? "—"} ${m[1]}`;
  return text || "—";
}

/**
 * Invoices (admin Invoices screen): platform commission invoices raised per
 * provider and billing period. GET /api/admin/invoices
 */
export async function GET(req: NextRequest) {
  try {
    await ensureOperationalSchema();
    const user = await getPlatformUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const rows = await db.execute<{
      id: number;
      invoice_number: string;
      provider_name: string;
      amount: number;
      currency: string;
      status: string;
      period_start: string;
      period_end: string;
      due_at: string | Date | null;
      created_at: string | Date;
    }>(sql`
      SELECT ci."id", ci."invoice_number", bp."business_name" AS provider_name, ci."amount",
        ci."currency", ci."status", ci."period_start", ci."period_end", ci."due_at", ci."created_at"
      FROM "commission_invoices" ci
      JOIN "business_profiles" bp ON bp."id" = ci."business_profile_id"
      ORDER BY ci."created_at" DESC
      LIMIT 300
    `);

    return NextResponse.json({
      invoices: rows.map((r) => ({
        id: r.id,
        invoiceNumber: r.invoice_number,
        provider: r.provider_name,
        period: periodLabel(r.period_start),
        amount: r.amount,
        currency: r.currency,
        status: r.status === "paid" ? "Completed" : r.status === "void" ? "Failed" : "Outstanding",
        rawStatus: r.status,
        dueAt: r.due_at,
        createdAt: r.created_at,
      })),
    });
  } catch (err) {
    console.error("Admin list invoices error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
