import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Draws the emailed ticket image: a native module, plus the fonts it renders text with.
  serverExternalPackages: ["@resvg/resvg-js"],
  outputFileTracingIncludes: {
    "/api/**": ["./lib/fonts/**"],
  },
};

export default nextConfig;
