import { NextRequest, NextResponse } from "next/server";
import { sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { ensureOperationalSchema } from "@/lib/ensure-schema";
import { rateLimited } from "@/lib/rate-limit";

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
}

/**
 * POST /api/bookings/lookup (public)
 * Body: { reference, contact } — `contact` is the email or mobile-money phone
 * used at checkout. Lets a guest find a booking without an account. A wrong
 * contact and an unknown reference both return the same 404.
 */
export async function POST(req: NextRequest) {
  try {
    const body = await req.json().catch(() => null);
    const reference = String(body?.reference ?? "").trim().toUpperCase();
    const contact = String(body?.contact ?? "").trim();
    if (!reference || !contact) {
      return NextResponse.json({ error: "Enter your booking reference and the email or phone used to book." }, { status: 400 });
    }

    const ip = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";
    if (rateLimited(`booking-lookup:${ip}`, 20, 10 * 60_000)) {
      return NextResponse.json({ error: "Too many attempts. Please wait a few minutes and try again." }, { status: 429 });
    }

    await ensureOperationalSchema();
    const isEmail = contact.includes("@");
    const email = contact.toLowerCase();
    const digits = contact.replace(/\D/g, "");

    const rows = (await db.execute(sql`
      SELECT b."id", b."reference", b."kind", b."title", b."detail",
             b."scheduled_for" AS "scheduledFor", b."amount", b."currency",
             b."status", b."quantity"
      FROM "bookings" b
      LEFT JOIN "payments" p ON p."id" = b."payment_id"
      WHERE upper(b."reference") = ${reference}
        AND (
          (${isEmail} AND lower(p."metadata"->>'buyerEmail') = ${email})
          OR (
            NOT ${isEmail}
            AND length(${digits}) >= 7
            AND right(regexp_replace(coalesce(p."metadata"->>'buyerPhone', ''), '\\D', '', 'g'), 9) = right(${digits}, 9)
          )
        )
      LIMIT 1
    `)) as unknown as BookingRow[];

    const booking = rows[0];
    if (!booking) {
      return NextResponse.json({ error: "No booking matches that reference and contact." }, { status: 404 });
    }
    return NextResponse.json({ booking });
  } catch (err) {
    console.error("Guest booking lookup error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
