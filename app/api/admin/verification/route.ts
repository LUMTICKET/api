import { NextRequest, NextResponse } from "next/server";
import { eq, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { businessDocuments, businessProfiles, kycReviews } from "@/drizzle/schema";
import { createPlatformAudit, getPlatformUser } from "@/lib/admin";
import { ensureOperationalSchema } from "@/lib/ensure-schema";
import { parseId } from "@/lib/ownership";
import { providerTypeLabel, serviceLabel } from "@/lib/admin-labels";

const decisions = ["approve", "request_changes", "reject"] as const;

interface DocumentRow {
  id: number;
  title: string;
  docType: string;
  status: string;
  uploadedAt?: string | Date;
}

/**
 * Provider verification (admin Provider verification screen).
 * GET  /api/admin/verification — providers waiting for a decision, newest first,
 *      each with their uploaded documents.
 * POST /api/admin/verification — { businessProfileId, decision, note? }:
 *      approve marks the business verified, request_changes reopens the review,
 *      reject marks the documents rejected. The note is stored with the review.
 */
export async function GET(req: NextRequest) {
  try {
    await ensureOperationalSchema();
    const user = await getPlatformUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const rows = await db.execute<{
      business_profile_id: number;
      business_name: string;
      type: string;
      country: string | null;
      email: string | null;
      phone: string | null;
      is_verified: boolean;
      business_type_name: string | null;
      review_id: number | null;
      review_status: string | null;
      risk_tier: string | null;
      submitted_at: string | Date | null;
      note: string | null;
      documents: DocumentRow[] | null;
      profile_documents: DocumentRow[] | null;
    }>(sql`
      SELECT bp."id" AS business_profile_id, bp."business_name", bp."type", bp."country",
        bp."email", bp."phone", bp."is_verified",
        COALESCE(bt."name", wt."name") AS business_type_name,
        kr."id" AS review_id, kr."status" AS review_status, kr."risk_tier", kr."submitted_at", kr."note",
        (SELECT json_agg(json_build_object(
            'id', d."id", 'title', d."title", 'docType', d."doc_type",
            'status', d."status", 'uploadedAt', d."uploaded_at"))
          FROM "business_documents" d WHERE d."business_profile_id" = bp."id") AS documents,
        bp."documents" AS profile_documents
      FROM "business_profiles" bp
      LEFT JOIN "users" u ON u."id" = bp."user_id"
      LEFT JOIN "business_types" bt ON bt."id" = bp."business_type_id"
      LEFT JOIN "business_types" wt ON wt."id" = u."business_type_id"
      LEFT JOIN "kyc_reviews" kr ON kr."business_profile_id" = bp."id"
      WHERE bp."is_verified" = false OR kr."status" IN ('pending', 're-verification')
      ORDER BY COALESCE(kr."submitted_at", bp."created_at") ASC
      LIMIT 100
    `);

    return NextResponse.json({
      queue: rows.map((r) => {
        const docs = r.documents?.length ? r.documents : (r.profile_documents ?? []);
        return {
          businessProfileId: r.business_profile_id,
          businessName: r.business_name,
          type: providerTypeLabel(r.type),
          services: serviceLabel(r.business_type_name),
          country: r.country ?? "",
          email: r.email ?? "",
          phone: r.phone ?? "",
          riskTier: r.risk_tier ?? "low",
          reviewStatus: r.review_status ?? "pending",
          submittedAt: r.submitted_at,
          note: r.note ?? "",
          documents: docs.map((d) => ({
            id: d.id,
            title: d.title,
            docType: d.docType,
            status: d.status,
          })),
        };
      }),
    });
  } catch (err) {
    console.error("List verification queue error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    await ensureOperationalSchema();
    const user = await getPlatformUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const body = await req.json();
    const businessProfileId = parseId(String(body.businessProfileId ?? ""));
    if (!businessProfileId) {
      return NextResponse.json({ error: "businessProfileId is required" }, { status: 400 });
    }
    const decision = body.decision;
    if (!decisions.includes(decision)) {
      return NextResponse.json({ error: "decision must be approve, request_changes or reject" }, { status: 400 });
    }
    const note = body.note !== undefined && body.note !== null ? String(body.note).trim() || null : null;

    const [profile] = await db
      .select()
      .from(businessProfiles)
      .where(eq(businessProfiles.id, businessProfileId))
      .limit(1);
    if (!profile) return NextResponse.json({ error: "Provider not found" }, { status: 404 });

    const nextStatus =
      decision === "approve" ? "approved" : decision === "reject" ? "rejected" : "re-verification";

    const [existing] = await db
      .select()
      .from(kycReviews)
      .where(eq(kycReviews.businessProfileId, businessProfileId))
      .limit(1);

    let review;
    if (existing) {
      [review] = await db
        .update(kycReviews)
        .set({ status: nextStatus, reviewerId: user.id, note, decidedAt: new Date(), updatedAt: new Date() })
        .where(eq(kycReviews.id, existing.id))
        .returning();
    } else {
      [review] = await db
        .insert(kycReviews)
        .values({
          businessProfileId,
          status: nextStatus,
          reviewerId: user.id,
          note,
          decidedAt: new Date(),
        })
        .returning();
    }

    if (decision === "approve") {
      await db
        .update(businessProfiles)
        .set({ isVerified: true, updatedAt: new Date() })
        .where(eq(businessProfiles.id, businessProfileId));
      await db
        .update(businessDocuments)
        .set({ status: "approved", updatedAt: new Date() })
        .where(eq(businessDocuments.businessProfileId, businessProfileId));
    } else if (decision === "reject") {
      await db
        .update(businessProfiles)
        .set({ isVerified: false, updatedAt: new Date() })
        .where(eq(businessProfiles.id, businessProfileId));
      await db
        .update(businessDocuments)
        .set({ status: "rejected", updatedAt: new Date() })
        .where(eq(businessDocuments.businessProfileId, businessProfileId));
    } else {
      await db
        .update(businessProfiles)
        .set({ isVerified: false, updatedAt: new Date() })
        .where(eq(businessProfiles.id, businessProfileId));
    }

    const action =
      decision === "approve"
        ? "Approved KYC"
        : decision === "reject"
          ? "Rejected KYC"
          : "Requested provider changes";
    await createPlatformAudit(user.email ?? `user-${user.id}`, action, `business-profile/${businessProfileId}`);

    return NextResponse.json({ review, decision, businessProfileId });
  } catch (err) {
    console.error("Decide verification error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
