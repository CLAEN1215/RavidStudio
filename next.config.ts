import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  serverExternalPackages: ["sharp", "playwright-core"],
  // Pin the workspace root so a stray lockfile in a parent folder isn't picked up
  turbopack: { root: __dirname },
};

export default nextConfig;
