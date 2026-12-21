/**
 * Sends the server's own Supabase requests straight to the gateway on the
 * private Docker network (SUPABASE_INTERNAL_URL) rather than out through
 * Cloudflare and back.
 *
 * Only the network hop changes. Clients are still created with the public
 * URL because the auth cookie name and the public/signed storage links are
 * derived from it; the internal address must never reach a browser.
 * Without SUPABASE_INTERNAL_URL, requests use the public URL.
 */
export const supabaseServerFetch: typeof fetch = (input, init) => {
  const publicUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const internalUrl = process.env.SUPABASE_INTERNAL_URL;
  if (!publicUrl || !internalUrl) return fetch(input, init);

  const isRequest = input instanceof Request;
  const target = new URL(isRequest ? input.url : input.toString());
  if (target.origin !== new URL(publicUrl).origin) return fetch(input, init);

  const rerouted = new URL(target.pathname + target.search, internalUrl);
  return isRequest
    ? fetch(new Request(rerouted, input), init)
    : fetch(rerouted.toString(), init);
};
