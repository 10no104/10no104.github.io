const hosts = new Set((Deno.env.get("TURNSTILE_HOSTNAMES") ?? "").split(",")
  .map(value => value.trim()).filter(value => ["www.ehwa.ca", "ehwa.ca"].includes(value)));
const secret = Deno.env.get("TURNSTILE_SECRET");
const url = Deno.env.get("SUPABASE_URL");
const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");

Deno.serve(async (req: Request) => {
  const origin = req.headers.get("origin") ?? "";
  const host = [...hosts].find(h => origin === "https://" + h);
  if (!host) return new Response(null, { status: 403 });
  const headers = {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "apikey, content-type",
    "Cache-Control": "no-store",
    "Vary": "Origin",
  };
  const reply = (data: unknown, status = 200) => Response.json(data, { status, headers });
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers });
  if (req.method !== "POST") return reply({ error: "method" }, 405);
  if (!secret || !key || !url) return reply({ error: "verification_unavailable" }, 503);
  if (Number(req.headers.get("content-length")) > 32000) return reply({ error: "invalid_booking" }, 413);
  const input = await req.json().catch(() => null);
  const token = input?.token;
  if (typeof token !== "string" || !token || token.length > 2048) return reply({ error: "verification" }, 403);
  const data = input.data;
  if (!data || typeof data !== "object" || Array.isArray(data) || JSON.stringify(data).length > 20000) {
    return reply({ error: "invalid_booking" }, 400);
  }

  try {
    const check = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST", body: new URLSearchParams({ secret, response: token }),
      signal: AbortSignal.timeout(10000),
    });
    if (!check.ok) return reply({ error: "verification_unavailable" }, 503);
    const verified = await check.json();
    if (verified.success !== true || verified.action !== "reservation_create" || verified.hostname !== host) {
      return reply({ error: "verification" }, 403);
    }
  } catch {
    return reply({ error: "verification_unavailable" }, 503);
  }

  // Only this guest action is allowed. Never forward arbitrary RPC names or headers.
  const source = req.headers.get("x-forwarded-for")?.split(",").at(-1)?.trim()
    || req.headers.get("cf-connecting-ip") || "unknown";
  try {
    const result = await fetch(url + "/rest/v1/rpc/reservation_guest", {
      method: "POST",
      headers: { apikey: key, Authorization: "Bearer " + key, "Content-Type": "application/json",
        "x-booking-source": source.slice(0, 64) },
      body: JSON.stringify({ p_action: "create", p_phone: data.phone, p_data: data }),
      signal: AbortSignal.timeout(12000),
    });
    const body = await result.json();
    if (result.ok) return reply(body);
    if (["invalid_booking", "past_booking"].includes(body?.message)) {
      return reply({ error: body.message }, 400);
    }
  } catch {
    // A timeout can occur after commit. The form advises lookup before retrying.
  }
  return reply({ error: "unknown" }, 502);
});
