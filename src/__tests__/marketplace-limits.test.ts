import { describe, it, expect } from "vitest";
import {
  MARKETPLACE_ANON_MAX_LIMIT,
  needsAccountForListing,
} from "@/lib/marketplace-limits";

const q = (s: string) => new URLSearchParams(s);

describe("needsAccountForListing", () => {
  it("lets the first page through", () => {
    expect(needsAccountForListing(q(""))).toBe(false);
    expect(needsAccountForListing(q("category=beauty&brand=COSRX"))).toBe(false);
    expect(needsAccountForListing(q("page=1"))).toBe(false);
    expect(needsAccountForListing(q(`limit=${MARKETPLACE_ANON_MAX_LIMIT}`))).toBe(false);
    expect(needsAccountForListing(q("limit=20"))).toBe(false);
  });

  it("gates later pages, parsed like the listing page parses them", () => {
    expect(needsAccountForListing(q("page=2"))).toBe(true);
    expect(needsAccountForListing(q("brand=COSRX%2CBELIF&page=3&region=kenya"))).toBe(true);
    expect(needsAccountForListing(q("page=2.9"))).toBe(true);
  });

  it("treats junk or non-positive pages as page 1", () => {
    expect(needsAccountForListing(q("page=abc"))).toBe(false);
    expect(needsAccountForListing(q("page=0"))).toBe(false);
    expect(needsAccountForListing(q("page=-4"))).toBe(false);
  });

  it("gates page sizes above the anonymous maximum", () => {
    expect(needsAccountForListing(q("limit=100"))).toBe(true);
    expect(needsAccountForListing(q("limit=200"))).toBe(true);
  });
});
