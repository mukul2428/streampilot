import type { NextConfig } from 'next';

const config: NextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  images: {
    // The BFF already returns artwork sized for the device (the aggregation layer),
    // so the Next.js image optimizer would only resize it a second time.
    unoptimized: true,
  },
};

export default config;
