import { NextRequest, NextResponse } from "next/server";
import { eq, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { businessDocuments, businessProfiles, kycReviews, users } from "@/drizzle/schema";
import { createPlatformAudit, getPlatformUser } from "@/lib/admin";
import { ensureOperationalSchema } from "@/lib/ensure-schema";
import { parseId } from "@/lib/ownership";
import { providerStatusLabel, providerTypeLabel, serviceLabel } from "@/lib/admin-labels";
import { sendVerificationChangesEmail } from "@/lib/email";

const decisions = ["approve", "request_changes", "reject"] as const;

interface DocumentRow {
  id: number;
  title: string;
  docType: string;
  status: string;
  uploadedAt?: string | Date;
  mimeType?: string;
  fileName?: string | null;
  sizeBytes?: number;
}

/* eslint-disable @typescript-eslint/no-explicit-any */


/**
 * Provider verification (admin Provider verification screen).
 * GET  /api/admin/verification — providers waiting for a decision, newest first,
 *      each with their uploaded documents.
 * GET  /api/admin/verification?id=<profileId> — one provider with the full business
 *      and owner details plus the documents that can be viewed.
 * POST /api/admin/verification — { businessProfileId, decision, note? }:
 *      approve marks the business verified, request_changes reopens the review and
 *      emails the provider (through SMTP) with the note, reject marks the documents
 *      rejected. The note is stored with the review.
 */
export async function GET(req: NextRequest) {
  try {
    await ensureOperationalSchema();
    const user = await getPlatformUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const idParam = new URL(req.url).searchParams.get("id");
    if (idParam !== null) {
      const id = parseId(idParam);
      if (!id) return NextResponse.json({ error: "id must be a valid provider id" }, { status: 400 });

      const rows = await db.execute<any>(sql`
        SELECT bp."id" AS business_profile_id, bp."business_name", bp."trading_name", bp."type",
          bp."email", bp."phone", bp."country", bp."address", bp."city", bp."website",
          bp."description", bp."category", bp."registration_number", bp."tax_id",
          bp."commission_rate", bp."is_verified", bp."account_status", bp."created_at",
          bp."payout_method", bp."payout_account_name", bp."payout_account_number",
          bp."documents" AS profile_documents,
          COALESCE(bt."name", wt."name") AS business_type_name,
          COALESCE(bp."business_type_id", u."business_type_id") AS business_type_id,
          u."name" AS owner_name, u."email" AS owner_email, u."phone" AS owner_phone,
          u."created_at" AS owner_created_at,
          kr."id" AS review_id, kr."status" AS review_status, kr."risk_tier", kr."submitted_at",
          kr."decided_at", kr."note"
        FROM "business_profiles" bp
        LEFT JOIN "users" u ON u."id" = bp."user_id"
        LEFT JOIN "business_types" bt ON bt."id" = bp."business_type_id"
        LEFT JOIN "business_types" wt ON wt."id" = u."business_type_id"
        LEFT JOIN "kyc_reviews" kr ON kr."business_profile_id" = bp."id"
        WHERE bp."id" = ${id}
        LIMIT 1
      `);
      const r = rows[0];
      if (!r) return NextResponse.json({ error: "Provider not found" }, { status: 404 });

      const fileRows = (await db.execute<any>(sql`
        SELECT d."id", d."title", d."doc_type" AS "docType", d."status", d."uploaded_at" AS "uploadedAt",
          d."mime_type" AS "mimeType", d."file_name" AS "fileName", d."size_bytes" AS "sizeBytes"
        FROM "business_documents" d
        WHERE d."business_profile_id" = ${id}
        ORDER BY d."uploaded_at" ASC
      `)) as unknown as DocumentRow[];
      const documents = fileRows.length
        ? fileRows.map((d) => ({
            id: d.id ? Number(d.id) : null,
            title: d.title,
            docType: d.docType,
            status: d.status,
            uploadedAt: d.uploadedAt,
            mimeType: d.mimeType ?? "",
            fileName: d.fileName ?? "",
            sizeBytes: Number(d.sizeBytes ?? 0),
            viewUrl: d.id ? `/api/admin/documents/${d.id}` : null,
          }))
        : ((r.profile_documents as any[]) ?? []).map((d) => ({
            id: parseId(String(d?.id ?? "")) ?? null,
            title: d?.title ?? "Document",
            docType: d?.type ?? d?.docType ?? "",
            status: d?.status ?? "pending",
            uploadedAt: d?.uploadedAt ?? null,
            mimeType: "",
            fileName: "",
            sizeBytes: 0,
            viewUrl: null,
          }));

      return NextResponse.json({
        provider: {
          businessProfileId: r.business_profile_id,
          businessName: r.business_name,
          tradingName: r.trading_name ?? "",
          type: providerTypeLabel(r.type),
          rawType: r.type,
          services: serviceLabel(r.business_type_name),
          businessTypeId: r.business_type_id ?? null,
          businessTypeName: r.business_type_name ?? "",
          email: r.email ?? "",
          phone: r.phone ?? "",
          country: r.country ?? "",
          address: r.address ?? "",
          city: r.city ?? "",
          website: r.website ?? "",
          description: r.description ?? "",
          category: r.category ?? "",
          registrationNumber: r.registration_number ?? "",
          taxId: r.tax_id ?? "",
          commissionRate: r.commission_rate === null ? null : Number(r.commission_rate),
          isVerified: Boolean(r.is_verified),
          accountStatus: r.account_status ?? "active",
          status: providerStatusLabel(Boolean(r.is_verified), r.account_status ?? "active"),
          createdAt: r.created_at,
          payoutMethod: r.payout_method ?? "",
          payoutAccountName: r.payout_account_name ?? "",
          payoutAccountNumber: r.payout_account_number ?? "",
        },
        owner: {
          name: r.owner_name ?? "",
          email: r.owner_email ?? "",
          phone: r.owner_phone ?? "",
          createdAt: r.owner_created_at,
        },
        review: {
          status: r.review_status ?? "pending",
          riskTier: r.risk_tier ?? "low",
          submittedAt: r.submitted_at,
          decidedAt: r.decided_at,
          note: r.note ?? "",
        },
        documents,
      });
    }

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

    // "Request changes" goes straight to the provider's email through the API SMTP settings.
    let emailSent = false;
    let emailTo: string | null = null;
    let emailError: string | null = null;
    if (decision === "request_changes") {
      const [owner] = await db
        .select({ email: users.email, name: users.name })
        .from(users)
        .where(eq(users.id, profile.userId))
        .limit(1);
      emailTo = (profile.email || owner?.email || "").trim() || null;
      if (!emailTo) {
        emailError = "The provider has no email address on file.";
      } else {
        try {
          await sendVerificationChangesEmail({
            to: emailTo,
            businessName: profile.businessName,
            note,
          });
          emailSent = true;
        } catch (mailErr) {
          console.error("Verification request-changes email error:", mailErr);
          emailError = "The email could not be sent. Check the SMTP settings on the API.";
        }
      }
    }

    const action =
      decision === "approve"
        ? "Approved KYC"
        : decision === "reject"
          ? "Rejected KYC"
          : "Requested provider changes";
    await createPlatformAudit(user.email ?? `user-${user.id}`, action, `business-profile/${businessProfileId}`);

    return NextResponse.json({
      review,
      decision,
      businessProfileId,
      businessName: profile.businessName,
      emailSent,
      emailTo,
      emailError,
    });
  } catch (err) {
    console.error("Decide verification error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
