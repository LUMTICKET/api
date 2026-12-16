import type { Metadata } from "next";
import CheckoutView from "@/components/CheckoutView";

export const metadata: Metadata = { title: "Checkout" };

export default async function CheckoutPage({ params }: { params: Promise<{ key: string }> }) {
  const { key } = await params;
  return <CheckoutView listingKey={decodeURIComponent(key)} />;
}
