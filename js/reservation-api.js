// Shared by guest pages, King and both Queen dashboards.
window.ReservationAPI = (()=> {
  "use strict";

  const url = "https://pzhzdjsjfdzbzkhnaxmc.supabase.co";
  const apikey = "sb_publishable_3Ox2JIQXVLwusT-xzIMJ4g_YXTR5q8e";

  async function rpc(name, args, token, ref) {
    try {
      return await request(name, args, token, ref);
    } catch (error) {
      window.ehwaReportError?.(`reservation-${name}`, error);
      throw error;
    }
  }

  async function request(name, args, token, ref) {
    const headers = { apikey, "Content-Type": "application/json" };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (ref) headers["x-king-ref-session"] = ref;
    const response = await fetch(`${url}/rest/v1/rpc/reservation_${name}`, {
      method: "POST", headers, body: JSON.stringify(args), cache: "no-store",
      signal: AbortSignal.timeout(20000)
    });
    // A revision check with no changes can be an empty PostgREST response.
    const body = await response.text();
    const data = body ? JSON.parse(body) : null;
    if (!response.ok || data?.error || data?.duplicate) {
      const reason = data?.duplicate ? "duplicate" : data?.error || data?.message;
      const error = new Error(reason || "Request failed");
      error.status = response.status;
      error.denied = response.status === 401 || response.status === 403;
      throw error;
    }
    if (data == null && name !== "dashboard") throw new Error("Missing response");
    return data;
  }

  function guest(action, phone, data = {}) {
    return rpc("guest", { p_action: action, p_phone: phone, p_data: data });
  }

  function guestError(error) {
    switch (error.message) {
      case "past_booking": return "Please choose a future reservation time (Toronto local time).";
      case "changed": return "This reservation has changed. Search again to see the latest details.";
      case "duplicate": return "We already have this reservation. Use View or Edit Reservation to check your booking.";
      case "invalid_booking": return "Please check the date, time, number of guests, name and phone number.";
      case "rate_limit": return "Too many requests. Please wait a minute and try again.";
      case "booking_limit": return "Please check your existing reservations or wait 10 minutes before making another request.";
      case "verification_required": return "Please reload this page to use the updated reservation form.";
      case "verification":
      case "verification_unavailable": return "We couldn’t verify your browser. Please try again or call the restaurant to book.";
      case "check_details": return "Your reservation is unchanged. Please check the group size and remove promotional text or extra links, or call the restaurant.";
      default: return "We couldn't verify your request. Check your connection and look up your reservation before trying again.";
    }
  }

  function escapeHtml(value) {
    return String(value ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
  }

  function staff(branch, action, data, token) {
    if (!token) throw new Error("Login required");
    return rpc("staff", { p_branch: branch, p_action: action, p_data: data }, token);
  }

  // Use one cache per dashboard session. Every poll rechecks authorization,
  // including requests where the branch revision hasn't changed.
  function dashboard(branch) {
    let cache;
    let generation = 0;
    return {
      clear() { cache = undefined; generation++; },
      async read(token, ref) {
        if (!token && !ref) throw new Error("Login required");
        const start = generation;
        const result = await rpc("dashboard", { p_branch: branch, p_revision: cache?.revision ?? null }, token, ref);
        if (start !== generation) throw new Error("Session changed");
        if (result && (!cache || result.revision >= cache.revision)) {
          cache = {
            ...result,
            rows: result.rows.concat(result.review ?? []).map(item => ({ ...item, key: item.id, smsBranch: item.branch }))
          };
        }
        return cache;
      }
    };
  }

  function watch(client, branches, refresh) {
    if (!client?.channel) return () => {};
    let timer;
    function changed() {
      clearTimeout(timer);
      timer = setTimeout(refresh, 200);
    }
    const channels = branches.map(branch => client.channel(`reservations:${branch}`, { config: { private: true } })
      .on("broadcast", { event: "changed" }, changed)
      .subscribe(status => { if (status === "SUBSCRIBED") changed(); }));
    return () => {
      clearTimeout(timer);
      channels.forEach(channel => { void client.removeChannel(channel); });
    };
  }

  return { url, apikey, guest, guestError, escapeHtml, dashboard, staff, watch };
})();
