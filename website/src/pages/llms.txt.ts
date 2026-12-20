import { getCollection } from "astro:content";
export async function GET() {
  const pages = (await getCollection("docs")).sort((a, b) =>
    a.id.localeCompare(b.id),
  );
  return new Response(
    [
      "# RNBox",
      "",
      "> Inspect and test a running React Native app. Check live capabilities before acting. Use synthetic data only with explicit consent.",
      "",
      "## Documentation",
      "",
      ...pages.map(
        ({ id, data }) =>
          `- [${data.title}](${id === "docs" ? "/docs/overview" : "/" + id}.md): ${data.description}`,
      ),
      "",
    ].join("\n"),
  );
}
