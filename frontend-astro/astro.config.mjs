import { defineConfig, passthroughImageService } from "astro/config";
import react from "@astrojs/react";
import vercel from "@astrojs/vercel";
import tailwindcss from "@tailwindcss/vite";

if (
  process.env.VERCEL_ENV === "production" &&
  (process.env.ADMIN_GATEWAY_SECRET || "").length < 32
) {
  throw new Error("Production requires ADMIN_GATEWAY_SECRET shared with the admin gateway.");
}

export default defineConfig({
  output: "server",
  // Event artwork is about 2 MB each. Vercel's own service makes the thumbnails, outside our server.
  adapter: vercel({
    imagesConfig: {
      sizes: [640],
      qualities: [75],
      domains: [],
      localPatterns: [{ pathname: "^/media/live/events/.*$", search: "" }],
      formats: ["image/webp"],
      minimumCacheTTL: 2_678_400,
    },
  }),
  // Astro's public endpoint would decode images inside our server
  // with native codecs (GHSA-26w7-cxv4-gfx2). Passthrough removes the decoder.
  image: { service: passthroughImageService() },
  integrations: [react()],
  vite: {
    plugins: [tailwindcss()],
  },
});
