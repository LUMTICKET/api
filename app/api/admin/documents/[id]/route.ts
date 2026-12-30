import { NextRequest, NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { businessDocuments } from "@/drizzle/schema";
import { getPlatformUser } from "@/lib/admin";
import { ensureOperationalSchema } from "@/lib/ensure-schema";

interface Params {
  params: Promise<{ id: string }>;
}

/**
 * GET /api/admin/documents/:id — streams a provider's uploaded verification document
 * to a signed-in platform administrator, so the admin can view it before deciding.
 */
export async function GET(req: NextRequest, { params }: Params) {
  try {
    await ensureOperationalSchema();
    const user = await getPlatformUser(req);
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
      .where(eq(businessDocuments.id, id))
      .limit(1);

    if (!row) return NextResponse.json({ error: "Not found" }, { status: 404 });

    const match = /^data:([^;]+);base64,(.+)$/.exec(row.dataUrl);
    if (!match) return NextResponse.json({ error: "Not found" }, { status: 404 });

    const bytes = Buffer.from(match[2], "base64");
    const fileName = (row.fileName || "document").replace(/"/g, "");
    return new NextResponse(new Uint8Array(bytes), {
      status: 200,
      headers: {
        "Content-Type": row.mimeType || match[1],
        "Content-Disposition": `inline; filename="${fileName}"`,
        "Cache-Control": "private, max-age=300",
      },
    });
  } catch (err) {
    console.error("Get admin document error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
