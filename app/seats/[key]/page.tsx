import type { Metadata } from "next";
import SeatsView from "@/components/SeatsView";

export const metadata: Metadata = { title: "Select seat" };

export default async function SeatsPage({ params }: { params: Promise<{ key: string }> }) {
  const { key } = await params;
  return <SeatsView listingKey={decodeURIComponent(key)} />;
}