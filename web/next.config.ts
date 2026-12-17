import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  output: "standalone",
  // Attached files (up to 10 MB, lib/uploads.ts) pass through proxy.ts on their way to /api/uploads.
  experimental: { proxyClientMaxBodySize: "12mb" },
};

export default nextConfig;
