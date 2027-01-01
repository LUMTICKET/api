import { eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { businessProfiles } from "@/drizzle/schema";
import { merchantSettingsView } from "@/lib/merchant";

/** One gate for paying the publishing fee and for publishing: verified, active, merchant key accepted. */
export async function publishBlockers(profile: { id: number; isVerified: boolean; accountStatus: string }): Promise<string[]> {
  const merchant = await merchantSettingsView(profile.id);
  const issues: string[] = [];
  if (!profile.isVerified) issues.push("Your business must be verified before you can pay the publishing fee or publish.");
  if (profile.accountStatus !== "active") issues.push("This business account is not active.");
  if (!merchant.ownAccountReady || !merchant.verifiedAt) {
    issues.push("Save your PayChangu secret key in Settings before paying the publishing fee or publishing.");
  }
  return issues;
}

/** Only verified, active businesses may keep selling what they published. */
export async function sellerIsAllowed(businessProfileId: number): Promise<boolean> {
  const [seller] = await db.select().from(businessProfiles).where(eq(businessProfiles.id, businessProfileId)).limit(1);
  return Boolean(seller?.isVerified && seller.accountStatus === "active");
}
