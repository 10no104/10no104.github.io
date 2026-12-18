// Each branch has one request form. Start the check while the guest fills it out.
window.createGuestReservation = (() => {
  const container = document.getElementById("reservationCheck");
  let widget;
  let pending;
  let failed = false;

  function finish(token) {
    failed = !token;
    pending?.(token);
  }

  window.renderReservationCheck = () => {
    try {
      widget = window.turnstile.render(container, {
        sitekey: "0x4AAAAAAG1hezfi9rQCck3x",
        action: "reservation_create",
        appearance: "interaction-only",
        size: container.clientWidth < 300 ? "compact" : "flexible",
        "response-field": false,
        "refresh-expired": "auto",
        callback: finish,
        "error-callback": () => { finish(""); return true; },
        "timeout-callback": () => finish(""),
      });
    } catch {
      finish("");
    }
  };

  function loadCheck() {
    failed = false;
    const script = document.createElement("script");
    script.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit&onload=renderReservationCheck";
    script.async = true;
    script.onerror = () => { script.remove(); finish(""); };
    document.head.append(script);
  }
  loadCheck();

  async function getToken() {
    if (widget != null) {
      const token = window.turnstile.getResponse(widget);
      if (token) return token;
    }
    if (failed && widget == null) loadCheck();
    if (failed) return "";
    return new Promise(resolve => {
      const timer = setTimeout(() => finish(""), 30000);
      pending = token => {
        clearTimeout(timer);
        pending = null;
        resolve(token);
      };
    });
  }

  return async data => {
    try {
      const token = await getToken();
      if (!token) throw new Error("verification");
      const response = await fetch(ReservationAPI.url + "/functions/v1/reservation-create", {
        method: "POST",
        headers: { apikey: ReservationAPI.apikey, "Content-Type": "application/json" },
        body: JSON.stringify({ data, token }),
        signal: AbortSignal.timeout(26000),
      });
      const result = await response.json();
      if (result?.duplicate) throw new Error("duplicate");
      if (!response.ok || result?.error || !result?.saved) throw new Error(result?.error || "unknown");
      return result;
    } catch (error) {
      if (!["verification", "booking_limit"].includes(error.message)) {
        window.ehwaReportError?.("reservation-guest", error);
      }
      throw error;
    } finally {
      // Turnstile tokens are single use, including a failed booking attempt.
      if (widget != null) {
        failed = false;
        try {
          window.turnstile.reset(widget);
        } catch {
          // A reset failure must not make an already saved booking look unsuccessful.
          widget = null;
          failed = true;
        }
      }
    }
  };
})();
