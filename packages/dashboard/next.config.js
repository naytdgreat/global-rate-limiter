/** @type {import('next').NextConfig} */
const nextConfig = {
  // Use custom server.js with Socket.io integration
  // So we disable the standalone output and run next as a library
  reactStrictMode: true,
};

module.exports = nextConfig;
