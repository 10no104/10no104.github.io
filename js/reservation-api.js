// Shared by guest pages, King and both Queen dashboards.
window.ReservationAPI = (()=> {
  "use strict";

  const url = "https://pzhzdjsjfdzbzkhnaxmc.supabase.co";
  const apikey = "sb_publishable_3Ox2JIQXVLwusT-xzIMJ4g_YXTR5q8e";

  async function rpc(name, args, token, ref, viewToken) {
    try {
      return await request(name, args, token, ref, viewToken);
    } catch (error) {
      window.ehwaReportError?.(`reservation-${name}`, error);
      throw error;
    }
  }

  async function request(name, args, token, ref, viewToken) {
    const headers = { apikey, "Content-Type": "application/json" };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (ref) headers["x-king-ref-session"] = ref;
    if (viewToken) headers["x-king-view-session"] = viewToken;
    const response = await fetch(`${url}/rest/v1/rpc/reservation_${name}`, {
      method: "POST", headers, body: JSON.stringify(args), cache: "no-store",
      signal: AbortSignal.timeout(20000)
    });
    // A revision check with no changes can be an empty PostgREST response.
    const body = await response.text();
    let data = null;
    try { if (body) data = JSON.parse(body); }
    catch (error) {
      // A gateway may return an HTML error page. Preserve its status so
      // staff can renew a rejected session and distinguish a server outage.
      if (response.ok) throw error;
    }
    if (!response.ok || data?.error || data?.duplicate) {
      const reason = data?.duplicate ? "duplicate" : data?.error || data?.message;
      const error = new Error(reason || "Request failed");
      error.status = response.status;
      error.code = data?.code;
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

  const safetyCheckMs = 30000;

  // Keep the snapshot in this session only. A compact response cannot satisfy
  // a first visit to Trash, even when its revision is still current.
  // Each dashboard reports only the final result after its own recovery.
  function dashboard(branch) {
    let cache;
    let generation = 0;
    let invalidation = 0;
    let checkedAt = 0;
    let supportsCompact = true;
    return {
      clear() { cache = undefined; checkedAt = 0; generation++; },
      invalidate() { invalidation++; checkedAt = 0; },
      hasHistory() { return Boolean(cache?.full); },
      recentlyChecked() { return checkedAt > 0 && Date.now() - checkedAt < safetyCheckMs; },
      async read(token, ref, full = true, viewToken = null) {
        if (!token && !ref && !viewToken) throw new Error("Login required");
        const start = generation;
        const changes = invalidation;
        const started = Date.now();
        checkedAt = 0;
        const args = { p_branch: branch, p_revision: cache?.revision ?? null };
        let result;
        if (!full && supportsCompact) {
          try {
            result = await request("dashboard", { ...args, p_include_history: false }, token, ref, viewToken);
          } catch (error) {
            // Allow the existing full RPC during a schema-cache refresh or rollback.
            if (error.code !== "PGRST202" || start !== generation) throw error;
            supportsCompact = false;
          }
        }
        if (full || !supportsCompact) {
          full = true;
          if (!cache?.full) args.p_revision = null;
          result = await request("dashboard", args, token, ref, viewToken);
        }
        if (start !== generation) throw new Error("Session changed");
        if (result && (!cache || result.revision > cache.revision ||
            (result.revision === cache.revision && full && !cache.full))) {
          cache = {
            ...result, full,
            expiryCheckAt: result.expiryDelayMs === null ? Infinity : started + (result.expiryDelayMs ?? 0),
            rows: result.rows.concat(result.review ?? []).map(item => ({ ...item, key: item.id, smsBranch: item.branch }))
          };
        }
        if (!cache || (full && !cache.full)) throw new Error("Incomplete reservation snapshot");
        if (changes === invalidation) checkedAt = started;
        return cache;
      }
    };
  }

  function watch(client, branches, refresh) {
    if (!client?.channel) return null;
    const live = new Set();
    let timer;
    let stopped = false;
    function changed() {
      if (stopped) return;
      clearTimeout(timer);
      timer = setTimeout(refresh, 200);
    }
    const channels = branches.map(branch => client.channel(`reservations:${branch}`, { config: { private: true } })
      .on("broadcast", { event: "changed" }, changed)
      .subscribe(status => {
        if (status === "SUBSCRIBED") {
          live.add(branch);
          changed();
        } else if (live.delete(branch)) {
          changed();
        }
      }));
    const stop = () => {
      stopped = true;
      clearTimeout(timer);
      channels.forEach(channel => { void client.removeChannel(channel); });
    };
    stop.connected = () => !stopped && live.size === branches.length && client.realtime?.isConnected?.() === true;
    return stop;
  }

  return { url, apikey, guest, guestError, escapeHtml, dashboard, staff, watch, safetyCheckMs };
})();
