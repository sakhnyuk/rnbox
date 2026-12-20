import { defineConfig } from "astro/config";
import react from "@astrojs/react";
import starlight from "@astrojs/starlight";

const group = (label, pages) => ({
  label,
  items: pages.map((page) => ({ slug: page ? "docs/" + page : "docs" })),
});

export default defineConfig({
  integrations: [
    react(),
    starlight({
      title: "RNBox",
      logo: { src: "./public/favicon.svg" },
      customCss: ["./src/docs.css"],
      components: { PageTitle: "./src/DocTitle.astro" },
      sidebar: [
        group("Getting started", [
          "",
          "install",
          "first-check",
          "compatibility",
        ]),
        group("Features", [
          "native",
          "react",
          "jsx",
          "actions",
          "network",
          "logs",
          "performance",
          "verify",
          "screenshots",
        ]),
        group("Reference", ["cli", "typescript", "capabilities"]),
        group("Advanced", ["sessions", "troubleshooting", "remove"]),
      ],
    }),
  ],
});
