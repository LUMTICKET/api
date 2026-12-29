import { NextRequest, NextResponse } from "next/server";
import { desc, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { tripOperations } from "@/drizzle/schema";
import { requireProfile, toOperation } from "@/lib/transport-api";

/** GET /api/departures — live state of every departure the business runs. */
export async function GET(req: NextRequest) {
  try {
    const { profile, error } = await requireProfile(req);
    if (error) return error;

    const rows = await db
      .select()
      .from(tripOperations)
      .where(eq(tripOperations.businessProfileId, profile.id))
      .orderBy(desc(tripOperations.createdAt));

    return NextResponse.json({ departures: rows.map(toOperation) });
  } catch (err) {
    console.error("List departures error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
