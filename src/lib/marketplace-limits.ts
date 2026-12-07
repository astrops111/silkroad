// Shared limits for the faceted /marketplace listing. Pure constants/helpers —
// imported by the edge proxy, the server page and the client sidebar, so keep
// it free of server-only or browser-only imports.

/**
 * Most brands a single listing request may filter on. Every distinct brand
 * combination is a cache miss that costs a full SSR render (listing + three
 * facet queries + category counts). Crawler waves on 2026-09-22 and
 * 2026-11-17 enumerated 4–8-brand combinations from thousands of IPs and took
 * the app down; real shoppers pick one to three. The proxy refuses requests
 * over the cap, and the sidebar stops offering a fourth checkbox.
 */
export const MAX_MARKETPLACE_BRANDS = 3;

/**
 * Largest page size a signed-out visitor may load (the listing's default).
 * Anonymous visitors see the first page of any listing; going deeper — a
 * later page or a bigger page size — requires an account. Crawler waves
 * (2026-12-03..06, ~1,000 residential-proxy IPs/hour) walked `?page=` across
 * every filter combination; each request was an uncached render. The proxy
 * turns those into a cheap login redirect instead.
 */
export const MARKETPLACE_ANON_MAX_LIMIT = 50;

/**
 * True when a /marketplace query asks for more than a signed-out visitor's
 * first page: `page` ≥ 2 (parsed the way the listing page parses it) or a
 * page size above {@link MARKETPLACE_ANON_MAX_LIMIT}.
 */
export function needsAccountForListing(searchParams: URLSearchParams): boolean {
  const page = Math.floor(Number(searchParams.get("page")));
  if (Number.isFinite(page) && page > 1) return true;
  const limit = Number(searchParams.get("limit"));
  return Number.isFinite(limit) && limit > MARKETPLACE_ANON_MAX_LIMIT;
}

/** Split a raw `?brand=` value into its non-empty entries (order preserved). */
export function parseBrandParam(raw: string | null | undefined): string[] {
  return raw ? raw.split(",").filter(Boolean) : [];
}

/**
 * Canonical brand list for querying: de-duplicated and sorted, so
 * `?brand=B,A` and `?brand=A,B,A` hit the same cache entry, capped as a
 * defence in depth behind the proxy check.
 */
export function normalizeBrands(raw: string | null | undefined): string[] | undefined {
  const unique = Array.from(new Set(parseBrandParam(raw))).sort();
  if (unique.length === 0) return undefined;
  return unique.slice(0, MAX_MARKETPLACE_BRANDS);
}
