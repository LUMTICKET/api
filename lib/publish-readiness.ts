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
