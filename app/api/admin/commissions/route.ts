import { NextRequest, NextResponse } from "next/server";
import { eq, inArray, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { businessProfiles, commissionCharges, commissionInvoices } from "@/drizzle/schema";
import { createPlatformAudit, getPlatformUser } from "@/lib/admin";
import { ensureOperationalSchema } from "@/lib/ensure-schema";
import { invoiceStatusLabel } from "@/lib/admin-labels";
import { sendCommissionInvoiceEmail } from "@/lib/email";
import { parseId } from "@/lib/ownership";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function periodLabel(value: unknown): string {
  const text = String(value ?? "");
  const m = /^(\d{4})-(\d{2})/.exec(text);
  if (m) return `${MONTHS[Number(m[2]) - 1] ?? "—"} ${m[1]}`;
  const d = new Date(text);
  if (!Number.isNaN(d.getTime())) return `${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
  return text || "—";
}

async function sendReminder(invoiceId: number) {
  const [row] = await db
    .select({
      invoice: commissionInvoices,
      businessName: businessProfiles.businessName,
      email: businessProfiles.email,
    })
    .from(commissionInvoices)
    .leftJoin(businessProfiles, eq(commissionInvoices.businessProfileId, businessProfiles.id))
    .where(eq(commissionInvoices.id, invoiceId))
    .limit(1);
  if (!row) return { id: invoiceId, sent: false, reason: "Invoice not found" };

  const inv = row.invoice;
  if (inv.status === "paid" || inv.status === "void") {
    return { id: inv.id, sent: false, reason: "Invoice is already settled" };
  }
  if (!row.email) return { id: inv.id, sent: false, reason: "Provider has no email address" };

  try {
    const charges = await db
      .select({ id: commissionCharges.id })
      .from(commissionCharges)
      .where(eq(commissionCharges.invoiceId, inv.id));
    await sendCommissionInvoiceEmail({
      to: row.email,
      businessName: row.businessName ?? "Provider",
      invoiceNumber: inv.invoiceNumber,
      periodStart: String(inv.periodStart),
      periodEnd: String(inv.periodEnd),
      rate: Number(inv.commissionRate),
      amount: inv.amount,
      grossSales: inv.grossSales,
      currency: inv.currency,
      sales: charges.length,
      dueAt: inv.dueAt ? inv.dueAt.toISOString().slice(0, 10) : null,
    });
    await db
      .update(commissionInvoices)
      .set({ emailedAt: new Date(), updatedAt: new Date() })
      .where(eq(commissionInvoices.id, inv.id));
    return { id: inv.id, sent: true, invoiceNumber: inv.invoiceNumber };
  } catch (err) {
    console.error("Commission reminder email error:", err);
    return { id: inv.id, sent: false, reason: "Email could not be sent (check the mail settings)" };
  }
}

/**
 * Commissions and settlements (admin Commissions screen), backed by commission invoices.
 * GET  /api/admin/commissions — provider, period, amount owed and status.
 * POST /api/admin/commissions — { action: "remind", id? }; with id it emails the
 *      provider about that invoice, without id it reminds every outstanding invoice.
 */
export async function GET(req: NextRequest) {
  try {
    await ensureOperationalSchema();
    const user = await getPlatformUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const rows = await db.execute<{
      id: number;
      invoice_number: string;
      period_start: string;
      period_end: string;
      gross_sales: number;
      commission_rate: string;
      amount: number;
      currency: string;
      status: string;
      due_at: string | Date | null;
      emailed_at: string | Date | null;
      provider_name: string;
      provider_email: string | null;
    }>(sql`
      SELECT ci."id", ci."invoice_number", ci."period_start", ci."period_end", ci."gross_sales",
        ci."commission_rate", ci."amount", ci."currency", ci."status", ci."due_at", ci."emailed_at",
        bp."business_name" AS provider_name, bp."email" AS provider_email
      FROM "commission_invoices" ci
      JOIN "business_profiles" bp ON bp."id" = ci."business_profile_id"
      ORDER BY ci."created_at" DESC
      LIMIT 300
    `);

    return NextResponse.json({
      commissions: rows.map((r) => ({
        id: r.id,
        invoiceNumber: r.invoice_number,
        provider: r.provider_name,
        period: periodLabel(r.period_start),
        periodStart: r.period_start,
        periodEnd: r.period_end,
        owed: r.amount,
        amount: r.amount,
        currency: r.currency,
        commissionRate: Number(r.commission_rate),
        grossSales: r.gross_sales,
        status: invoiceStatusLabel(r.status),
        rawStatus: r.status,
        dueAt: r.due_at,
        emailedAt: r.emailed_at,
      })),
    });
  } catch (err) {
    console.error("Admin list commissions error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    await ensureOperationalSchema();
    const user = await getPlatformUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const body = await req.json();
    if (body.action && body.action !== "remind") {
      return NextResponse.json({ error: "action must be remind" }, { status: 400 });
    }

    let ids: number[] = [];
    if (body.id !== undefined) {
      const id = parseId(String(body.id));
      if (!id) return NextResponse.json({ error: "id must be a valid invoice id" }, { status: 400 });
      ids = [id];
    } else {
      const open = await db
        .select({ id: commissionInvoices.id })
        .from(commissionInvoices)
        .where(inArray(commissionInvoices.status, ["open", "sent"]))
        .limit(50);
      ids = open.map((row) => row.id);
    }

    if (!ids.length) {
      return NextResponse.json({ sent: 0, failed: 0, results: [], message: "There are no outstanding commission invoices." });
    }

    const results = [];
    for (const id of ids) results.push(await sendReminder(id));
    const sent = results.filter((r) => r.sent).length;
    const failed = results.length - sent;

    await createPlatformAudit(
      user.email ?? `user-${user.id}`,
      `Sent ${sent} commission reminder${sent === 1 ? "" : "s"}`,
      "commission-invoices"
    );

    const message =
      sent === 0
        ? failed === 1
          ? `Reminder was not sent: ${(results[0] as { reason?: string }).reason ?? "unknown reason"}.`
          : "No reminders were sent. Check provider emails and mail settings."
        : `Sent ${sent} commission reminder${sent === 1 ? "" : "s"}${failed ? `, ${failed} failed` : ""}.`;

    return NextResponse.json({ sent, failed, results, message });
  } catch (err) {
    console.error("Admin send commission reminder error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
