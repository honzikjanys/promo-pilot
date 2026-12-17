import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  allowedDevOrigins: ["127.0.0.1"],
  distDir: process.env.PROMOPILOT_SMOKE_TEST === "1" ? ".next-smoke" : ".next",
};

export default nextConfig;