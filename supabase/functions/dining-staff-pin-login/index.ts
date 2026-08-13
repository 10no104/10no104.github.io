import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2.107.0";

const ALLOWED_ORIGINS = new Set([
  "https://www.ehwa.ca",
  "https://ehwa.ca",
]);

type PinTicket = {
  ok?: boolean;
  code?: "invalid_pin" | "rate_limited";
  retry_after_seconds?: number;
  auth_user_id?: string;
  challenge?: string;
  challenge_expires_in?: number;
};

function isAllowedOrigin(origin: string): boolean {
  if (ALLOWED_ORIGINS.has(origin)) return true;
  try {
    const url = new URL(origin);
    return (url.hostname === "localhost" || url.hostname === "127.0.0.1")
      && (url.protocol === "http:" || url.protocol === "https:");
  } catch {
    return false;
  }
}

function responseHeaders(origin: string): HeadersInit {
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Headers": "apikey, authorization, content-type, x-client-info",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Max-Age": "86400",
    "Cache-Control": "no-store",
    "Content-Type": "application/json; charset=utf-8",
    "Vary": "Origin",
  };
}

function jsonResponse(origin: string, body: unknown, status = 200, extraHeaders: HeadersInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...responseHeaders(origin), ...extraHeaders },
  });
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

function clientIp(req: Request): string {
  const forwardedParts = req.headers.get("x-forwarded-for")
    ?.split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  const forwarded = forwardedParts?.[forwardedParts.length - 1];
  return forwarded
    || req.headers.get("cf-connecting-ip")
    || req.headers.get("x-real-ip")
    || "unknown";
}

Deno.serve(async (req: Request) => {
  const origin = req.headers.get("origin") || "";
  if (!isAllowedOrigin(origin)) {
    return new Response(JSON.stringify({ ok: false, error: "Origin is not allowed" }), {
      status: 403,
      headers: { "Cache-Control": "no-store", "Content-Type": "application/json; charset=utf-8" },
    });
  }

  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: responseHeaders(origin) });
  }
  if (req.method !== "POST") {
    return jsonResponse(origin, { ok: false, error: "Method not allowed" }, 405);
  }

  try {
    const requestBody = await req.json().catch(() => ({}));
    const pin = typeof requestBody?.pin === "string" ? requestBody.pin : "";
    const userAgent = (req.headers.get("user-agent") || "").slice(0, 300);
    const fingerprint = await sha256Hex(clientIp(req));
    const supabaseUrl = Deno.env.get("SUPABASE_URL");
    const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");

    if (!supabaseUrl || !serviceRoleKey) {
      console.error("Missing Supabase server environment");
      return jsonResponse(origin, { ok: false, error: "Staff sign-in is unavailable" }, 503);
    }

    const admin = createClient(supabaseUrl, serviceRoleKey, {
      auth: {
        autoRefreshToken: false,
        persistSession: false,
        detectSessionInUrl: false,
      },
    });

    const { data: ticketData, error: ticketError } = await admin.rpc(
      "begin_dining_staff_pin_login",
      {
        p_pin: pin,
        p_client_fingerprint: fingerprint,
        p_user_agent: userAgent,
      },
    );
    if (ticketError) {
      console.error("PIN verification RPC failed", ticketError.code);
      return jsonResponse(origin, { ok: false, error: "Staff sign-in is unavailable" }, 503);
    }

    const ticket = ticketData as PinTicket;
    if (!ticket?.ok) {
      if (ticket?.code === "rate_limited") {
        const retryAfter = Math.max(1, Number(ticket.retry_after_seconds) || 60);
        return jsonResponse(
          origin,
          { ok: false, error: "Too many attempts. Try again later.", retry_after_seconds: retryAfter },
          429,
          { "Retry-After": String(retryAfter) },
        );
      }
      return jsonResponse(origin, { ok: false, error: "Invalid staff PIN" }, 401);
    }

    if (!ticket.auth_user_id || !ticket.challenge) {
      console.error("PIN verification returned an incomplete ticket");
      return jsonResponse(origin, { ok: false, error: "Staff sign-in is unavailable" }, 503);
    }

    const { data: userData, error: userError } = await admin.auth.admin.getUserById(
      ticket.auth_user_id,
    );
    const email = userData?.user?.email;
    if (userError || !email) {
      console.error("Staff Auth user lookup failed", userError?.message);
      return jsonResponse(origin, { ok: false, error: "Staff sign-in is unavailable" }, 503);
    }

    const { data: linkData, error: linkError } = await admin.auth.admin.generateLink({
      type: "magiclink",
      email,
    });
    const tokenHash = linkData?.properties?.hashed_token;
    if (linkError || !tokenHash) {
      console.error("Staff Auth token generation failed", linkError?.message);
      return jsonResponse(origin, { ok: false, error: "Staff sign-in is unavailable" }, 503);
    }

    return jsonResponse(origin, {
      ok: true,
      token_hash: tokenHash,
      token_type: "email",
      challenge: ticket.challenge,
      expires_in: ticket.challenge_expires_in || 120,
    });
  } catch (error) {
    console.error("Unhandled staff PIN sign-in error", error instanceof Error ? error.message : error);
    return jsonResponse(origin, { ok: false, error: "Staff sign-in is unavailable" }, 503);
  }
});
