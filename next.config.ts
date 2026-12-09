import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  distDir: process.env.PROMOPILOT_SMOKE_TEST === "1" ? ".next-smoke" : ".next",
};

export default nextConfig;