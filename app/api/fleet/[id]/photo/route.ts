import { NextRequest } from "next/server";
import { eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { vehicles } from "@/drizzle/schema";
import { storedImageResponse } from "@/lib/poster";

interface Params { params: Promise<{ id: string }> }

/**
 * GET /api/fleet/:id/photo — public. Streams the uploaded bus photo stored in
 * the database (vehicles.photo_url), same as event posters and trip photos.
 */
export async function GET(_req: NextRequest, { params }: Params) {
  try {
    const id = Number((await params).id);
    if (!Number.isInteger(id)) return new Response("Not found", { status: 404 });
    const [row] = await db
      .select({ photoUrl: vehicles.photoUrl })
      .from(vehicles)
      .where(eq(vehicles.id, id))
      .limit(1);
    const response = storedImageResponse(row?.photoUrl);
    return response ?? new Response("Not found", { status: 404 });
  } catch (error) {
    console.error("Vehicle photo error:", error);
    return new Response("Server error", { status: 500 });
  }
}
