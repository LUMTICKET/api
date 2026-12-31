import { NextResponse } from "next/server";

/** POST /api/customer-auth/logout — customer sessions are stateless; the client drops its tokens. */
export async function POST() {
  return NextResponse.json({ ok: true });
}
