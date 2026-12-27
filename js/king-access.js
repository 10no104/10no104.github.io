// Keep PIN sessions out of browser storage and separate from every editor session.
const KingAccess = (() => {
  "use strict";

  function start(config, open) {
    const gate = document.getElementById("kingPinGate");
    const form = document.getElementById("kingPinForm");
    const input = document.getElementById("kingPinInput");
    const submit = document.getElementById("kingPinSubmit");
    const status = document.getElementById("kingPinStatus");
    if (!window.supabase?.createClient) {
      status.textContent = "로그인 화면을 불러오지 못했습니다. 새로고침해 주세요.";
      return;
    }

    const auth = { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false };
    const client = (storageKey, global = {}) => window.supabase.createClient(config.url, config.anonKey, {
      auth: { ...auth, storageKey }, global
    });
    const login = client("king-view");
    let viewer;
    let closeEditors;
    let expires = 0;
    let closed = false;

    function lock(reload = true) {
      if (closed) return;
      closed = true;
      document.documentElement.setAttribute("data-king-locked", "");
      submit.disabled = true;
      input.value = "";
      gate.hidden = false;
      status.textContent = "잠금 중…";
      // Discard data and open dialogs immediately, including when going into the back/forward cache.
      document.body.replaceChildren(gate);
      const ended = Promise.allSettled([viewer?.rpc("king_end_view_session"), closeEditors?.()]);
      if (reload) {
        // The screen is already blank. Don't leave the device waiting if it is offline.
        const timeout = window.setTimeout(() => window.location.reload(), 1800);
        ended.then(() => {
          window.clearTimeout(timeout);
          window.location.reload();
        });
      }
    }

    function checkExpiry() {
      if (expires && Date.now() >= expires) lock();
    }

    document.getElementById("kingLockBtn").addEventListener("click", () => lock());
    window.addEventListener("pagehide", () => lock(false));
    window.addEventListener("pageshow", event => {
      if (event.persisted) window.location.reload();
    });
    document.addEventListener("visibilitychange", checkExpiry);
    window.addEventListener("focus", checkExpiry);
    document.addEventListener("pointerdown", checkExpiry, true);
    document.addEventListener("keydown", checkExpiry, true);

    form.addEventListener("submit", async event => {
      event.preventDefault();
      if (closed || submit.disabled || viewer) return;
      submit.disabled = true;
      input.readOnly = true;
      status.textContent = "확인 중…";
      const started = Date.now();
      try {
        const request = login.rpc("king_start_view_session", { p_pin: input.value });
        input.value = "";
        const { data, error } = await request.abortSignal(AbortSignal.timeout(15000));
        if (closed) return;
        if (error || !data) throw new Error("Login unavailable");
        if (!data.token) {
          status.textContent = data.error === "rate_limit"
            ? "시도 횟수가 많습니다. 1분 뒤 다시 시도해 주세요." : "PIN을 확인해 주세요.";
          return;
        }
        if (!(data.expires_in > 0 && data.expires_in <= 28800)) throw new Error("Invalid session lifetime");
        expires = started + data.expires_in * 1000;
        viewer = client("king-view", {
          headers: { "x-king-view-session": data.token },
          fetch: async (url, options) => {
            const ending = String(url).includes("/rpc/king_end_view_session");
            const response = await fetch(url, ending ? { ...options, keepalive: true } : options);
            if (!ending && [401, 403].includes(response.status)) lock();
            return response;
          }
        });
        window.setTimeout(() => lock(), Math.max(0, expires - Date.now()));
        closeEditors = open({ config, viewer, viewToken: data.token, supabaseClient: client("king-admin"), lock });
        gate.hidden = true;
        document.documentElement.removeAttribute("data-king-locked");
        status.textContent = "";
      } catch {
        status.textContent = "로그인하지 못했습니다. 연결을 확인하고 새로고침해 주세요.";
      } finally {
        if (!viewer && !closed) {
          input.value = "";
          input.readOnly = false;
          submit.disabled = false;
          input.focus();
        }
      }
    });
    submit.disabled = false;
  }
  return { start };
})();
