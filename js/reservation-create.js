// Each branch has one request form. Start the check while the guest fills it out.
window.createGuestReservation = (() => {
  const container = document.getElementById("reservationCheck");
  let widget;
  let pending;
  let failed = false;
  let started = false;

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
    started = true;
    failed = false;
    const script = document.createElement("script");
    script.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit&onload=renderReservationCheck";
    script.async = true;
    script.onerror = () => { script.remove(); finish(""); };
    document.head.append(script);
  }
  // A visitor who only checks same-day availability or calls needs no widget.
  const details = document.getElementById("reservationDetails");
  function startOnInput() {
    if (!started) loadCheck();
  }
  details?.addEventListener("focusin", startOnInput, { once: true });
  details?.addEventListener("input", startOnInput, { once: true });
  details?.addEventListener("pointerdown", startOnInput, { once: true });

  async function getToken() {
    if (widget != null) {
      const token = window.turnstile.getResponse(widget);
      if (token) return token;
    }
    if (!started || (failed && widget == null)) loadCheck();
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

  function askAboutUpcoming(exact) {
    const dialog = document.getElementById("upcomingDialog");
    document.getElementById("upcomingTitle").textContent = exact
      ? "This request already exists" : "Another reservation?";
    document.getElementById("upcomingInfo").textContent = exact
      ? "We already have this reservation. You can review it or go back to change your request."
      : "There’s an upcoming reservation under this name and phone number. Your new request hasn’t been saved yet.";
    document.getElementById("continueBooking").hidden = exact;
    dialog.returnValue = "";
    return new Promise(resolve => {
      dialog.addEventListener("close", () => resolve(!exact && dialog.returnValue === "continue"), { once: true });
      dialog.showModal();
    });
  }

  async function submit(data) {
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
      if (!response.ok || result?.error || !(result?.saved || result?.upcoming || result?.duplicate)) {
        throw new Error(result?.error || "unknown");
      }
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
  }

  return async (data, canSubmit) => {
    const first = await submit({ ...data, upcoming_check: "ask" });
    if (first.saved) return first;
    if (!await askAboutUpcoming(Boolean(first.duplicate)) || !canSubmit()) return null;
    // The first request only checked for a match. Use a fresh token and the same
    // form snapshot, even if the guest left the dialog open for several minutes.
    const result = await submit({ ...data, upcoming_check: "continue" });
    if (result.saved) return result;
    if (result.duplicate) await askAboutUpcoming(true);
    return null;
  };
})();
