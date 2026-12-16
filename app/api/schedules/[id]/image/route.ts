import { NextRequest } from "next/server";
import { eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { schedules } from "@/drizzle/schema";
import { ensureOperationalSchema } from "@/lib/ensure-schema";
import { storedImageResponse } from "@/lib/poster";

interface Params { params: Promise<{ id: string }> }

/**
 * GET /api/schedules/:id/image — public. Streams the uploaded trip photo so
 * the ticket website and apps can use it in <img src>, the same way event
 * posters are served. The photo is stored in the database (schedules.image).
 */
export async function GET(_req: NextRequest, { params }: Params) {
  try {
    await ensureOperationalSchema();
    const id = Number((await params).id);
    if (!Number.isInteger(id)) return new Response("Not found", { status: 404 });
    const [row] = await db
      .select({ image: schedules.image })
      .from(schedules)
      .where(eq(schedules.id, id))
      .limit(1);
    const response = storedImageResponse(row?.image);
    return response ?? new Response("Not found", { status: 404 });
  } catch (error) {
    console.error("Schedule image error:", error);
    return new Response("Server error", { status: 500 });
  }
}
