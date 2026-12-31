import { NextRequest, NextResponse } from "next/server";
import { sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { ensureOperationalSchema } from "@/lib/ensure-schema";
import { getCurrentCustomer } from "@/lib/customer-auth";

interface BookingRow {
  id: number;
  reference: string;
  kind: string;
  title: string;
  detail: string | null;
  scheduledFor: string;
  amount: number;
  currency: string;
  status: string;
  quantity: number | null;
  createdAt: string;
}

/**
 * GET /api/customer-auth/bookings — bookings made with this customer's verified
 * email (including guest bookings from before the account was created) or while
 * signed in as this customer. Used by My bookings and History.
 */
export async function GET(req: NextRequest) {
  try {
    const customer = await getCurrentCustomer(req);
    if (!customer) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    if (!customer.email) return NextResponse.json({ bookings: [] });

    await ensureOperationalSchema();
    const email = customer.email.toLowerCase();
    const rows = (await db.execute(sql`
      SELECT b."id", b."reference", b."kind", b."title", b."detail",
             b."scheduled_for" AS "scheduledFor", b."amount", b."currency",
             b."status", b."quantity", b."created_at" AS "createdAt"
      FROM "bookings" b
      LEFT JOIN "payments" p ON p."id" = b."payment_id"
      WHERE lower(p."metadata"->>'buyerEmail') = ${email}
         OR p."metadata"->>'buyerCustomerId' = ${String(customer.id)}
      ORDER BY b."scheduled_for" DESC
      LIMIT 200
    `)) as unknown as BookingRow[];

    const parcelRows = (await db.execute(sql`
      SELECT (1000000000 + p."id") AS "id", p."reference", 'parcel' AS "kind",
             'Parcel · ' || p."origin" || ' to ' || p."destination" AS "title",
             COALESCE(ps."name", 'Parcel delivery') || ' · ' || p."origin" || ' to ' || p."destination" AS "detail",
             COALESCE(p."pickup_date", p."created_at") AS "scheduledFor",
             p."amount", p."currency", p."status", NULL::int AS "quantity",
             p."created_at" AS "createdAt"
      FROM "parcels" p
      LEFT JOIN "parcel_services" ps ON ps."id" = p."service_id"
      WHERE lower(p."sender_email") = ${email}
         OR lower(p."recipient_email") = ${email}
         OR EXISTS (
           SELECT 1 FROM "payments" pay
           WHERE pay."id" = p."payment_id" AND lower(pay."metadata"->>'buyerEmail') = ${email}
         )
      ORDER BY COALESCE(p."pickup_date", p."created_at") DESC
      LIMIT 200
    `)) as unknown as BookingRow[];

    const combined = [...rows, ...parcelRows].sort((a, b) => {
      const at = new Date(a.scheduledFor || a.createdAt || 0).getTime();
      const bt = new Date(b.scheduledFor || b.createdAt || 0).getTime();
      return bt - at;
    });

    return NextResponse.json({ bookings: combined });
  } catch (err) {
    console.error("Customer bookings error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
