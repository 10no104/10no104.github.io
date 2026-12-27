// Store the revocable viewer token, never the PIN. Only restore a King editor
// after the server validates the corresponding visit on this browser.
const KingAccess = (() => {
  "use strict";

  const VIEW_KEY = "ehwa:king:view";
  const adminKey = device => "ehwa:king:admin:" + device.id;

  function remembered() {
    try {
      const value = JSON.parse(window.localStorage.getItem(VIEW_KEY));
      if (typeof value?.token === "string" && value.token && typeof value.id === "string" && value.id) return value;
    } catch { /* Storage can be blocked. Manual login still works. */ }
    return null;
  }

  function forget(device, includePIN) {
    if (!device) return;
    try {
      if (includePIN && remembered()?.id === device.id) window.localStorage.removeItem(VIEW_KEY);
      const key = adminKey(device);
      for (const suffix of ["", "-code-verifier", "-user"]) window.localStorage.removeItem(key + suffix);
    } catch { /* The session may exist only in memory. */ }
  }

  async function restoreEditor(client) {
    // getSession refreshes an expired access token on demand. Validate the
    // saved identity before enabling editor controls.
    try {
      const { data, error } = await client.auth.getSession();
      if (error || !data.session?.access_token) return null;
      const result = await client.auth.getUser();
      if (!result.error && result.data.user?.id && result.data.user.id === data.session.user?.id) return data.session;
    } catch { /* A failed admin check must never grant edits. */ }
    return null;
  }

  function start(config, open) {
    const gate = document.getElementById("kingPinGate");
    const form = document.getElementById("kingPinForm");
    const input = document.getElementById("kingPinInput");
    const submit = document.getElementById("kingPinSubmit");
    const forgetButton = document.getElementById("kingForgetBtn");
    const status = document.getElementById("kingPinStatus");
    if (!window.supabase?.createClient) {
      status.textContent = "로그인 화면을 불러오지 못했습니다. 새로고침해 주세요.";
      return;
    }

    const client = (storageKey, global = {}, persistSession = false) =>
      window.supabase.createClient(config.url, config.anonKey, {
        auth: { storageKey, persistSession, autoRefreshToken: false, detectSessionInUrl: false }, global
      });
    const login = client("king-view");
    let device = remembered();
    let viewer, closeEditors;
    let expires = 0;
    let closed = false;

    function mask() {
      closed = true;
      document.documentElement.setAttribute("data-king-locked", "");
      input.value = "";
      input.disabled = submit.disabled = true;
      forgetButton.hidden = true;
      gate.hidden = false;
      status.textContent = "로그인 확인 중…";
      document.body.replaceChildren(gate);
    }

    function reload() {
      if (closed) return;
      mask();
      window.location.reload();
    }

    function signOut(includePIN) {
      if (closed) return;
      mask();
      status.textContent = includePIN ? "잠금 중…" : "로그아웃 중…";
      // Closing the tab while a logout request is in flight must not restore access.
      window.addEventListener("pagehide", () => forget(device, includePIN), { once: true });
      // Give the SDK a chance to revoke the admin refresh token first. Local
      // sign-out also completes if the device has gone offline.
      const ended = Promise.allSettled([includePIN && viewer?.rpc("king_end_view_session"), closeEditors?.()]);
      const timeout = new Promise(resolve => window.setTimeout(resolve, 1800));
      return Promise.race([ended, timeout]).then(() => {
        forget(device, includePIN);
        window.location.reload();
      });
    }

    const lock = () => signOut(true);
    function checkExpiry() {
      if (expires && Date.now() >= expires) reload();
    }

    function scheduleExpiry() {
      const remaining = expires - Date.now();
      // Thirty days exceeds the browser's maximum timer delay.
      if (remaining > 0) window.setTimeout(scheduleExpiry, Math.min(remaining, 2147483647));
      else reload();
    }

    document.getElementById("kingLockBtn").addEventListener("click", lock);
    forgetButton.addEventListener("click", lock);
    window.addEventListener("pagehide", mask);
    window.addEventListener("pageshow", event => {
      if (event.persisted) window.location.reload();
    });
    window.addEventListener("storage", event => {
      if (event.key === VIEW_KEY || event.key === null ||
          (device && event.key === adminKey(device) && !event.newValue)) reload();
    });
    document.addEventListener("visibilitychange", checkExpiry);
    window.addEventListener("focus", checkExpiry);
    document.addEventListener("pointerdown", checkExpiry, true);
    document.addEventListener("keydown", checkExpiry, true);

    async function enter(saved) {
      const started = Date.now();
      const candidate = client("king-view", {
        headers: { "x-king-view-session": device.token },
        fetch: async (url, options) => {
          const response = await fetch(url, options);
          if (viewer && [401, 403].includes(response.status)) lock();
          return response;
        }
      });
      const { data, error } = await candidate.rpc("king_resume_view_session").abortSignal(AbortSignal.timeout(15000));
      if (closed) return;
      if (error || !data) throw new Error("Session check unavailable");
      if (data.ok === false) {
        forget(device, true);
        device = null;
        status.textContent = "로그인이 만료됐습니다. PIN을 다시 입력해 주세요.";
        return;
      }
      if (data.ok !== true || !(data.expires_in > 0 && data.expires_in <= 2592000)) throw new Error("Invalid session");
      if (saved && remembered()?.id !== device.id) return reload();
      let persist = saved;
      if (!saved) {
        try {
          window.localStorage.setItem(VIEW_KEY, JSON.stringify(device));
          persist = true;
        } catch { /* Fall back to an in-memory session. */ }
      }
      const supabaseClient = client(adminKey(device), {}, persist);
      const adminSession = saved ? await restoreEditor(supabaseClient) : null;
      if (closed) return;
      viewer = candidate;
      expires = started + data.expires_in * 1000;
      scheduleExpiry();
      closeEditors = open({ config, viewer, viewToken: device.token, supabaseClient, adminSession,
        lock, signOutEditor: () => signOut(false), reload });
      gate.hidden = true;
      document.documentElement.removeAttribute("data-king-locked");
      status.textContent = "";
    }

    function showForm() {
      form.removeAttribute("data-restoring");
      input.disabled = input.readOnly = submit.disabled = false;
      input.value = "";
      submit.textContent = "로그인";
    }

    async function restore() {
      form.setAttribute("data-restoring", "");
      input.disabled = submit.disabled = true;
      forgetButton.hidden = true;
      status.textContent = "저장된 로그인 확인 중…";
      try {
        await enter(true);
        if (!closed && !viewer) showForm();
      } catch {
        // A connectivity failure is not a logout.
        status.textContent = "저장된 로그인을 확인할 수 없습니다. 연결을 확인해 주세요.";
        submit.textContent = "다시 시도";
        submit.disabled = false;
        forgetButton.hidden = false;
      }
    }

    form.addEventListener("submit", async event => {
      event.preventDefault();
      if (closed || submit.disabled || viewer) return;
      if (input.disabled) return restore();
      submit.disabled = true;
      input.readOnly = true;
      status.textContent = "확인 중…";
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
        device = { token: data.token, id: window.crypto.randomUUID() };
        await enter(false);
      } catch {
        status.textContent = "로그인하지 못했습니다. 연결을 확인하고 다시 시도해 주세요.";
      } finally {
        if (!viewer && !closed) {
          showForm();
          input.focus();
        }
      }
    });
    if (device) return restore();
    showForm();
  }
  return { start };
})();
