(() => {
  "use strict";
  const $ = id => document.getElementById(id);
  const icon = name => `<svg aria-hidden="true"><use href="../assets/duke-icons.svg#${name}"/></svg>`;
  const esc = text => String(text).replaceAll("&", "&amp;").replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
  const torontoTime = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Toronto", hour: "numeric", minute: "2-digit"
  });
  const lateAfter = 15 * 60000;
  const title = document.title;
  const prefKey = "ehwa_duke:" + QR_STORE + ":";
  const filters = document.querySelectorAll("[data-status]");
  const views = document.querySelectorAll("[data-view]");
  let filter = "all";
  let view = "tickets";
  let tickets = [];
  let markup = "";
  let focusedId = null;
  let arrivals = [];
  let toastTimeout;
  let audio;
  let wakeLock;
  let client;
  let channel;
  let active = false;
  let subscribed = false;
  let syncError = false;
  let reconciledAt = 0;
  let nextLate = Infinity;
  let orders = null;
  let snapshot;
  let sessions;
  let menu;
  let nextCheck;
  let timer;
  let debounce;
  let reading = false;
  let reconcile = false;
  const changed = new Set();

  function lineMarkup(item) {
    const korean = $("language").value === "ko";
    const primary = korean ? item.ko : item.en;
    const secondary = korean ? item.en : item.ko;
    return `<div class="line">
      <b class="quantity">${item.quantity}</b>
      <div class="menu">
        <strong>${esc(primary || secondary || "Menu item")}</strong>
        ${primary && secondary && secondary !== primary ? `<span class="alternate">${esc(secondary)}</span>` : ""}
        ${item.options.map(option => `<span class="option">${esc(option)}</span>`).join("")}
        ${item.note ? `<span class="option">${esc(item.note)}</span>` : ""}
      </div>
    </div>`;
  }

  const noteMarkup = note => note ? `<div class="note">${icon("note")}<span>${esc(note)}</span></div>` : "";

  function ticketMarkup(ticket, detail = false) {
    const { id, table, at, status, items, note } = ticket;
    const label = status === "new" ? "New" : "Confirmed";
    return `<article class="ticket ${status}" data-order="${id}">
      <div class="ticket-head">
        <div class="headline">
          <strong class="table">${esc(table)}</strong>
          <span class="age" data-time="${at}">${icon("timer")}<b></b></span>
        </div>
        <div class="meta">
          <span class="state">${status === "new" ? '<span class="dot"></span>' : icon("check")}${label}</span>
          <span>#${id}</span>
          <time>${Number.isFinite(at) ? torontoTime.format(at) : "—"}</time>
        </div>
      </div>
      <div class="lines">${items.map(lineMarkup).join("")}</div>
      ${noteMarkup(note)}
      ${detail ? "" : `<button class="open" data-ticket="${id}" aria-label="Enlarge table ${esc(table)}, order ${id}"></button>`}
    </article>`;
  }

  function dishMarkup(dish) {
    return `<article class="dish">
      ${lineMarkup(dish)}${noteMarkup(dish.orderNote)}
      <div class="breakdown">${[...dish.orders].map(([ticket, count]) => `
        <button class="${ticket.status}" data-ticket="${ticket.id}" title="Order #${ticket.id}">
          <span class="dot"></span>${esc(ticket.table)} <b>×${count}</b>
        </button>`).join("")}
      </div>
    </article>`;
  }

  function drawDetail() {
    const ticket = tickets.find(t => t.id === focusedId);
    if (!ticket) {
      $("focusTicket").close();
      return;
    }
    // An enlarged ticket always includes the entire order, including other stations.
    $("detail").innerHTML = ticketMarkup(ticket, true);
  }

  // Fill the shortest column first, keeping the DOM in ticket order. Measure
  // the whole batch before setting spans so long menus need no inner scroll.
  function packBoard() {
    const board = $("board");
    const cards = [...board.querySelectorAll("article")];
    board.classList.toggle("packed", cards.length > 0);
    if (!cards.length) return;
    const style = getComputedStyle(board);
    const gap = parseFloat(style.columnGap);
    const step = parseFloat(style.gridAutoRows);
    const spans = cards.map(card => Math.ceil((card.getBoundingClientRect().height + gap) / step));
    cards.forEach((card, i) => { card.style.gridRowEnd = "span " + spans[i]; });
  }
  window.addEventListener("resize", packBoard);

  function draw() {
    const scoped = DukeOrders.station(tickets, $("station").value);
    const now = Date.now();
    nextLate = Infinity;
    const overdue = scoped.filter(ticket => {
      const due = ticket.at + lateAfter;
      if (due > now) nextLate = Math.min(due, nextLate);
      return due <= now;
    });
    let visible;
    for (const button of filters) {
      const key = button.dataset.status;
      const rows = key === "all" ? scoped : key === "late" ? overdue : scoped.filter(t => t.status === key);
      const selected = key === filter;
      button.setAttribute("aria-pressed", selected);
      button.querySelector("b").textContent = rows.length;
      if (selected) visible = rows;
    }
    for (const button of views) button.setAttribute("aria-pressed", button.dataset.view === view);
    if ($("sort").value === "recent") visible = visible.slice().reverse();
    const resized = document.body.dataset.size !== $("size").value;
    document.body.dataset.size = $("size").value;
    document.title = scoped.length ? `(${scoped.length}) ${title}` : title;
    let html;
    if (!reconciledAt) {
      html = `<div class="empty">${icon("refresh")}<h2>${syncError ? "Waiting for connection" : "Loading orders…"}</h2></div>`;
    } else if (!visible.length) {
      const reset = tickets.length > 0;
      html = `<div class="empty">${icon("dish")}<h2>${reset ? "No matching tickets" : "No open orders"}</h2>
        ${reset ? '<button id="reset">Show all items</button>' : "<p>Incoming orders will appear here.</p>"}</div>`;
    } else {
      html = view === "tickets" ? visible.map(ticket => ticketMarkup(ticket)).join("")
        : DukeOrders.byDish(visible).map(dishMarkup).join("");
    }
    const board = $("board");
    const replaced = markup !== html;
    if (replaced) {
      const focused = document.activeElement?.dataset.ticket;
      board.innerHTML = html;
      markup = html;
      if (focused) board.querySelector(`[data-ticket="${Number(focused)}"]`)?.focus({ preventScroll: true });
    }
    if ($("focusTicket").open) drawDetail();
    updateTimes();
    if (replaced || resized) packBoard();
  }

  function updateTimes() {
    const now = Date.now();
    $("clock").textContent = torontoTime.format(now);
    for (const age of document.querySelectorAll(".age")) {
      const seconds = Math.max(0, Math.floor((now - Number(age.dataset.time)) / 1000));
      const pad = n => String(n).padStart(2, "0");
      age.querySelector("b").textContent = Number.isFinite(seconds)
        ? `${pad(Math.floor(seconds / 60))}:${pad(seconds % 60)}` : "—";
      age.classList.toggle("late", seconds * 1000 >= lateAfter);
    }
  }

  function updateConnection() {
    const delayed = reconciledAt && Date.now() - reconciledAt > 90000;
    const label = !navigator.onLine ? "Offline" : syncError || delayed ? "Delayed"
      : !reconciledAt ? "Syncing" : subscribed ? "Live" : "Polling";
    if ($("connection").textContent !== label) $("connection").textContent = label;
    $("sync").classList.toggle("live", label === "Live");
    const stamp = reconciledAt ? "Last sync " + torontoTime.format(reconciledAt) : "No orders verified yet";
    $("verified").textContent = stamp;
    for (const warning of [$("warning"), $("detailWarning")]) {
      warning.hidden = label !== "Offline" && label !== "Delayed";
      const message = `${label} · ${stamp}. Retrying automatically.`;
      if (warning.textContent !== message) warning.textContent = message;
    }
  }

  function chime() {
    if ($("sound").getAttribute("aria-pressed") !== "true" || audio?.state !== "running") return;
    [740, 988].forEach((frequency, i) => {
      const start = audio.currentTime + i * 0.16;
      const tone = audio.createOscillator();
      const gain = audio.createGain();
      tone.frequency.value = frequency;
      gain.gain.setValueAtTime(0, start);
      gain.gain.linearRampToValueAtTime(0.22, start + 0.012);
      gain.gain.exponentialRampToValueAtTime(0.001, start + 0.5);
      tone.connect(gain).connect(audio.destination);
      tone.start(start);
      tone.stop(start + 0.52);
    });
  }

  function announce(previous) {
    const scoped = DukeOrders.station(tickets, $("station").value);
    const incoming = scoped.filter(t => !previous.has(t.id));
    arrivals = arrivals.filter(id => scoped.some(t => t.id === id));
    if (incoming.length) {
      arrivals.push(...incoming.map(t => t.id));
      chime();
      clearTimeout(toastTimeout);
      toastTimeout = setTimeout(clearNotice, 12000);
    }
    if (!arrivals.length) return clearNotice();
    const latest = scoped.find(t => t.id === arrivals.at(-1));
    $("arrival").textContent = arrivals.length > 1 ? `${arrivals.length} new tickets · View` : `New ticket · ${latest.table} →`;
    $("arrival").hidden = false;
  }

  function clearNotice() {
    arrivals = [];
    $("arrival").hidden = true;
  }

  async function rpc(name, args = {}) {
    const query = client.rpc(name, { p_branch: QR_STORE, ...args });
    if (AbortSignal.timeout) query.abortSignal(AbortSignal.timeout(18000));
    const { data, error, status } = await query;
    if (error) {
      if (status === 401 || status === 403 || error.code === "42501") lock();
      throw error;
    }
    if (name === "get_dining_admin_snapshot" ? !data?.parties || !data.party_tables : !Array.isArray(data)) {
      throw new Error("Missing dining data");
    }
    return data;
  }

  async function loadMenu() {
    try {
      const rows = await rpc("get_dining_staff_menu");
      return new Map(rows.map(row => [Number(row.id), row.category]));
    } catch (error) {
      // A missing classification must never hide a manual order from the kitchen.
      window.ehwaReportError?.("menu-load", error);
      return null;
    }
  }

  // Only one read can publish at a time. Events received during a read stay
  // queued for the next pass, including full checks after reconnecting.
  async function refresh() {
    if (!active || reading) return;
    reading = true;
    clearTimeout(nextCheck);
    const full = reconcile || !orders || syncError || Date.now() - reconciledAt >= 60000;
    const ids = full ? null : [...changed];
    changed.clear();
    reconcile = false;
    try {
      const [nextOrders, nextSnapshot, nextSessions, nextMenu] = await Promise.all([
        DukeOrders.readOrders(rpc, orders, ids),
        full ? rpc("get_dining_admin_snapshot") : snapshot,
        full ? rpc("get_dining_admin_qr_sessions", { p_session_ids: null, p_limit: 200 }) : sessions,
        menu || loadMenu()
      ]);
      if (!active) return;
      const previous = new Set(tickets.map(ticket => ticket.id));
      const initial = !orders;
      tickets = DukeOrders.tickets(nextOrders, nextSnapshot, nextSessions, nextMenu || new Map(), QR_STORE);
      orders = nextOrders;
      snapshot = nextSnapshot;
      sessions = nextSessions;
      menu = nextMenu;
      if (full) reconciledAt = Date.now();
      syncError = false;
      draw();
      if (!initial) announce(previous);
    } catch (error) {
      if (!active) return;
      syncError = true;
      window.ehwaReportError?.("dashboard-load", error);
      if (!orders) draw();
    } finally {
      reading = false;
      if (active) {
        updateConnection();
        if (changed.size || reconcile) queueCheck(false);
        else {
          const wait = syncError || !subscribed ? 8000 : Math.max(0, reconciledAt + 60000 - Date.now());
          nextCheck = setTimeout(() => queueCheck(), wait);
        }
      }
    }
  }

  function queueCheck(full = true) {
    if (!active) return;
    reconcile ||= full;
    if (reading || debounce) return;
    debounce = setTimeout(() => {
      debounce = null;
      void refresh();
    }, 180);
  }

  async function subscribe(session) {
    try {
      await client.realtime.setAuth(session.access_token);
      if (!active) return;
      channel = client.channel("dining:" + QR_STORE, { config: { private: true, broadcast: { self: false } } })
        .on("broadcast", { event: "dining_changed" }, message => {
          const change = message.payload || message;
          if (!active || change.branch !== QR_STORE) return;
          const id = Number(change.id || change.request_id);
          if (change.entity === "dining_requests" && id) {
            changed.add(id);
            queueCheck(String(change.operation).toUpperCase() === "INSERT");
          } else if (["dining_requests", "dining_order_item_adjustments", "dining_qr_sessions",
            "dining_parties", "dining_party_tables", "dining_tables", "dining_business_days"].includes(change.entity)) {
            queueCheck();
          }
        });
      channel.subscribe(status => {
        if (!active) return;
        subscribed = status === "SUBSCRIBED";
        updateConnection();
        queueCheck();
      });
    } catch (error) {
      window.ehwaReportError?.("realtime", error);
      queueCheck();
    }
  }

  function lock() {
    if (!active) return;
    active = false;
    void keepAwake();
    clearInterval(timer);
    clearTimeout(nextCheck);
    clearTimeout(debounce);
    clearNotice();
    if (channel) void client.removeChannel(channel);
    $("focusTicket").close();
    $("preferences").close();
    $("kitchen").hidden = true;
    $("board").replaceChildren();
    $("detail").replaceChildren();
    tickets = [];
    markup = "";
    orders = snapshot = sessions = menu = null;
    document.title = title;
    $("gate").hidden = false;
    $("access").textContent = "Staff access ended. Enter your PIN again.";
    $("pin").focus();
  }

  function openKitchen(session) {
    // Rebuild subscriptions after signing in again on a locked screen.
    if (timer) return location.reload();
    active = true;
    $("gate").hidden = true;
    $("kitchen").hidden = false;
    draw();
    void refresh();
    void subscribe(session);
    timer = setInterval(() => {
      if (Date.now() >= nextLate) draw();
      else updateTimes();
      updateConnection();
    }, 1000);
  }

  async function initialize() {
    try {
      client = createDiningStaffClient();
      client.auth.onAuthStateChange((_event, session) => {
        if (active && !session) setTimeout(lock, 0);
      });
      const { data, error } = await client.auth.getSession();
      if (error) throw error;
      if (data.session && await verifyDiningAdmin(data.session)) openKitchen(data.session);
      $("access").textContent = "";
    } catch {
      $("access").textContent = "Could not check access. Check your connection.";
    }
    $("enter").disabled = false;
  }

  const pin = $("pin");
  pin.addEventListener("input", () => { pin.value = pin.value.replace(/\D/g, "").slice(0, 4); });
  $("keypad").innerHTML = [..."123456789C0⌫"].map(key =>
    `<button type="button" data-key="${key}"${key === "⌫" ? ' aria-label="Backspace"' : ""}>
      ${key === "⌫" ? icon("delete") : key === "C" ? "Clear" : key}
    </button>`
  ).join("");
  $("keypad").addEventListener("click", event => {
    const key = event.target.closest("button")?.dataset.key;
    if (!key || pin.disabled) return;
    pin.value = key === "C" ? "" : key === "⌫" ? pin.value.slice(0, -1) : (pin.value + key).slice(0, 4);
  });
  $("login").addEventListener("submit", async event => {
    event.preventDefault();
    if ($("enter").disabled) return;
    if (!client) return location.reload();
    $("enter").disabled = pin.disabled = true;
    $("access").textContent = "Signing in…";
    try {
      openKitchen(await loginDiningStaff(client, pin.value, "Duke"));
    } catch (error) {
      $("access").textContent = error.message || "Could not sign in.";
    } finally {
      pin.value = "";
      $("enter").disabled = pin.disabled = false;
    }
  });

  function changeView() {
    clearNotice();
    draw();
    window.scrollTo(0, 0);
  }
  for (const button of filters) button.onclick = () => { filter = button.dataset.status; changeView(); };
  for (const button of views) button.onclick = () => { view = button.dataset.view; changeView(); };
  for (const key of ["language", "station", "size", "sort"]) {
    const input = $(key);
    try {
      const saved = localStorage.getItem(prefKey + key);
      if ([...input.options].some(o => o.value === saved)) input.value = saved;
    } catch { /* Storage can be disabled on shared tablets. */ }
    input.onchange = () => {
      try { localStorage.setItem(prefKey + key, input.value); } catch { /* Session only. */ }
      changeView();
    };
  }

  function showTicket(id) {
    focusedId = id;
    drawDetail();
    updateTimes();
    $("focusTicket").showModal();
  }
  $("board").onclick = event => {
    if (event.target.id === "reset") {
      filter = "all";
      $("station").value = "all";
      changeView();
    }
    const id = Number(event.target.closest("[data-ticket]")?.dataset.ticket);
    if (id) showTicket(id);
  };
  $("arrival").onclick = () => {
    if (arrivals.length === 1) showTicket(arrivals[0]);
    else {
      filter = "all";
      view = "tickets";
      draw();
      $("board").querySelector(`[data-order="${arrivals[0]}"]`)?.scrollIntoView({ block: "center" });
    }
    clearNotice();
  };
  $("closeTicket").onclick = () => $("focusTicket").close();
  $("closeSettings").onclick = () => $("preferences").close();
  $("settings").onclick = () => $("preferences").showModal();
  $("sync").onclick = () => queueCheck();
  $("reload").onclick = () => {
    $("preferences").close();
    queueCheck();
  };
  $("logout").onclick = async () => {
    lock();
    $("enter").disabled = true;
    try { await endDiningStaffSession(client); } finally { location.reload(); }
  };

  function setIcon(id, name, label) {
    $(id).innerHTML = icon(name);
    $(id).title = label;
    $(id).setAttribute("aria-label", label);
  }
  $("sound").onclick = async () => {
    let enabled = $("sound").getAttribute("aria-pressed") !== "true";
    if (enabled) {
      try {
        audio ||= new (window.AudioContext || window.webkitAudioContext)();
        await audio.resume();
        enabled = audio.state === "running";
      } catch { enabled = false; }
    }
    $("sound").setAttribute("aria-pressed", enabled);
    setIcon("sound", enabled ? "sound" : "mute", enabled ? "Mute order chime" : "Enable order chime");
    if (enabled) chime();
  };
  async function keepAwake() {
    if (!navigator.wakeLock) return;
    try {
      if (!active || !document.fullscreenElement || document.hidden) {
        await wakeLock?.release();
      } else if (!wakeLock || wakeLock.released) {
        wakeLock = await navigator.wakeLock.request("screen");
        if (!active || !document.fullscreenElement) await wakeLock.release();
      }
    } catch { /* The device may require power saving. */ }
  }
  $("fullscreen").hidden = !document.fullscreenEnabled;
  $("fullscreen").onclick = async () => {
    if (document.fullscreenElement) await document.exitFullscreen();
    else await document.documentElement.requestFullscreen();
  };
  document.addEventListener("fullscreenchange", () => {
    void keepAwake();
    if (document.fullscreenElement) setIcon("fullscreen", "collapse", "Exit full screen");
    else setIcon("fullscreen", "expand", "Full screen");
  });

  window.addEventListener("online", () => queueCheck());
  window.addEventListener("offline", updateConnection);
  document.addEventListener("visibilitychange", () => {
    void keepAwake();
    if (!document.hidden) queueCheck();
  });
  window.addEventListener("pageshow", event => { if (event.persisted) queueCheck(); });
  void initialize();
})();
