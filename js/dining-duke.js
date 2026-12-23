(() => {
  "use strict";
  const $ = id => document.getElementById(id);
  const icon = name => `<svg aria-hidden="true"><use href="../assets/duke-icons.svg?v=20261223-4#${name}"/></svg>`;
  const esc = text => String(text).replaceAll("&", "&amp;").replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
  const torontoTime = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Toronto", hour: "numeric", minute: "2-digit"
  });
  const minute = 60000;
  const lateAfter = 15 * minute;
  const title = document.title;
  const prefKey = "ehwa_duke:" + QR_STORE + ":";
  const stations = document.querySelectorAll("[data-station]");
  let station = "food";
  let expandTable = false;
  let tickets = [];
  let servedTickets = [];
  let focusedId = null;
  let arrivals = [];
  const seenOrders = new Set();
  const freshOrders = new Map();
  let nextExpiry = Infinity;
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
  let nextMinute = 0;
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

  const servedLabel = () => $("language").value === "ko" ? "완료" : "Served";
  const servedCheck = () => `<span class="served-check" role="img" aria-label="${servedLabel()}">${icon("check")}</span>`;

  function lineMarkup(item, served) {
    const korean = $("language").value === "ko";
    const primary = korean ? item.ko : item.en;
    const secondary = korean ? item.en : item.ko;
    const alternate = primary && secondary && secondary !== primary;
    const options = item.options.map(option => {
      const kind = option.startsWith("Remove:") ? "removed" : "added";
      return `<div class="order-customization-line is-${kind}">${esc(option)}</div>`;
    }).join("");
    return `<div class="request-item-row${served ? " is-served" : ""}" data-cook="${item.method}" data-menu-type="${item.drink ? "drink" : "food"}">
      <strong class="quantity">${item.quantity}×</strong>
      <div class="request-item-row-copy">
        <span>${served ? servedCheck() : ""}${esc(primary || secondary || "Menu item")}</span>
        ${alternate ? `<small>${esc(secondary)}</small>` : ""}
        ${options}
        ${item.note ? noteMarkup(item.note) : ""}
      </div>
    </div>`;
  }

  const noteMarkup = note => note ? `<p class="request-note">${icon("note")}${esc(note)}</p>` : "";

  function tableMarkup({ orders, left, oldest }) {
    const first = orders[0];
    const label = (first.joined ? "Tables " : "Table ") + first.table;
    const isNew = first.status === "new";
    const served = first.status === "served";
    return `<article class="table-ticket ${first.joined ? "is-group" : "is-single"}">
      <div class="ticket-heading">
        <strong>${esc(label)}</strong>
        <span class="left">${served ? servedLabel() : left + " left"}</span>
        ${served ? "" : `<time class="age" data-time="${oldest}"><b></b></time>`}
      </div>
      ${orders.map(order => `
        <div class="request-card ${isNew ? "is-new" : ""}" data-order="${order.id}">
          <div class="ticket-meta">
            ${served ? servedLabel() : isNew ? "New" : "In progress"} · #${order.id}
            · ${Number.isFinite(order.at) ? torontoTime.format(order.at) : "—"}
            ${!served && orders.length > 1 ? `<time class="age" data-time="${order.at}"><b></b></time>` : ""}
          </div>
          <div class="request-items">${order.items.map(item => lineMarkup(item, served)).join("")}</div>
          ${noteMarkup(order.note)}
        </div>`).join("")}
    </article>`;
  }

  function displayName(item) {
    return ($("language").value === "ko" ? item.ko : item.en) || item.en || item.ko || "Menu item";
  }

  function dishMarkup(group) {
    const single = group.lines.length === 1;
    const heading = `<span class="dish-head">
      <strong>${esc(displayName(group.name))}</strong>
      ${group.quantity > 1 ? `<span class="dish-total">×${group.quantity}</span>` : ""}
    </span>`;
    return `<article class="dish${single ? " single" : ""}">
      ${single ? "" : heading}
      <div class="dish-portions">${group.lines.map(({ item, ticket }) => {
        const notes = [item.note, ticket.note].filter(Boolean);
        const extras = [...notes, item.options.join(" · ")].filter(Boolean);
        return `<button class="dish-line" data-ticket="${ticket.id}" data-order="${ticket.id}">
          ${single ? heading : ""}
          <span class="dish-source">
            <small>${ticket.status === "new" ? '<em title="New order">New</em> ' : ""}${esc(ticket.table)}</small>
            ${!single && item.quantity > 1 ? `<span class="portion">×${item.quantity}</span>` : ""}
            <time class="age" data-time="${ticket.at}"><b></b></time>
          </span>
          ${extras.length ? `<span class="prep-notes${notes.length ? " has-note" : ""}">${icon("note")}<span>${extras.map(esc).join("<br>")}</span></span>` : ""}
        </button>`;
      }).join("")}</div>
    </article>`;
  }

  function tableSummary({ orders, oldest, dishes, left }) {
    const first = orders[0];
    const flag = `<span class="memo-flag" title="Note" aria-label="Note">${icon("note")}</span>`;
    const summary = dishes.map(({ name, quantity, lines, served }) =>
      `<span class="table-item${served ? " is-served" : ""}">
        ${served ? servedCheck() : ""}
        <span class="item-name">${esc(displayName(name))}</span>
        ${!served && lines.some(({ item }) => item.note) ? flag : ""}
        ${quantity > 1 ? `<b>×${quantity}</b>` : ""}
      </span>`
    ).join("");
    return `<button class="table-summary${left ? "" : " all-served"}" data-ticket="${first.id}">
      <span class="table-info">
        <strong>${esc(first.table)}</strong>
        ${orders.some(order => order.note && order.status !== "served") ? flag : ""}
        ${left ? `<time class="age" data-time="${oldest}"><b></b></time>` : `<span class="done-label">${servedLabel()}</span>`}
      </span>
      <span class="table-items">${summary}</span>
    </button>`;
  }

  const screenMode = matchMedia("(min-width: 740px) and (min-height: 440px) and (orientation: landscape)");
  const zones = ["other", "fry", "tables"].map(id => ({
    id, body: $(id).querySelector(".zone-body"), count: $(id).querySelector(".zone-count"), html: ""
  }));

  // A table with a long list can use several columns under one heading.
  // Never clamp a menu name or split the table across different screens.
  function layoutTables(body, unit) {
    const cards = [...body.querySelectorAll(".table-summary")];
    if (!cards.length) return;
    const capacity = Math.max(1, Math.floor((body.clientWidth + 6) / (unit * 8 + 6)));
    const counts = cards.map(card => card.querySelector(".table-items").childElementCount);
    let perColumn = 6;
    const span = count => Math.min(capacity, Math.ceil(count / perColumn));
    const slots = () => counts.reduce((sum, count) => sum + span(count), 0);
    // Avoid a nearly empty final row for one especially busy table.
    while (slots() > capacity && cards.length <= capacity && perColumn < 9) perColumn++;
    const total = slots();
    const columns = total === capacity + 1 ? total : Math.min(capacity, Math.max(total, 4));
    body.style.setProperty("--across", columns);
    cards.forEach((card, i) => card.style.setProperty("--span", span(counts[i])));
  }

  // Keep every ticket on the board. Place a dish in the shortest column
  // and give very busy dishes extra width for their individual order clocks.
  function layoutDishes(body, unit, dense) {
    const cards = [...body.querySelectorAll(".dish")];
    if (!cards.length) return;
    const gap = dense ? 5 : 8;
    const min = unit * (dense ? 10.4 : 12.8);
    const columns = Math.min(cards.length, Math.max(1, Math.floor((body.clientWidth + gap) / (min + gap))));
    const width = (body.clientWidth + gap) / columns;
    const used = Array(columns).fill(0);
    const spans = cards.map(card => Math.min(columns, Math.ceil(card.lastElementChild.childElementCount / 6)));
    cards.forEach((card, i) => { card.style.width = (width * spans[i] - gap) + "px"; });
    const heights = cards.map(card => card.offsetHeight);
    cards.forEach((card, i) => {
      const span = spans[i];
      let top = Infinity;
      let col = 0;
      for (let j = 0; j <= columns - span; j++) {
        const y = Math.max(...used.slice(j, j + span));
        if (y < top) { top = y; col = j; }
      }
      card.style.left = width * col + "px";
      card.style.top = top + "px";
      used.fill(top + heights[i] + gap, col, col + span);
    });
    body.style.minHeight = (Math.max(...used) - gap) + "px";
  }

  function fitBoard() {
    if (!active || !zones[0].html) return;
    const board = $("board");
    board.style.removeProperty("zoom");
    for (const zone of zones) zone.body.style.removeProperty("min-height");
    if (!screenMode.matches) {
      delete board.dataset.fit;
      board.style.removeProperty("--unit");
      return;
    }
    const size = $("size").value;
    const normal = Math.min(20, Math.max(16, window.innerWidth * .013));
    const preferred = size === "large" ? 21 : size === "compact" ? 14 : normal;
    const kitchen = $("kitchen");
    function layout(unit, dense) {
      board.dataset.fit = dense ? "dense" : "normal";
      board.style.setProperty("--unit", unit + "px");
      layoutTables(zones[2].body, Math.max(11, unit * .86));
      layoutDishes(zones[0].body, unit, dense);
      layoutDishes(zones[1].body, unit, dense);
      return kitchen.offsetHeight <= window.innerHeight + 1;
    }
    // Tighten gaps before reducing the text size. Try a wider layout for
    // unusually heavy service. Beyond that the document grows without clipping.
    if (size !== "compact" && layout(preferred, false)) return;
    for (const unit of new Set([preferred, 18, 17, 16, 15, 14, 13, 12, 11])) {
      if (unit <= preferred && layout(unit, true)) return;
    }
    for (const zoom of [.9, .84, .78]) {
      board.style.zoom = zoom;
      if (layout(11, true)) return;
    }
  }

  function arrangeBoard() {
    const focused = document.activeElement;
    const focusedZone = focused?.closest(".zone-body");
    for (const zone of zones) zone.body.innerHTML = zone.html;
    highlightOrders();
    updateTimes();
    fitBoard();
    if (focusedZone && focused.dataset.ticket) {
      focusedZone.querySelector(`[data-ticket="${Number(focused.dataset.ticket)}"]`)?.focus({ preventScroll: true });
    }
  }

  window.addEventListener("resize", fitBoard);
  document.fonts?.ready.then(fitBoard);
  if (window.ResizeObserver) new ResizeObserver(fitBoard).observe($("warning"));

  function drawDetail() {
    const rows = expandTable ? [...tickets, ...servedTickets] : tickets;
    const ticket = rows.find(t => t.id === focusedId);
    if (!ticket) {
      $("focusTicket").close();
      return;
    }
    // Keep a tapped table's batches together, while a dish or alert opens one order.
    const detail = expandTable ? rows.filter(t => t.tableKey === ticket.tableKey) : [ticket];
    $("detail").innerHTML = DukeOrders.byTable(detail).map(tableMarkup).join("");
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
    $("otherTitle").textContent = korean ? "요리" : "Dishes";
    $("fryTitle").textContent = korean ? "튀김" : "Fryer";
    $("tablesTitle").textContent = korean ? "테이블별" : "Tables";
    if ($("sort").value === "recent") visible.reverse();
    let changedLayout = document.body.dataset.size !== $("size").value;
    document.body.dataset.size = $("size").value;
    document.title = scoped.length ? `(${scoped.length}) ${title}` : title;
    // Station and status filters affect the cooking queues only.
    const tableOrders = $("sort").value === "recent" ? [...tickets].reverse() : tickets;
    const board = DukeOrders.kitchenBoard(visible, [...tableOrders, ...servedTickets]);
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
    const korean = $("language").value === "ko";
    const recent = korean ? "방금" : "Now";
    let resized = false;
    // The wall clock and individual order minutes roll over at different times.
    nextMinute = now - now % minute + minute;
    $("clock").textContent = torontoTime.format(now);
    for (const age of document.querySelectorAll(".age")) {
      const start = Number(age.dataset.time);
      const minutes = Math.max(0, Math.floor((now - start) / minute));
      if (Number.isFinite(start)) nextMinute = Math.min(nextMinute, start + (minutes + 1) * minute);
      const label = age.querySelector("b");
      const next = !Number.isFinite(minutes) ? "—" : minutes === 0 ? recent : minutes + (korean ? "분" : "m");
      if (label.textContent === next) continue;
      if (label.textContent && (label.textContent === recent || label.textContent.length !== next.length)) resized = true;
      label.textContent = next;
      age.classList.toggle("late", now - start >= lateAfter);
    }
    if (resized) fitBoard();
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

  // Keep each ticket's original arrival time across board rebuilds and later batches.
  function highlightOrders(now = Date.now()) {
    if (!freshOrders.size) return;
    nextExpiry = Infinity;
    const pending = new Set(tickets.map(ticket => ticket.id));
    for (const [id, received] of freshOrders) {
      const until = received + 30000;
      if (now >= until || !pending.has(id)) freshOrders.delete(id);
      else nextExpiry = Math.min(nextExpiry, until);
    }
    for (const row of document.querySelectorAll("#board .dish-line[data-order]")) {
      const received = freshOrders.get(Number(row.dataset.order));
      const fresh = received !== undefined;
      if (row.classList.contains("is-fresh") === fresh) continue;
      // Resume the pulse at its original position when the board redraws.
      row.style.animationDelay = fresh ? `${Math.min(0, received - now)}ms` : "";
      row.classList.toggle("is-fresh", fresh);
    }
  }

  function announce() {
    const scoped = DukeOrders.station(tickets, station);
    const incoming = scoped.filter(t => !seenOrders.has(t.id));
    arrivals = arrivals.filter(id => scoped.some(t => t.id === id));
    if (incoming.length) {
      const now = Date.now();
      for (const ticket of incoming) freshOrders.set(ticket.id, now);
      highlightOrders(now);
      arrivals.push(...incoming.map(t => t.id));
      chime();
      clearTimeout(toastTimeout);
      toastTimeout = setTimeout(clearNotice, 12000);
    }
    if (!arrivals.length) return clearNotice();
    const latest = scoped.find(t => t.id === arrivals.at(-1));
    const korean = $("language").value === "ko";
    $("arrival").textContent = arrivals.length > 1
      ? (korean ? `새 주문 ${arrivals.length}건 →` : `${arrivals.length} new tickets →`)
      : `${korean ? "새 주문" : "New ticket"} · ${latest.table} →`;
    $("arrival").hidden = false;
  }

  function clearNotice() {
    clearTimeout(toastTimeout);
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
    // Use King's labels and tags for fryer routing, with the staff menu as a fallback.
    try {
      const endpoint = new URL(SUPABASE_CONFIG.url + "/rest/v1/menu_items");
      endpoint.search = new URLSearchParams({
        select: "id,category,label,tags",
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
    const ids = [...changed];
    // A table merge can change request ownership in the same batch as a
    // snapshot refresh. Re-read signaled orders even if the index stamp matches.
    const cached = full && ids.length ? orders?.filter(row => !changed.has(Number(row.id))) : orders;
    changed.clear();
    reconcile = false;
    try {
      const [nextOrders, nextSnapshot, nextSessions, nextMenu] = await Promise.all([
        DukeOrders.readOrders(rpc, cached, full ? null : ids),
        full ? rpc("get_dining_admin_snapshot") : snapshot,
        full ? rpc("get_dining_admin_qr_sessions", { p_session_ids: null, p_limit: 200 }) : sessions,
        reloadMenu ? loadMenu() : menu
      ]);
      if (!active) return;
      // An undo or a table returning after a sync is not a new order.
      for (const ticket of [...tickets, ...servedTickets]) seenOrders.add(ticket.id);
      const initial = !orders;
      if (reloadMenu && nextMenu) menuCheckedAt = Date.now();
      menu = nextMenu || menu;
      const service = DukeOrders.service(nextOrders, nextSnapshot, nextSessions, menu || new Map(), QR_STORE);
      tickets = service.pending;
      servedTickets = service.served;
      orders = nextOrders;
      snapshot = nextSnapshot;
      sessions = nextSessions;
      if (full) reconciledAt = Date.now();
      syncError = false;
      draw();
      if (!initial) announce();
    } catch (error) {
      if (!active) return;
      for (const id of ids) changed.add(id);
      syncError = true;
      window.ehwaReportError?.("dashboard-load", error);
      if (!orders) draw();
    } finally {
      reading = false;
      if (active) {
        updateConnection();
        if (!syncError && (changed.size || reconcile)) queueCheck(false);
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
    seenOrders.clear();
    freshOrders.clear();
    nextExpiry = Infinity;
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
    servedTickets = [];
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
      const now = Date.now();
      if (now >= nextExpiry) highlightOrders(now);
      if (now >= nextLate) draw();
      else if (now >= nextMinute) updateTimes();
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
