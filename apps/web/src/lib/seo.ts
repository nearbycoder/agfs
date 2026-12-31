export const SITE_NAME = "AGFS";
export const SITE_TITLE = "AGFS | AgentFilesystem";
export const SITE_URL = "https://agfs.dev";
export const DEFAULT_DESCRIPTION = "Private Cloudflare-native file storage for humans and AI agents. Store screenshots, logs, and artifacts, browse them in the web app, automate with the CLI, and share expiring previews.";
export const DEFAULT_OG_IMAGE = `${SITE_URL}/og-card.svg`;
export const DEFAULT_OG_IMAGE_ALT = "AGFS social card with the folder terminal icon, title, subtitle, and a short product description.";
export const INDEX_ROBOTS = "index, follow, max-image-preview:large, max-snippet:-1, max-video-preview:-1";
export const NOINDEX_ROBOTS = "noindex, nofollow, noarchive, nosnippet";

type SeoOptions = { title: string; description?: string; path?: string; robots?: string; image?: string; imageAlt?: string; ogType?: "article" | "website" };
export const pageTitle = (section: string) => `${section} | AGFS`;
export const buildCanonicalUrl = (path = "/") => new URL(path, SITE_URL).toString();
export const buildStructuredDataMeta = (structuredData: Record<string, unknown>) => [{ "script:ld+json": structuredData }];
/** The pages that are counted. The workspace, sign-in and share links never are. */
export const isCountedPage = (pathname: string) => pathname === "/" || pathname === "/cli";
/** Counts visits with bloodhog, on agfs.dev only: a copy of AGFS elsewhere sends nothing. */
export const statsScript = `/^(www\\.)?agfs\\.dev$/.test(location.hostname)&&(async u=>{try{await fetch(u,{referrerPolicy:"no-referrer"});await import(u)}catch{}})("https://app.bloodhog.com/t.js?k=bhp_M0yW-AtzOfmZMx2rxpjcEUQsOMt4wr0GWmTNaZZZ_js")`;
export const siteHeadLinks = [
  { rel: "icon", href: "/favicon.svg", type: "image/svg+xml" },
  { rel: "manifest", href: "/site.webmanifest" },
  { rel: "sitemap", href: "/sitemap.xml", type: "application/xml" },
];

export function buildSeoHead(o: SeoOptions) {
  const description = o.description ?? DEFAULT_DESCRIPTION, canonical = o.path ? buildCanonicalUrl(o.path) : undefined;
  const image = o.image ?? DEFAULT_OG_IMAGE, imageAlt = o.imageAlt ?? DEFAULT_OG_IMAGE_ALT;
  return {
    meta: [
      { title: o.title }, { name: "description", content: description }, { name: "robots", content: o.robots ?? INDEX_ROBOTS },
      { name: "referrer", content: "strict-origin-when-cross-origin" }, { property: "og:site_name", content: SITE_NAME },
      { property: "og:locale", content: "en_US" }, { property: "og:type", content: o.ogType ?? "website" },
      { property: "og:title", content: o.title }, { property: "og:description", content: description },
      ...(canonical ? [{ property: "og:url", content: canonical }] : []),
      { property: "og:image", content: image }, { property: "og:image:alt", content: imageAlt },
      { property: "og:image:type", content: "image/svg+xml" }, { property: "og:image:width", content: "1200" }, { property: "og:image:height", content: "630" },
      { name: "twitter:card", content: "summary_large_image" }, { name: "twitter:title", content: o.title },
      { name: "twitter:description", content: description }, { name: "twitter:image", content: image }, { name: "twitter:image:alt", content: imageAlt },
    ],
    links: canonical ? [{ rel: "canonical", href: canonical }] : [],
  };
}
