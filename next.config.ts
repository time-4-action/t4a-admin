import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  output: "standalone",
  // No page uses next/image (pictures are plain <img>), so the picture service stays off.
  images: { unoptimized: true },
};

export default nextConfig;
