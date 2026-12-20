import { getCollection } from "astro:content";
import type { APIRoute } from "astro";

export async function getStaticPaths() {
  return (await getCollection("docs")).map(({ id, data, body }) => ({
    params: { page: id === "docs" ? "overview" : id.slice("docs/".length) },
    props: { markdown: "# " + data.title + "\n\n" + body?.trim() + "\n" },
  }));
}

export const GET: APIRoute = ({ props }) =>
  new Response(props.markdown, {
    headers: { "Content-Type": "text/markdown; charset=utf-8" },
  });
