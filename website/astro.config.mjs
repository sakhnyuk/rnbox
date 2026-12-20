import { defineConfig } from "astro/config";
import react from "@astrojs/react";
import starlight from "@astrojs/starlight";

const group = (label, pages) => ({
  label,
  items: pages.map((page) => ({ slug: page ? "docs/" + page : "docs" })),
});

export default defineConfig({
  site: "https://rnbox.sakhnyukmikhail.workers.dev",
  integrations: [
    react(),
    starlight({
      title: "RNBox",
      social: [{ icon: "github", label: "GitHub", href: "https://github.com/sakhnyuk/rnbox" }],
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
