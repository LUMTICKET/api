import { NextResponse } from "next/server";
import { getBusinessTypes, serializeBusinessType } from "@/lib/business-types";

/**
 * GET /api/business-types
 * Public endpoint that lists only active business types for selection in
 * onboarding and registration. Admins manage paused types separately.
 */
export async function GET() {
  try {
    const rows = await getBusinessTypes();

    return NextResponse.json({
      businessTypes: rows.map(serializeBusinessType),
    });
  } catch (err) {
    console.error("List business types error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
