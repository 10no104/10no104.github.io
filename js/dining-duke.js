(() => {
  "use strict";
  const $ = id => document.getElementById(id);
  const icon = name => `<svg aria-hidden="true"><use href="../assets/duke-icons.svg?v=20261223-4#${name}"/></svg>`;
  const esc = text => String(text).replaceAll("&", "&amp;").replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
  const torontoTime = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Toronto", hour: "numeric", minute: "2-digit"
  });
  const lateAfter = 15 * 60000;
  const title = document.title;
  const prefKey = "ehwa_duke:" + QR_STORE + ":";
  const stations = document.querySelectorAll("[data-station]");
  let station = "food";
  let expandTable = false;
  let tickets = [];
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
  let menuCheckedAt = 0;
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
    const alternate = primary && secondary && secondary !== primary;
    const options = item.options.map(option => {
      const kind = option.startsWith("Remove:") ? "removed" : "added";
      return `<div class="order-customization-line is-${kind}">${esc(option)}</div>`;
    }).join("");
    return `<div class="request-item-row" data-cook="${item.method}" data-menu-type="${item.drink ? "drink" : "food"}">
      <strong class="quantity">${item.quantity}×</strong>
      <div class="request-item-row-copy">
        <span>${esc(primary || secondary || "Menu item")}</span>
        ${alternate ? `<small>${esc(secondary)}</small>` : ""}
        ${options}
        ${item.note ? noteMarkup(item.note) : ""}
      </div>
    </div>`;
  }

  const noteMarkup = note => note ? `<p class="request-note">${esc(note)}</p>` : "";

  function tableMarkup({ orders, left, oldest }) {
    const first = orders[0];
    const label = (first.joined ? "Tables " : "Table ") + first.table;
    const isNew = first.status === "new";
    return `<article class="table-ticket ${first.joined ? "is-group" : "is-single"}">
      <div class="ticket-heading">
        <strong>${esc(label)}</strong>
        <span class="left">${left} left</span>
        <time class="age" data-time="${oldest}"><b></b></time>
      </div>
      ${orders.map(order => `
        <div class="request-card ${isNew ? "is-new" : ""}" data-order="${order.id}">
          <div class="ticket-meta">
            ${isNew ? "New" : "In progress"} · #${order.id}
            · ${Number.isFinite(order.at) ? torontoTime.format(order.at) : "—"}
            ${orders.length > 1 ? `<time class="age" data-time="${order.at}"><b></b></time>` : ""}
          </div>
          <div class="request-items">${order.items.map(lineMarkup).join("")}</div>
          ${noteMarkup(order.note)}
        </div>`).join("")}
    </article>`;
  }

  function displayName(item) {
    return ($("language").value === "ko" ? item.ko : item.en) || item.en || item.ko || "Menu item";
  }

  function dishMarkup(group) {
    const name = displayName(group.name);
    return `<article class="dish">
      <div class="dish-head">
        <strong>${esc(name)}</strong>
        <span class="dish-total">×${group.quantity}</span>
      </div>
      ${group.lines.map(({ item, ticket }) => {
        const variant = displayName(item);
        const extras = [...item.options, item.note, ticket.note].filter(Boolean);
        return `<button class="dish-line" data-ticket="${ticket.id}" data-order="${ticket.id}">
          <time class="age" data-time="${ticket.at}"><b></b></time>
          <span class="portion">${item.quantity}×</span>
          <span class="line-label">
            ${variant !== name ? `<strong>${esc(variant)}</strong>` : ""}
            <small>${esc(ticket.table)}${ticket.status === "new" ? ' <em title="New order">New</em>' : ""}</small>
          </span>
          ${extras.length ? `<span class="prep-notes">${extras.map(esc).join(" · ")}</span>` : ""}
        </button>`;
      }).join("")}
    </article>`;
  }

  function tableSummary({ orders, oldest, dishes }) {
    const first = orders[0];
    const summary = dishes.map(({ name, quantity }) =>
      `<span>${esc(displayName(name))} <b>×${quantity}</b></span>`).join(" · ");
    return `<button class="table-summary" data-ticket="${first.id}">
      <span class="table-info">
        <strong>${esc(first.table)}</strong>
        <time class="age" data-time="${oldest}"><b></b></time>
      </span>
      <span class="table-items">${summary}</span>
    </button>`;
  }

  // Each cook keeps the same side of the screen even when the other queue
  // is empty or needs another page. Tables cycle independently below both.
  const screenMode = matchMedia("(min-width: 740px) and (min-height: 440px) and (orientation: landscape)");
  const zones = ["other", "fry", "tables"].map(id => {
    const zone = {
      id, body: $(id).querySelector(".zone-body"), pages: $(id).querySelector(".zone-pages"),
      count: $(id).querySelector(".zone-count"), html: "", page: 0, pageCount: 1, rotateAt: 0
    };
    zone.pages.onclick = () => displayPage(zone, zone.page + 1);
    return zone;
  });

  function displayPage(zone, index) {
    zone.page = index % zone.pageCount;
    for (const card of zone.body.children) card.hidden = Number(card.dataset.page || 0) !== zone.page;
    zone.pages.hidden = zone.pageCount < 2;
    zone.pages.textContent = `${zone.page + 1} / ${zone.pageCount} ›`;
    zone.rotateAt = Date.now() + 10000;
  }

  function rotatePages() {
    if (document.hidden || document.querySelector("dialog[open]")) return;
    for (const zone of zones) {
      if (zone.pageCount > 1 && Date.now() >= zone.rotateAt) displayPage(zone, zone.page + 1);
    }
  }

  function packTables(body) {
    const gap = 6;
    const columns = Math.max(1, Math.floor((body.clientWidth + gap) / (208 + gap)));
    const rows = window.innerHeight >= 580 ? 2 : 1;
    const limit = columns * rows;
    const count = body.childElementCount;
    // Balance the two rows when the last one would have just a few tables.
    const across = count > columns ? Math.min(columns, Math.ceil(count / rows)) : columns;
    body.style.setProperty("--across", across);
    body.style.setProperty("--rows", Math.min(rows, Math.ceil(count / across)));
    [...body.children].forEach((card, index) => { card.dataset.page = Math.floor(index / limit); });
    return Math.ceil(count / limit);
  }

  function packDishes(body) {
    const height = body.clientHeight;
    const gap = 8;
    if (!height) return 1;

    function pack() {
      const cards = [...body.children];
      const min = parseFloat(getComputedStyle(body).getPropertyValue("--card-min"));
      const columns = Math.min(cards.length, Math.max(1, Math.floor((body.clientWidth + gap) / (min + gap))));
      const width = (body.clientWidth + gap) / columns - gap;
      body.style.setProperty("--card-width", width + "px");
      const used = Array(columns).fill(0);
      let screen = 0;
      for (const card of cards) {
        const h = Math.min(height, Math.ceil(card.getBoundingClientRect().height));
        let col = used.indexOf(Math.min(...used));
        if (used[col] + h > height) {
          screen++;
          used.fill(0);
          col = 0;
        }
        card.dataset.page = screen;
        card.style.left = (width + gap) * col + "px";
        card.style.top = used[col] + "px";
        used[col] += h + (body.classList.contains("dense") ? 6 : gap);
      }
      return screen + 1;
    }

    let pageCount = pack();
    if ($("size").value === "normal") {
      for (const mode of ["narrow", "dense"]) {
        if (pageCount === 1 && [...body.children].every(card => card.scrollHeight <= height)) break;
        body.classList.remove("narrow");
        body.classList.add(mode);
        pageCount = pack();
      }
    }
    // Long queues continue at a portion boundary with the same dish heading.
    let split = false;
    for (const card of body.querySelectorAll(".dish")) {
      if (card.scrollHeight <= height) continue;
      const heading = card.firstElementChild;
      const rows = [...card.querySelectorAll(".dish-line")];
      const sizes = rows.map(row => row.getBoundingClientRect().height);
      const base = heading.getBoundingClientRect().height + 4;
      let part = card;
      let used = base;
      rows.forEach((row, index) => {
        if (used > base && used + sizes[index] > height) {
          const next = card.cloneNode(false);
          next.append(heading.cloneNode(true));
          next.querySelector("strong").prepend("↳ ");
          part.after(next);
          part = next;
          used = base;
          split = true;
        }
        if (part !== card) part.append(row);
        used += sizes[index];
      });
    }
    return split ? pack() : pageCount;
  }

  function arrangeBoard() {
    if (!active || !zones[0].html) return;
    const focused = document.activeElement;
    const scroll = window.scrollY;
    const focusedZone = focused?.closest(".zone-body");
    for (const zone of zones) {
      zone.body.classList.remove("narrow", "dense");
      zone.body.innerHTML = zone.html;
    }
    updateTimes();
    // Measure tables first because their height defines the remaining workspace.
    for (const zone of [...zones].reverse()) {
      const previous = zone.pageCount;
      const deadline = zone.rotateAt;
      zone.pageCount = 1;
      if (screenMode.matches && !zone.body.querySelector(".zone-empty")) {
        zone.pageCount = zone.id === "tables" ? packTables(zone.body) : packDishes(zone.body);
      }
      displayPage(zone, Math.min(zone.page, zone.pageCount - 1));
      if (previous > 1 && deadline > Date.now()) zone.rotateAt = deadline;
    }
    if (focusedZone && focused.dataset.ticket) {
      focusedZone.querySelector(`[data-ticket="${Number(focused.dataset.ticket)}"]`)?.focus({ preventScroll: true });
    }
    if (!screenMode.matches) window.scrollTo(0, scroll);
  }

  window.addEventListener("resize", arrangeBoard);
  document.fonts?.ready.then(arrangeBoard);
  if (window.ResizeObserver) {
    new ResizeObserver(() => {
      if (screenMode.matches) arrangeBoard();
    }).observe(zones[0].body);
  }

  function drawDetail() {
    const ticket = tickets.find(t => t.id === focusedId);
    if (!ticket) {
      $("focusTicket").close();
      return;
    }
    // Keep a tapped table's batches together, while a dish or alert opens one order.
    const rows = expandTable
      ? tickets.filter(t => t.tableKey === ticket.tableKey)
      : [ticket];
    $("detail").innerHTML = DukeOrders.byTable(rows).map(tableMarkup).join("");
  }

  function draw() {
    const scoped = DukeOrders.station(tickets, station);
    const now = Date.now();
    nextLate = Infinity;
    const filter = $("status").value;
    const visible = scoped.filter(ticket => {
      const due = ticket.at + lateAfter;
      if (due > now) nextLate = Math.min(due, nextLate);
      return filter === "all" || filter === ticket.status || (filter === "late" && due <= now);
    });
    for (const button of stations) button.setAttribute("aria-pressed", button.dataset.station === station);
    const scope = [station === "food" ? "" : station === "all" ? "All items" : "Drinks",
      filter === "all" ? "" : $("status").selectedOptions[0].textContent].filter(Boolean);
    $("reset").hidden = !scope.length;
    $("reset").textContent = scope.join(" · ") + " ×";
    const korean = $("language").value === "ko";
    $("otherTitle").textContent = korean ? "기타" : "Other";
    $("fryTitle").textContent = korean ? "튀김" : "Fryer";
    $("tablesTitle").textContent = korean ? "테이블별" : "Tables";
    if ($("sort").value === "recent") visible.reverse();
    let changedLayout = document.body.dataset.size !== $("size").value;
    document.body.dataset.size = $("size").value;
    document.title = scoped.length ? `(${scoped.length}) ${title}` : title;
    const board = DukeOrders.kitchenBoard(visible);
    for (const zone of zones) {
      const groups = board[zone.id];
      const tables = zone.id === "tables";
      const count = tables ? groups.length : groups.reduce((sum, group) => sum + group.quantity, 0);
      zone.count.textContent = tables ? String(count) : korean ? count + "개" : count + (count === 1 ? " item" : " items");
      const empty = !reconciledAt ? (syncError ? "Waiting for connection" : "Loading orders…")
        : korean ? "대기 주문 없음" : "No pending orders";
      const html = groups.length ? groups.map(tables ? tableSummary : dishMarkup).join("")
        : `<div class="zone-empty">${empty}</div>`;
      if (zone.html !== html) changedLayout = true;
      zone.html = html;
    }
    if (changedLayout) arrangeBoard();
    if ($("focusTicket").open) drawDetail();
    updateTimes();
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
    const scoped = DukeOrders.station(tickets, station);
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
    // Same public branch menu as QR ordering. King controls the subcategory
    // and flavor groups. Keep the staff RPC as a fallback for older menus.
    try {
      const endpoint = new URL(SUPABASE_CONFIG.url + "/rest/v1/menu_items");
      endpoint.search = new URLSearchParams({
        select: "id,category,label,tags,flavor_group",
        is_available: "eq.true", or: `(branches.eq.both,branches.eq.${QR_STORE})`
      });
      const { anonKey } = SUPABASE_CONFIG;
      const response = await fetch(endpoint, {
        headers: { apikey: anonKey, Authorization: "Bearer " + anonKey },
        signal: AbortSignal.timeout?.(4000)
      });
      if (response.ok) {
        const rows = await response.json();
        if (rows.length) return new Map(rows.map(row => [Number(row.id), row]));
      }
    } catch { /* Read the staff menu below. */ }

    try {
      const rows = await rpc("get_dining_staff_menu");
      return new Map(rows.map(row => [Number(row.id), row]));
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
    const reloadMenu = !menu || (full && Date.now() - menuCheckedAt >= 300000);
    const ids = full ? null : [...changed];
    changed.clear();
    reconcile = false;
    try {
      const [nextOrders, nextSnapshot, nextSessions, nextMenu] = await Promise.all([
        DukeOrders.readOrders(rpc, orders, ids),
        full ? rpc("get_dining_admin_snapshot") : snapshot,
        full ? rpc("get_dining_admin_qr_sessions", { p_session_ids: null, p_limit: 200 }) : sessions,
        reloadMenu ? loadMenu() : menu
      ]);
      if (!active) return;
      const previous = new Set(tickets.map(ticket => ticket.id));
      const initial = !orders;
      if (reloadMenu && nextMenu) menuCheckedAt = Date.now();
      menu = nextMenu || menu;
      tickets = DukeOrders.tickets(nextOrders, nextSnapshot, nextSessions, menu || new Map(), QR_STORE);
      orders = nextOrders;
      snapshot = nextSnapshot;
      sessions = nextSessions;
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
    for (const zone of zones) {
      zone.body.replaceChildren();
      zone.html = "";
    }
    $("detail").replaceChildren();
    tickets = [];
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
    void keepAwake();
    $("gate").hidden = true;
    $("kitchen").hidden = false;
    draw();
    void refresh();
    void subscribe(session);
    timer = setInterval(() => {
      if (Date.now() >= nextLate) draw();
      else updateTimes();
      rotatePages();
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
    for (const zone of zones) {
      zone.page = 0;
      zone.rotateAt = 0;
      zone.html = "";
    }
    clearNotice();
    draw();
    window.scrollTo(0, 0);
  }
  $("status").onchange = changeView;
  $("reset").onclick = () => {
    $("status").value = "all";
    station = "food";
    try { localStorage.setItem(prefKey + "station", station); } catch { /* Session only. */ }
    changeView();
  };
  try {
    const saved = localStorage.getItem(prefKey + "station");
    if ([...stations].some(b => b.dataset.station === saved)) station = saved;
  } catch { /* Storage can be disabled on shared tablets. */ }
  for (const button of stations) button.onclick = () => {
    station = button.dataset.station;
    try { localStorage.setItem(prefKey + "station", station); } catch { /* Session only. */ }
    changeView();
  };
  for (const key of ["language", "size", "sort"]) {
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

  function showTicket(id, group = false) {
    expandTable = group;
    focusedId = id;
    drawDetail();
    updateTimes();
    $("focusTicket").showModal();
  }
  $("board").onclick = event => {
    const id = Number(event.target.closest("[data-ticket]")?.dataset.ticket);
    if (id) showTicket(id, Boolean(event.target.closest(".table-summary")));
  };
  $("arrival").onclick = () => {
    if (arrivals.length === 1) showTicket(arrivals[0]);
    else {
      $("status").value = "all";
      draw();
      const row = $("board").querySelector(`[data-order="${arrivals[0]}"]`);
      if (row) {
        const zone = zones.find(z => z.body.contains(row));
        displayPage(zone, Number(row.closest("article").dataset.page || 0));
        row.scrollIntoView({ block: "center" });
      }
    }
    clearNotice();
  };
  $("closeTicket").onclick = () => $("focusTicket").close();
  $("closeSettings").onclick = () => $("preferences").close();
  $("settings").onclick = () => $("preferences").showModal();
  $("reload").onclick = () => {
    $("preferences").close();
    menuCheckedAt = 0;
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
      if (!active || document.hidden) {
        await wakeLock?.release();
      } else if (!wakeLock || wakeLock.released) {
        wakeLock = await navigator.wakeLock.request("screen");
        if (!active || document.hidden) await wakeLock.release();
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
