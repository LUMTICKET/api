import { NextRequest, NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth-kyb";
import { ensureOperationalSchema } from "@/lib/ensure-schema";
import { getProfileByUserId } from "@/lib/ownership";
import { commissionSummary, issueCommissionInvoice, listCommissionInvoices } from "@/lib/commission";
import { platformAccountName } from "@/lib/merchant";

/**
 * Commission invoices a business owes the platform.
 *
 *   GET  /api/finance/commission-invoices — invoices, their sales lines and the total owed
 *   POST /api/finance/commission-invoices — issue the open invoice now (final total + email)
 *
 * The invoice is for commission on ticket sales the business collected into its own merchant
 * account. Sales collected by the platform are already split at payout time.
 */
export async function GET(req: NextRequest) {
  try {
    await ensureOperationalSchema();
    const user = await getCurrentUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    const profile = await getProfileByUserId(user.ownerId);
    if (!profile) return NextResponse.json({ error: "Business profile not found" }, { status: 404 });

    const [list, summary] = await Promise.all([
      listCommissionInvoices(profile.id),
      commissionSummary(profile.id),
    ]);
    return NextResponse.json({
      ...list,
      summary,
      payTo: { name: platformAccountName() },
      note: "Pay an invoice with a mobile money push payment. The invoice is marked paid as soon as PayChangu confirms it.",
    });
  } catch (err) {
    console.error("List commission invoices error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    await ensureOperationalSchema();
    const user = await getCurrentUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    const profile = await getProfileByUserId(user.ownerId);
    if (!profile) return NextResponse.json({ error: "Business profile not found" }, { status: 404 });

    const invoice = await issueCommissionInvoice(profile.id);
    if (!invoice) return NextResponse.json({ error: "There is nothing to invoice yet." }, { status: 400 });
    return NextResponse.json({ invoice });
  } catch (err) {
    console.error("Issue commission invoice error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
