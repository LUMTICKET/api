import { NextRequest, NextResponse } from "next/server";
import { and, desc, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { businessDocuments, businessProfiles } from "@/drizzle/schema";
import type { BusinessDoc, DocType } from "@/drizzle/schema";
import { getCurrentUser } from "@/lib/auth-kyb";
import { ensureOperationalSchema } from "@/lib/ensure-schema";
import { getProfileByUserId } from "@/lib/ownership";

/**
 * Business verification documents shown on the onboarding Documents step.
 *
 *   GET    /api/kyb/documents        — the caller's uploaded documents (metadata + file URL)
 *   POST   /api/kyb/documents        — upload one document (multipart file or JSON data URL)
 *
 * Accepted fields: type, title, file | dataUrl, fileName, mimeType.
 * Images (JPEG, PNG, WebP) and PDF files up to 3 MB are allowed.
 */

const MAX_BYTES = 3_000_000;
const ALLOWED_MIME = [
  "image/jpeg",
  "image/png",
  "image/webp",
  "application/pdf",
];

const TYPE_TO_DOC: Record<string, DocType> = {
  registration_certificate: "registration_certificate",
  tax_registration: "tax_clearance",
  owner_id: "national_id",
  operating_licence: "business_license",
  other: "other",
};

const DEFAULT_TITLES: Record<string, string> = {
  registration_certificate: "Business registration certificate",
  tax_registration: "Tax registration",
  owner_id: "Owner or director ID",
  operating_licence: "Operating licence or permit",
  other: "Other document",
};

function serialize(row: typeof businessDocuments.$inferSelect) {
  return {
    id: row.id,
    type: row.docType,
    title: row.title,
    fileName: row.fileName,
    mimeType: row.mimeType,
    sizeBytes: row.sizeBytes,
    status: row.status,
    uploadedAt: row.uploadedAt,
    url: `/api/kyb/documents/${row.id}/file`,
  };
}

export async function GET(req: NextRequest) {
  try {
    await ensureOperationalSchema();
    const user = await getCurrentUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const profile = await getProfileByUserId(user.ownerId);
    if (!profile) return NextResponse.json({ error: "Business profile not found" }, { status: 404 });

    const rows = await db
      .select()
      .from(businessDocuments)
      .where(eq(businessDocuments.businessProfileId, profile.id))
      .orderBy(desc(businessDocuments.uploadedAt));

    return NextResponse.json({ documents: rows.map(serialize) });
  } catch (err) {
    console.error("List business documents error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}

function dataUrlFrom(mimeType: string, bytes: Buffer) {
  return `data:${mimeType};base64,${bytes.toString("base64")}`;
}

export async function POST(req: NextRequest) {
  try {
    await ensureOperationalSchema();
    const user = await getCurrentUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const profile = await getProfileByUserId(user.ownerId);
    if (!profile) return NextResponse.json({ error: "Business profile not found" }, { status: 404 });

    let type = "";
    let title = "";
    let fileName = "";
    let mimeType = "";
    let bytes: Buffer | null = null;

    const contentType = req.headers.get("content-type") ?? "";
    if (contentType.includes("multipart/form-data")) {
      const form = await req.formData();
      type = String(form.get("type") ?? "").trim();
      title = String(form.get("title") ?? "").trim();
      const file = form.get("file");
      if (!file || typeof file === "string") {
        return NextResponse.json({ error: "Choose a file to upload." }, { status: 400 });
      }
      fileName = (file as File).name || "document";
      mimeType = ((file as File).type || "").toLowerCase();
      bytes = Buffer.from(await (file as File).arrayBuffer());
      // Some browsers send an empty type for PDFs or images picked from disk.
      if (!mimeType) {
        const lower = fileName.toLowerCase();
        if (lower.endsWith(".pdf")) mimeType = "application/pdf";
        else if (lower.endsWith(".png")) mimeType = "image/png";
        else if (lower.endsWith(".webp")) mimeType = "image/webp";
        else mimeType = "image/jpeg";
      }
    } else {
      const body = await req.json().catch(() => null);
      type = String(body?.type ?? "").trim();
      title = String(body?.title ?? "").trim();
      fileName = String(body?.fileName ?? "document").trim();
      mimeType = String(body?.mimeType ?? "").toLowerCase();
      const dataUrl = typeof body?.dataUrl === "string" ? body.dataUrl : "";
      const match = /^data:([^;]+);base64,(.+)$/.exec(dataUrl);
      if (!match) {
        return NextResponse.json({ error: "Send the file as multipart form data or a base64 data URL." }, { status: 400 });
      }
      mimeType = (match[1] || mimeType).toLowerCase();
      bytes = Buffer.from(match[2], "base64");
    }

    if (!type || !TYPE_TO_DOC[type]) {
      return NextResponse.json({ error: "Unknown document type." }, { status: 400 });
    }
    if (!ALLOWED_MIME.includes(mimeType)) {
      return NextResponse.json({ error: "Upload a PDF, JPEG, PNG or WebP file." }, { status: 400 });
    }
    if (!bytes || bytes.length === 0) {
      return NextResponse.json({ error: "The selected file is empty." }, { status: 400 });
    }
    if (bytes.length > MAX_BYTES) {
      return NextResponse.json({ error: "The file is too large. Use a file under 3 MB." }, { status: 400 });
    }

    const safeTitle = (title || DEFAULT_TITLES[type] || "Document").slice(0, 255);
    const [created] = await db
      .insert(businessDocuments)
      .values({
        businessProfileId: profile.id,
        docType: type,
        title: safeTitle,
        fileName: fileName.slice(0, 255) || null,
        mimeType,
        sizeBytes: bytes.length,
        dataUrl: dataUrlFrom(mimeType, bytes),
        status: "pending",
      })
      .returning();

    // Keep the profile's lightweight document checklist in step for dashboards.
    const existing = (profile.documents ?? []) as BusinessDoc[];
    const nextDocs: BusinessDoc[] = [
      ...existing.filter((doc) => doc.type !== TYPE_TO_DOC[type]),
      {
        id: String(created.id),
        type: TYPE_TO_DOC[type],
        title: safeTitle,
        status: "pending",
        uploadedAt: created.uploadedAt.toISOString(),
      },
    ];
    await db
      .update(businessProfiles)
      .set({ documents: nextDocs, updatedAt: new Date() })
      .where(eq(businessProfiles.id, profile.id));

    return NextResponse.json(serialize(created), { status: 201 });
  } catch (err) {
    console.error("Upload business document error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}

/** Removes all uploaded copies of a document type (replaced by the newest upload). */
export async function DELETE(req: NextRequest) {
  try {
    await ensureOperationalSchema();
    const user = await getCurrentUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const profile = await getProfileByUserId(user.ownerId);
    if (!profile) return NextResponse.json({ error: "Business profile not found" }, { status: 404 });

    const id = Number(new URL(req.url).searchParams.get("id") ?? "");
    if (!Number.isInteger(id) || id <= 0) {
      return NextResponse.json({ error: "id query param required" }, { status: 400 });
    }

    const [deleted] = await db
      .delete(businessDocuments)
      .where(
        and(
          eq(businessDocuments.id, id),
          eq(businessDocuments.businessProfileId, profile.id),
        ),
      )
      .returning();
    if (!deleted) return NextResponse.json({ error: "Not found" }, { status: 404 });

    const existing = (profile.documents ?? []) as BusinessDoc[];
    await db
      .update(businessProfiles)
      .set({
        documents: existing.filter((doc) => doc.id !== String(deleted.id)),
        updatedAt: new Date(),
      })
      .where(eq(businessProfiles.id, profile.id));

    return NextResponse.json({ success: true, id: deleted.id });
  } catch (err) {
    console.error("Delete business document error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
