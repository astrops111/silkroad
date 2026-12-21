import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createServerClient } from "@supabase/ssr";
import { supabaseServerFetch } from "@/lib/supabase/internal-fetch";

const PUBLIC = "https://api.example.test";
const INTERNAL = "http://gw:8000";

describe("supabaseServerFetch", () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    fetchMock.mockReset();
    fetchMock.mockImplementation(async () => new Response("[]", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", PUBLIC);
    vi.stubEnv("SUPABASE_INTERNAL_URL", INTERNAL);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("reroutes to the gateway and keeps path, query and init", async () => {
    const init = { method: "POST", body: "{}" };
    await supabaseServerFetch(`${PUBLIC}/rest/v1/orders?select=id&id=eq.1`, init);
    expect(fetchMock).toHaveBeenCalledWith(
      `${INTERNAL}/rest/v1/orders?select=id&id=eq.1`,
      init
    );
  });

  it("uses the public URL when no internal address is set", async () => {
    vi.stubEnv("SUPABASE_INTERNAL_URL", "");
    await supabaseServerFetch(`${PUBLIC}/rest/v1/orders`);
    expect(fetchMock).toHaveBeenCalledWith(`${PUBLIC}/rest/v1/orders`, undefined);
  });

  it("leaves other hosts alone", async () => {
    await supabaseServerFetch("https://other.test/x");
    expect(fetchMock).toHaveBeenCalledWith("https://other.test/x", undefined);
  });

  it("keeps storage links public while the client queries internally", async () => {
    const client = createServerClient(PUBLIC, "anon", {
      global: { fetch: supabaseServerFetch },
      cookies: { getAll: () => [], setAll: () => {} },
    });
    await client.from("products").select("id");
    expect(String(fetchMock.mock.calls[0][0])).toMatch(/^http:\/\/gw:8000\/rest\/v1\/products/);

    fetchMock.mockImplementation(async () =>
      Response.json({ signedURL: "/object/sign/pod/a.jpg?token=t" })
    );
    const signed = await client.storage.from("pod").createSignedUrl("a.jpg", 60);
    expect(signed.data?.signedUrl.startsWith(`${PUBLIC}/storage/v1/`)).toBe(true);
    expect(
      client.storage.from("pod").getPublicUrl("a.jpg").data.publicUrl.startsWith(PUBLIC)
    ).toBe(true);
  });
});
