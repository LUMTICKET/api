import { NextRequest, NextResponse } from "next/server";
import { and, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { businessDocuments, businessProfiles } from "@/drizzle/schema";
import { getCurrentUser } from "@/lib/auth-kyb";
import { ensureOperationalSchema } from "@/lib/ensure-schema";

interface Params {
  params: Promise<{ id: string }>;
}

/**
 * GET /api/kyb/documents/:id — streams the caller's own uploaded document.
 * Only the owner of the business profile can read the file.
 */
export async function GET(req: NextRequest, { params }: Params) {
  try {
    await ensureOperationalSchema();
    const user = await getCurrentUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const raw = (await params).id;
    const id = Number(raw);
    if (!Number.isInteger(id) || id <= 0) return NextResponse.json({ error: "Invalid ID" }, { status: 400 });

    const [row] = await db
      .select({
        mimeType: businessDocuments.mimeType,
        dataUrl: businessDocuments.dataUrl,
        fileName: businessDocuments.fileName,
      })
      .from(businessDocuments)
      .innerJoin(businessProfiles, eq(businessDocuments.businessProfileId, businessProfiles.id))
      .where(and(eq(businessDocuments.id, id), eq(businessProfiles.userId, user.ownerId)))
      .limit(1);

    if (!row) return NextResponse.json({ error: "Not found" }, { status: 404 });

    const match = /^data:([^;]+);base64,(.+)$/.exec(row.dataUrl);
    if (!match) return NextResponse.json({ error: "Not found" }, { status: 404 });

    const bytes = Buffer.from(match[2], "base64");
    return new NextResponse(new Uint8Array(bytes), {
      status: 200,
      headers: {
        "Content-Type": row.mimeType || match[1],
        "Content-Disposition": `inline; filename="${(row.fileName || "document").replace(/"/g, "")}"`,
        "Cache-Control": "private, max-age=300",
      },
    });
  } catch (err) {
    console.error("Get business document error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
