const SUPABASE_CONFIG = {
  url: "https://pzhzdjsjfdzbzkhnaxmc.supabase.co",
  anonKey: "sb_publishable_3Ox2JIQXVLwusT-xzIMJ4g_YXTR5q8e"
};
const STAFF_PIN_LOGIN_URL = `${SUPABASE_CONFIG.url}/functions/v1/dining-staff-pin-login`;
let staffSupabaseClient = null;
let staffSession = null;

function getStaffSupabaseClient() {
  if (staffSupabaseClient) return staffSupabaseClient;
  staffSupabaseClient = window.supabase.createClient(
    SUPABASE_CONFIG.url,
    SUPABASE_CONFIG.anonKey,
    {
      auth: {
        storageKey: DINING_STAFF_KEY,
        persistSession: true,
        autoRefreshToken: true,
        detectSessionInUrl: false
      }
    }
  );
  staffSupabaseClient.auth.onAuthStateChange((_event, session) => {
    staffSession = session;
  });
  return staffSupabaseClient;
}

async function verifyDiningAdmin(session) {
  if (!session?.access_token) return false;
  const response = await fetch(`${SUPABASE_CONFIG.url}/rest/v1/rpc/is_dining_admin`, {
    method: "POST",
    headers: {
      apikey: SUPABASE_CONFIG.anonKey,
      Authorization: `Bearer ${session.access_token}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ p_branch: QR_STORE })
  });
  return response.ok && (await response.json()) === true;
}

async function signOutStaffSession() {
  const client = getStaffSupabaseClient();
  try {
    await client.rpc("end_dining_staff_session");
  } catch (error) {
    console.warn("Could not revoke the staff PIN session", error);
  }
  await client.auth.signOut({ scope: "local" });
  staffSession = null;
}

async function signInWithStaffPin(pin) {
  const response = await fetch(STAFF_PIN_LOGIN_URL, {
    method: "POST",
    headers: {
      apikey: SUPABASE_CONFIG.anonKey,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ pin })
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(payload?.error || "Staff PIN sign-in failed");
  }

  const client = getStaffSupabaseClient();
  const { data, error } = await client.auth.verifyOtp({
    token_hash: payload.token_hash,
    type: payload.token_type || "email"
  });
  if (error) throw error;
  staffSession = data.session;

  const { data: activation, error: activationError } = await client.rpc(
    "activate_dining_staff_session",
    { p_challenge: payload.challenge }
  );
  if (activationError || !activation?.ok || !(await verifyDiningAdmin(staffSession))) {
    await signOutStaffSession();
    throw activationError || new Error("This PIN is not allowed to open Table.");
  }
  return staffSession;
}

async function getStaffHeaders({ json = false } = {}) {
  const { data, error } = await getStaffSupabaseClient().auth.getSession();
  if (error) throw error;
  staffSession = data.session;
  if (!staffSession || !(await verifyDiningAdmin(staffSession))) {
    throw new Error("Dining administrator access is required");
  }
  return {
    apikey: SUPABASE_CONFIG.anonKey,
    Authorization: `Bearer ${staffSession.access_token}`,
    ...(json ? { "Content-Type": "application/json" } : {})
  };
}

const TABLE_LAYOUTS_TABLE = "dining_table_layouts";
const FLOOR_LABELS = {
  overview: "All Areas",
  first: QR_STORE === "uptown" ? "map" : "1st Floor",
  second: "2nd Floor",
  patio: "Patio"
};
const MAP_ZONE_ORDER = ["first", "second", "patio"];
const MAP_ZONE_BOUNDS = {
  first: QR_STORE === "downtown" ? { x: 1, y: 2, w: 48.5, h: 96 } : { x: 2.2, y: 3.5, w: 59.5, h: 93 },
  second: QR_STORE === "downtown" ? { x: 50.5, y: 2, w: 48.5, h: 96 } : { x: 70.2, y: 3.5, w: 27.6, h: 42 },
  patio: { x: 70.2, y: 54.5, w: 27.6, h: 42 }
};
const OBSTACLE_LABELS = {
  wall: "Wall",
  pillar: "Pillar",
  bar: "Bar",
  door: "Door",
  window: "Window",
  stairs: "Stairs",
  service: "Service Station"
};
const DEFAULT_OBSTACLE_SIZES = {
  wall: [22, 4],
  pillar: [6, 9],
  bar: [22, 10],
  door: [10, 5],
  window: [18, 4],
  stairs: [16, 14],
  service: [14, 10]
};

const state = {
  zone: QR_STORE === "uptown" ? "first" : "overview",
  mode: "edit",
  snap: true,
  selectedId: null,
  pointer: null,
  tableOptions: [],
  layouts: new Map(),
  databaseAvailable: true,
  loadError: "",
  saving: false
};

function escapeHtml(value = "") {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function clamp(value, minimum, maximum) {
  return Math.min(maximum, Math.max(minimum, Number(value) || 0));
}

function roundValue(value) {
  const increment = state.snap ? 1 : 0.1;
  return Math.round(Number(value) / increment) * increment;
}

function createId(prefix = "item") {
  if (window.crypto?.randomUUID) return `${prefix}-${window.crypto.randomUUID()}`;
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
}

function getTableZone(tableCode) {
  if (QR_STORE === "uptown") return "first";
  const normalized = String(tableCode || "").trim().toUpperCase();
  if (normalized.startsWith("2")) return "second";
  if (normalized.startsWith("P")) return "patio";
  return "first";
}

function defaultLayout(zone) {
  const isOverview = zone === "overview";
  return {
    zone,
    width: isOverview ? 1600 : 1200,
    height: isOverview ? 900 : 800,
    items: isOverview
      ? MAP_ZONE_ORDER.map((targetZone) => normalizeItem({
          id: `overview-${targetZone}`,
          type: "obstacle",
          tableCode: "",
          label: FLOOR_LABELS[targetZone],
          obstacleKind: "service",
          shape: "rectangle",
          targetZone,
          ...MAP_ZONE_BOUNDS[targetZone],
          rotation: 0
        }))
      : [],
    revision: 0,
    updatedAt: "",
    dirty: false,
    undo: [],
    redo: []
  };
}

function currentLayout() {
  if (!state.layouts.has(state.zone)) {
    state.layouts.set(state.zone, defaultLayout(state.zone));
  }
  return state.layouts.get(state.zone);
}

function normalizeItem(item = {}, index = 0) {
  const type = item.type === "obstacle" ? "obstacle" : "table";
  const targetZone = MAP_ZONE_ORDER.includes(item.targetZone) ? item.targetZone : "";
  const defaultSize = type === "obstacle"
    ? (DEFAULT_OBSTACLE_SIZES[item.obstacleKind] || [14, 8])
    : [10, 9];
  return {
    id: String(item.id || createId(`${type}-${index}`)).slice(0, 80),
    type,
    tableCode: type === "table" ? String(item.tableCode || item.label || "").trim().slice(0, 40) : "",
    label: String(item.label || item.tableCode || (type === "obstacle" ? "Reference" : "Table")).trim().slice(0, 80),
    obstacleKind: type === "obstacle" && OBSTACLE_LABELS[item.obstacleKind] ? item.obstacleKind : "wall",
    shape: type === "table" && ["rectangle", "round", "booth"].includes(item.shape) ? item.shape : "rectangle",
    targetZone,
    seats: type === "table" ? clamp(item.seats || 4, 1, 20) : 0,
    x: clamp(item.x, 0, 98),
    y: clamp(item.y, 0, 98),
    w: clamp(item.w || defaultSize[0], 2, targetZone ? 98 : 80),
    h: clamp(item.h || defaultSize[1], 2, targetZone ? 98 : 80),
    rotation: clamp(item.rotation, -180, 180)
  };
}

function normalizeLayout(row = {}) {
  const zone = ["overview", "first", "second", "patio"].includes(row.zone) ? row.zone : "first";
  let items = row.items;
  if (typeof items === "string") {
    try {
      items = JSON.parse(items);
    } catch {
      items = [];
    }
  }
  return {
    zone,
    width: clamp(row.canvas_width || 1200, 600, 2400),
    height: clamp(row.canvas_height || 800, 400, 1800),
    items: Array.isArray(items) ? items.map(normalizeItem) : [],
    revision: Number(row.revision || 0),
    updatedAt: row.updated_at || "",
    dirty: false,
    undo: [],
    redo: []
  };
}

async function fetchTableOptions() {
  const { data, error } = await getStaffSupabaseClient().rpc("reservation_dashboard", {
    p_branch: QR_STORE, p_revision: null
  });
  if (error) throw error;
  return (data.tables || []).filter(Boolean)
    .sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
}

async function fetchLayouts() {
  const { url, anonKey } = SUPABASE_CONFIG;
  const endpoint = new URL(`${url}/rest/v1/${TABLE_LAYOUTS_TABLE}`);
  endpoint.searchParams.set("select", "id,branch,zone,canvas_width,canvas_height,items,revision,updated_at");
  endpoint.searchParams.set("branch", `eq.${QR_STORE}`);
  endpoint.searchParams.set("order", "zone.asc");
  const response = await fetch(endpoint.toString(), {
    headers: await getStaffHeaders()
  });
  if (!response.ok) {
    const body = await response.text();
    throw new Error(`Table layout storage is unavailable (${response.status}): ${body}`);
  }
  return (await response.json()).map(normalizeLayout);
}

function setSaveState(message, className = "") {
  const node = document.getElementById("saveState");
  node.textContent = message;
  node.className = `save-state ${className}`.trim();
}

function markDirty() {
  const layout = currentLayout();
  layout.dirty = true;
  setSaveState(`${FLOOR_LABELS[state.zone]} has unsaved changes`, "is-dirty");
  updateButtons();
}

function captureLayoutSnapshot(layout = currentLayout()) {
  return {
    width: layout.width,
    height: layout.height,
    items: clone(layout.items)
  };
}

function applyLayoutSnapshot(layout, snapshot) {
  layout.width = snapshot.width;
  layout.height = snapshot.height;
  layout.items = clone(snapshot.items);
}

function pushUndo(snapshot = null) {
  const layout = currentLayout();
  layout.undo.push(snapshot || captureLayoutSnapshot(layout));
  if (layout.undo.length > 80) layout.undo.shift();
  layout.redo = [];
}

function mutateLayout(mutator) {
  const layout = currentLayout();
  pushUndo();
  mutator(layout);
  markDirty();
  renderAll();
}

function undo() {
  const layout = currentLayout();
  const previous = layout.undo.pop();
  if (!previous) return;
  layout.redo.push(captureLayoutSnapshot(layout));
  applyLayoutSnapshot(layout, previous);
  if (!layout.items.some((item) => item.id === state.selectedId)) state.selectedId = null;
  markDirty();
  renderAll();
}

function redo() {
  const layout = currentLayout();
  const next = layout.redo.pop();
  if (!next) return;
  layout.undo.push(captureLayoutSnapshot(layout));
  applyLayoutSnapshot(layout, next);
  if (!layout.items.some((item) => item.id === state.selectedId)) state.selectedId = null;
  markDirty();
  renderAll();
}

function findOpenPosition(width = 10, height = 9) {
  const items = currentLayout().items;
  const index = items.length;
  const columns = 7;
  const x = 3 + (index % columns) * 13;
  const y = 4 + (Math.floor(index / columns) % 7) * 13;
  return {
    x: clamp(x, 0, 100 - width),
    y: clamp(y, 0, 100 - height)
  };
}

function placedTables() {
  return Array.from(state.layouts.values()).flatMap(layout =>
    layout.items.filter(item => item.type === "table")
  );
}

function hasTableCode(code, except = null) {
  return placedTables().some(item => item !== except &&
    item.tableCode.toLowerCase() === code.toLowerCase());
}

function addTable(tableCode) {
  if (state.zone === "overview" || state.mode !== "edit") return;
  const normalizedCode = String(tableCode || "").trim().toUpperCase().slice(0, 40);
  if (!normalizedCode) return;
  const existing = currentLayout().items.find(
    (item) => item.type === "table" && item.tableCode.toLowerCase() === normalizedCode.toLowerCase()
  );
  if (existing) {
    state.selectedId = existing.id;
    renderAll();
    return;
  }
  if (hasTableCode(normalizedCode)) {
    window.alert("That table code is already in use in another area.");
    return;
  }
  mutateLayout((layout) => {
    const position = findOpenPosition(10, 9);
    const item = normalizeItem({
      id: createId("table"),
      type: "table",
      tableCode: normalizedCode,
      label: normalizedCode,
      shape: "rectangle",
      seats: 4,
      x: position.x,
      y: position.y,
      w: 10,
      h: 9,
      rotation: 0
    });
    layout.items.push(item);
    state.selectedId = item.id;
  });
}

function addObstacle(kind) {
  if (state.zone === "overview" || state.mode !== "edit" || !OBSTACLE_LABELS[kind]) return;
  mutateLayout((layout) => {
    const [width, height] = DEFAULT_OBSTACLE_SIZES[kind];
    const position = findOpenPosition(width, height);
    const item = normalizeItem({
      id: createId("obstacle"),
      type: "obstacle",
      obstacleKind: kind,
      label: OBSTACLE_LABELS[kind],
      x: position.x,
      y: position.y,
      w: width,
      h: height,
      rotation: 0
    });
    layout.items.push(item);
    state.selectedId = item.id;
  });
}

function getUnplacedTableOptions() {
  const placed = new Set(placedTables().map(item => item.tableCode.toLowerCase()));
  return Array.from(new Map(
    state.tableOptions
      .filter((tableCode) => getTableZone(tableCode) === state.zone)
      .map((tableCode) => [String(tableCode).toLowerCase(), String(tableCode)])
  ).values()).filter((tableCode) => !placed.has(tableCode.toLowerCase()));
}

function placeAllTables() {
  if (state.zone === "overview" || state.mode !== "edit") return;
  const unplaced = getUnplacedTableOptions();
  if (!unplaced.length) return;
  mutateLayout((layout) => {
    const startIndex = layout.items.length;
    unplaced.forEach((tableCode, tableIndex) => {
      const index = startIndex + tableIndex;
      const columns = 7;
      const x = 3 + (index % columns) * 13;
      const y = 4 + (Math.floor(index / columns) % 7) * 13;
      layout.items.push(normalizeItem({
        id: createId("table"),
        type: "table",
        tableCode,
        label: tableCode,
        shape: "rectangle",
        seats: 4,
        x,
        y,
        w: 10,
        h: 9
      }));
    });
  });
}

function deleteSelected() {
  if (state.zone === "overview" || !state.selectedId || state.mode !== "edit") return;
  mutateLayout((layout) => {
    layout.items = layout.items.filter((item) => item.id !== state.selectedId);
    state.selectedId = null;
  });
}

function duplicateSelected() {
  if (state.zone === "overview") return;
  const selected = currentLayout().items.find((item) => item.id === state.selectedId);
  if (!selected || state.mode !== "edit") return;
  if (selected.type === "table") {
    const copyCode = window.prompt("Table code for the duplicate", `${selected.tableCode}-COPY`)?.trim().toUpperCase().slice(0, 40);
    if (!copyCode) return;
    if (hasTableCode(copyCode)) {
      window.alert("That table code is already in use at this location.");
      return;
    }
    mutateLayout((layout) => {
      const copy = normalizeItem({
        ...clone(selected),
        id: createId("table"),
        tableCode: copyCode,
        label: copyCode,
        x: clamp(selected.x + 3, 0, 100 - selected.w),
        y: clamp(selected.y + 3, 0, 100 - selected.h)
      });
      layout.items.push(copy);
      state.selectedId = copy.id;
    });
    return;
  }
  mutateLayout((layout) => {
    const copy = normalizeItem({
      ...clone(selected),
      id: createId("obstacle"),
      x: clamp(selected.x + 3, 0, 100 - selected.w),
      y: clamp(selected.y + 3, 0, 100 - selected.h)
    });
    layout.items.push(copy);
    state.selectedId = copy.id;
  });
}

function renderFloorTabs() {
  document.querySelectorAll("[data-zone]").forEach((button) => {
    const active = button.dataset.zone === state.zone;
    button.classList.toggle("is-active", active);
    button.setAttribute("aria-pressed", active ? "true" : "false");
  });
  const saveButton = document.getElementById("saveButton");
  saveButton.hidden = false;
  saveButton.textContent = `Save ${FLOOR_LABELS[state.zone]}`;
}

function renderPalette() {
  const list = document.getElementById("availableTables");
  if (state.zone === "overview") {
    list.innerHTML = '<p class="available-empty">Select an area on the map, then drag it to move or use its blue corner handle to resize. Open the area editor from the Inspector.</p>';
    document.getElementById("placeAllTables").disabled = true;
    document.querySelectorAll("[data-add-table], [data-obstacle], #addCustomTable").forEach((button) => {
      button.disabled = true;
    });
    return;
  }
  const available = getUnplacedTableOptions();
  list.innerHTML = available.length
    ? available.map((tableCode) => `
        <button class="available-table" type="button" data-add-table="${escapeHtml(tableCode)}">
          ${escapeHtml(tableCode)}
        </button>
      `).join("")
    : '<p class="available-empty">All tables for this floor are placed. You can still add a custom table code.</p>';
  document.getElementById("placeAllTables").disabled = !available.length || state.mode !== "edit";
  document.querySelectorAll("[data-add-table], [data-obstacle], #addCustomTable").forEach((button) => {
    button.disabled = state.mode !== "edit";
  });
}

function renderOverviewCanvas() {
  const canvas = document.getElementById("mapCanvas");
  const overviewLayout = currentLayout();
  let tableCount = 0;
  let obstacleCount = 0;
  let savedAreaCount = 0;
  const visibleZones = QR_STORE === "downtown" ? ["first", "second"] : MAP_ZONE_ORDER;
  const zoneMarkup = visibleZones.map((zone) => {
    const layout = state.layouts.get(zone) || defaultLayout(zone);
    const frame = overviewLayout.items.find((item) => item.targetZone === zone)
      || normalizeItem({
        id: `overview-${zone}`,
        type: "obstacle",
        label: FLOOR_LABELS[zone],
        obstacleKind: "service",
        targetZone: zone,
        ...MAP_ZONE_BOUNDS[zone]
      });
    const selected = frame.id === state.selectedId;
    const hasSavedMap = Boolean(layout.revision || layout.items.length);
    if (hasSavedMap) savedAreaCount += 1;
    const zoneTableCount = layout.items.filter((item) => item.type === "table").length;
    const zoneObstacleCount = layout.items.length - zoneTableCount;
    tableCount += zoneTableCount;
    obstacleCount += zoneObstacleCount;
    const itemMarkup = layout.items.filter(item => QR_STORE !== "downtown" || item.type === "table").map((item) => {
      const previewHeight = item.h * 0.8;
      const previewY = Math.min(17 + item.y * 0.8, 100 - previewHeight);
      const style = [
        `left:${item.x}%`,
        `top:${previewY}%`,
        `width:${item.w}%`,
        `height:${previewHeight}%`,
        `transform:rotate(${item.rotation}deg)`
      ].join(";");
      if (item.type === "table") {
        return `
          <span
            class="map-item table-item overview-map-item is-${escapeHtml(item.shape)}"
            style="${style}"
            aria-hidden="true"
          >
            <span class="table-label">${escapeHtml(item.label || item.tableCode)}</span>
          </span>
        `;
      }
      return `
        <span
          class="map-item obstacle-item overview-map-item"
          data-kind="${escapeHtml(item.obstacleKind)}"
          style="${style}"
          aria-hidden="true"
        >
          <span class="obstacle-label">${escapeHtml(item.label)}</span>
        </span>
      `;
    }).join("");
    const zoneStyle = `left:${frame.x}%;top:${frame.y}%;width:${frame.w}%;height:${frame.h}%`;
    return `
      <button
        class="overview-map-zone ${selected ? "is-selected" : ""}"
        type="button"
        data-item-id="${escapeHtml(frame.id)}"
        data-overview-zone="${escapeHtml(zone)}"
        style="${zoneStyle}"
        aria-label="Select ${escapeHtml(FLOOR_LABELS[zone])} area, ${zoneTableCount} tables"
      >
        <span class="overview-map-zone-heading">
          <strong>${escapeHtml(FLOOR_LABELS[zone])}</strong>
          <span>${hasSavedMap ? `revision ${layout.revision} · ${zoneTableCount} tables` : "not saved yet"}</span>
        </span>
        ${itemMarkup}
        ${state.mode === "edit" && selected ? '<span class="resize-handle" data-resize aria-hidden="true"></span>' : ""}
      </button>
    `;
  }).join("");
  canvas.style.aspectRatio = "16 / 9";
  canvas.classList.add("is-overview-map");
  canvas.classList.toggle("is-viewing", state.mode === "view");
  canvas.innerHTML = QR_STORE === "downtown" ? zoneMarkup : `
    ${zoneMarkup}
    <span class="overview-map-passage is-stairs" aria-hidden="true">2F<br>STAIRS &uarr;</span>
    <span class="overview-map-passage is-patio" aria-hidden="true">PATIO<br>PASSAGE &rarr;</span>
    <span class="overview-map-entrance" aria-hidden="true">MAIN ENTRANCE</span>
  `;
  document.getElementById("mapSummary").textContent =
    `${savedAreaCount} saved area${savedAreaCount === 1 ? "" : "s"} · ${tableCount} tables · ${obstacleCount} reference points`;
}

function renderCanvas() {
  if (state.zone === "overview") {
    renderOverviewCanvas();
    return;
  }
  const layout = currentLayout();
  const canvas = document.getElementById("mapCanvas");
  canvas.style.aspectRatio = `${layout.width} / ${layout.height}`;
  canvas.classList.remove("is-overview-map");
  canvas.classList.toggle("is-viewing", state.mode === "view");
  canvas.innerHTML = layout.items.length
    ? layout.items.map((item) => {
        const selected = item.id === state.selectedId;
        const style = [
          `left:${item.x}%`,
          `top:${item.y}%`,
          `width:${item.w}%`,
          `height:${item.h}%`,
          `transform:rotate(${item.rotation}deg)`
        ].join(";");
        if (item.type === "table") {
          return `
            <button
              class="map-item table-item is-${escapeHtml(item.shape)} ${selected ? "is-selected" : ""}"
              type="button"
              data-item-id="${escapeHtml(item.id)}"
              style="${style}"
              aria-label="Table ${escapeHtml(item.tableCode)}"
            >
              <span class="seat-dots" aria-hidden="true"></span>
              <span class="table-label">${escapeHtml(item.label || item.tableCode)}</span>
              ${state.mode === "edit" ? '<span class="resize-handle" data-resize aria-hidden="true"></span>' : ""}
            </button>
          `;
        }
        return `
          <button
            class="map-item obstacle-item ${selected ? "is-selected" : ""}"
            type="button"
            data-item-id="${escapeHtml(item.id)}"
            data-kind="${escapeHtml(item.obstacleKind)}"
            style="${style}"
            aria-label="${escapeHtml(item.label)}"
          >
            <span class="obstacle-label">${escapeHtml(item.label)}</span>
            ${state.mode === "edit" ? '<span class="resize-handle" data-resize aria-hidden="true"></span>' : ""}
          </button>
        `;
      }).join("")
    : '<div class="map-empty">Add tables from the left panel, then place walls and landmarks around them.</div>';

  const tableCount = layout.items.filter((item) => item.type === "table").length;
  const obstacleCount = layout.items.length - tableCount;
  document.getElementById("mapSummary").textContent =
    `${tableCount} table${tableCount === 1 ? "" : "s"} · ${obstacleCount} reference point${obstacleCount === 1 ? "" : "s"}`;
}

function fieldMarkup(label, field, value, options = {}) {
  if (options.choices) {
    return `
      <div class="field">
        <label for="field-${escapeHtml(field)}">${escapeHtml(label)}</label>
        <select id="field-${escapeHtml(field)}" data-item-field="${escapeHtml(field)}">
          ${options.choices.map(([choiceValue, choiceLabel]) => `
            <option value="${escapeHtml(choiceValue)}" ${String(choiceValue) === String(value) ? "selected" : ""}>
              ${escapeHtml(choiceLabel)}
            </option>
          `).join("")}
        </select>
      </div>
    `;
  }
  return `
    <div class="field">
      <label for="field-${escapeHtml(field)}">${escapeHtml(label)}</label>
      <input
        id="field-${escapeHtml(field)}"
        data-item-field="${escapeHtml(field)}"
        type="${options.type || "text"}"
        value="${escapeHtml(value)}"
        ${options.min !== undefined ? `min="${options.min}"` : ""}
        ${options.max !== undefined ? `max="${options.max}"` : ""}
        ${options.step !== undefined ? `step="${options.step}"` : ""}
        ${options.maxlength ? `maxlength="${options.maxlength}"` : ""}
      />
    </div>
  `;
}

function renderInspector() {
  const inspector = document.getElementById("inspector");
  if (state.zone === "overview") {
    const layout = currentLayout();
    const item = layout.items.find((candidate) => candidate.id === state.selectedId);
    if (item?.targetZone) {
      inspector.innerHTML = `
        <div>
          <span class="section-label">${escapeHtml(FLOOR_LABELS[item.targetZone])} area</span>
          <p class="inspector-placeholder">Drag the colored area to move it, or drag the blue corner handle to resize it.</p>
        </div>
        <div>
          <span class="section-label">Position and size (%)</span>
          <div class="field-grid">
            ${fieldMarkup("Left", "x", item.x, { type: "number", min: 0, max: 98, step: 0.1 })}
            ${fieldMarkup("Top", "y", item.y, { type: "number", min: 0, max: 98, step: 0.1 })}
            ${fieldMarkup("Width", "w", item.w, { type: "number", min: 2, max: 98, step: 0.1 })}
            ${fieldMarkup("Height", "h", item.h, { type: "number", min: 2, max: 98, step: 0.1 })}
          </div>
          <div class="inspector-actions">
            <button type="button" data-open-zone="${escapeHtml(item.targetZone)}">Edit ${escapeHtml(FLOOR_LABELS[item.targetZone])} tables</button>
          </div>
        </div>
        <p class="connection-note ${state.databaseAvailable ? "" : "is-error"}">
          ${state.databaseAvailable
            ? "Save All Areas to apply this position in Queen."
            : "Map storage is unavailable. Check the Supabase connection before editing."}
        </p>
      `;
      return;
    }
    inspector.innerHTML = `
      <div>
        <span class="section-label">Whole-store layout</span>
        <p class="inspector-placeholder">Select a colored area. Drag it to change position, then use the blue corner handle or exact fields to change its size.</p>
      </div>
      <div>
        <span class="section-label">How saving works</span>
        <p class="connection-note ${state.databaseAvailable ? "" : "is-error"}">
          ${state.databaseAvailable
            ? "Area positions save together in All Areas. Table placement still saves separately inside each area."
            : "Map storage is unavailable. Check the Supabase connection before editing."}
        </p>
      </div>
    `;
    return;
  }
  const layout = currentLayout();
  const item = layout.items.find((candidate) => candidate.id === state.selectedId);
  if (!item) {
    inspector.innerHTML = `
      <div>
        <span class="section-label">Map size</span>
        <div class="map-settings">
          ${fieldMarkup("Width", "canvasWidth", layout.width, { type: "number", min: 600, max: 2400, step: 50 })}
          ${fieldMarkup("Height", "canvasHeight", layout.height, { type: "number", min: 400, max: 1800, step: 50 })}
        </div>
        <p class="inspector-placeholder">Select a table or reference point on the map to edit it.</p>
      </div>
      <div>
        <span class="section-label">Shortcuts</span>
        <ul class="shortcut-list">
          <li><kbd>Arrows</kbd> Move selected item</li>
          <li><kbd>Delete</kbd> Remove selected item</li>
          <li><kbd>Ctrl + Z</kbd> Undo</li>
          <li><kbd>Ctrl + S</kbd> Save current floor</li>
        </ul>
        <p class="connection-note ${state.databaseAvailable ? "" : "is-error"}">
          ${state.databaseAvailable
            ? "Saved maps are shared with Queen Table Status."
            : "Layout storage unavailable. Refresh or contact your manager."}
        </p>
      </div>
    `;
    return;
  }

  const tableChoices = Array.from(new Map([
    [item.tableCode?.toLowerCase(), item.tableCode],
    ...state.tableOptions
      .filter((tableCode) => getTableZone(tableCode) === state.zone)
      .map((tableCode) => [tableCode.toLowerCase(), tableCode])
  ])).filter(([key]) => key).map(([, value]) => [value, value]);

  inspector.innerHTML = `
    <div>
      <span class="section-label">${item.type === "table" ? "Table" : "Reference point"}</span>
      ${item.type === "table"
        ? fieldMarkup("Table code", "tableCode", item.tableCode, { choices: tableChoices })
        : fieldMarkup("Type", "obstacleKind", item.obstacleKind, {
            choices: Object.entries(OBSTACLE_LABELS)
          })}
      ${fieldMarkup("Visible label", "label", item.label, { maxlength: 80 })}
      ${item.type === "table"
        ? `
            <div class="field-grid">
              ${fieldMarkup("Shape", "shape", item.shape, {
                choices: [["rectangle", "Rectangle"], ["round", "Round"], ["booth", "Booth"]]
              })}
              ${fieldMarkup("Seats", "seats", item.seats, { type: "number", min: 1, max: 20, step: 1 })}
            </div>
          `
        : ""}
    </div>
    <div>
      <span class="section-label">Position and size (%)</span>
      <div class="field-grid">
        ${fieldMarkup("Left", "x", item.x, { type: "number", min: 0, max: 98, step: 0.1 })}
        ${fieldMarkup("Top", "y", item.y, { type: "number", min: 0, max: 98, step: 0.1 })}
        ${fieldMarkup("Width", "w", item.w, { type: "number", min: 2, max: 80, step: 0.1 })}
        ${fieldMarkup("Height", "h", item.h, { type: "number", min: 2, max: 80, step: 0.1 })}
      </div>
      ${fieldMarkup("Rotation", "rotation", item.rotation, { type: "number", min: -180, max: 180, step: 1 })}
      <div class="inspector-actions">
        <button type="button" data-duplicate-item>Duplicate</button>
        <button class="danger" type="button" data-delete-item>Delete</button>
      </div>
    </div>
  `;
}

function updateButtons() {
  const layout = currentLayout();
  document.getElementById("undoButton").disabled = !layout.undo.length || state.mode !== "edit";
  document.getElementById("redoButton").disabled = !layout.redo.length || state.mode !== "edit";
  document.getElementById("saveButton").disabled = state.saving || !state.databaseAvailable;
  document.getElementById("reloadButton").disabled = state.saving || !state.databaseAvailable;
  document.getElementById("snapButton").disabled = false;
  document.getElementById("snapButton").classList.toggle("is-active", state.snap);
  document.getElementById("snapButton").setAttribute("aria-pressed", state.snap ? "true" : "false");
  const modeToggle = document.getElementById("modeToggle");
  modeToggle.disabled = false;
  modeToggle.textContent = state.mode === "edit" ? "Edit mode" : "Preview";
  modeToggle.classList.toggle("is-active", state.mode === "edit");
}

function renderAll() {
  document.querySelector(".editor-shell")?.classList.toggle("is-overview", state.zone === "overview");
  renderFloorTabs();
  renderPalette();
  renderCanvas();
  renderInspector();
  updateButtons();
}

async function saveCurrentLayout() {
  if (state.saving || !state.databaseAvailable) return;
  const layout = currentLayout();
  const zone = layout.zone;
  state.saving = true;
  setSaveState(`Saving ${FLOOR_LABELS[state.zone]}…`);
  updateButtons();
  try {
    const { url, anonKey } = SUPABASE_CONFIG;
    const response = await fetch(`${url}/rest/v1/rpc/save_dining_table_layout`, {
      method: "POST",
      headers: await getStaffHeaders({ json: true }),
      body: JSON.stringify({
        p_branch: QR_STORE,
        p_zone: zone,
        p_canvas_width: Math.round(layout.width),
        p_canvas_height: Math.round(layout.height),
        p_items: layout.items
      })
    });
    if (!response.ok) {
      throw new Error(`Save failed (${response.status}): ${await response.text()}`);
    }
    const saved = await response.json();
    const normalized = normalizeLayout(Array.isArray(saved) ? saved[0] : saved);
    normalized.undo = layout.undo;
    normalized.redo = [];
    state.layouts.set(zone, normalized);
    if (state.zone === zone) setSaveState(`${FLOOR_LABELS[zone]} saved · revision ${normalized.revision}`, "is-saved");
  } catch (error) {
    window.ehwaReportError?.("table-save", error);
    console.error(error);
    setSaveState("Map was not saved. Check Supabase setup.", "is-error");
  } finally {
    state.saving = false;
    renderAll();
  }
}

async function reloadCurrentLayout() {
  const layout = currentLayout();
  if (layout.dirty && !window.confirm(`Discard unsaved changes in ${FLOOR_LABELS[state.zone]}?`)) return;
  setSaveState(`Reloading ${FLOOR_LABELS[state.zone]}…`);
  try {
    const layouts = await fetchLayouts();
    if (state.zone !== layout.zone) return;
    const saved = layouts.find((candidate) => candidate.zone === state.zone) || defaultLayout(state.zone);
    state.layouts.set(state.zone, saved);
    state.selectedId = null;
    state.databaseAvailable = true;
    setSaveState(saved.revision ? `${FLOOR_LABELS[state.zone]} loaded · revision ${saved.revision}` : "No saved map yet");
  } catch (error) {
    window.ehwaReportError?.("table-load", error);
    console.error(error);
    state.databaseAvailable = false;
    setSaveState("Could not reload map storage", "is-error");
  }
  renderAll();
}

function selectZone(zone) {
  if (!FLOOR_LABELS[zone] || zone === state.zone) return;
  state.zone = zone;
  state.selectedId = null;
  const layout = currentLayout();
  setSaveState(
    layout.dirty
      ? `${FLOOR_LABELS[zone]} has unsaved changes`
      : layout.revision
        ? `${FLOOR_LABELS[zone]} loaded · revision ${layout.revision}`
        : "No saved map yet",
    layout.dirty ? "is-dirty" : ""
  );
  renderAll();
}

function updateItemField(field, rawValue) {
  const layout = currentLayout();
  const item = layout.items.find((candidate) => candidate.id === state.selectedId);
  if (!item || state.mode !== "edit") return;
  pushUndo();

  if (["x", "y", "w", "h", "rotation", "seats"].includes(field)) {
    const overviewSizeMaximum = state.zone === "overview" ? 98 : 80;
    const ranges = {
      x: [0, 98],
      y: [0, 98],
      w: [2, overviewSizeMaximum],
      h: [2, overviewSizeMaximum],
      rotation: [-180, 180],
      seats: [1, 20]
    };
    item[field] = clamp(rawValue, ranges[field][0], ranges[field][1]);
    if (field === "x") item.x = Math.min(item.x, 100 - item.w);
    if (field === "y") item.y = Math.min(item.y, 100 - item.h);
    if (field === "w") item.w = Math.min(item.w, 100 - item.x);
    if (field === "h") item.h = Math.min(item.h, 100 - item.y);
  } else if (field === "tableCode") {
    const nextCode = String(rawValue || "").trim().toUpperCase().slice(0, 40);
    const duplicate = hasTableCode(nextCode, item);
    if (!nextCode || duplicate) {
      layout.undo.pop();
      window.alert(duplicate ? "That table code is already in use at this location." : "Table code cannot be empty.");
      renderInspector();
      return;
    }
    const oldCode = item.tableCode;
    item.tableCode = nextCode;
    if (!item.label || item.label === oldCode) item.label = nextCode;
  } else if (field === "label") {
    item.label = String(rawValue || "").trim().slice(0, 80);
  } else if (field === "shape" && ["rectangle", "round", "booth"].includes(rawValue)) {
    item.shape = rawValue;
  } else if (field === "obstacleKind" && OBSTACLE_LABELS[rawValue]) {
    const oldDefault = OBSTACLE_LABELS[item.obstacleKind];
    item.obstacleKind = rawValue;
    if (!item.label || item.label === oldDefault) item.label = OBSTACLE_LABELS[rawValue];
  }
  markDirty();
  renderAll();
}

function updateCanvasField(field, rawValue) {
  if (state.mode !== "edit") return;
  const layout = currentLayout();
  pushUndo();
  if (field === "canvasWidth") layout.width = clamp(rawValue, 600, 2400);
  if (field === "canvasHeight") layout.height = clamp(rawValue, 400, 1800);
  markDirty();
  renderAll();
}

function pointerPercent(event) {
  const rect = document.getElementById("mapCanvas").getBoundingClientRect();
  return {
    x: ((event.clientX - rect.left) / rect.width) * 100,
    y: ((event.clientY - rect.top) / rect.height) * 100
  };
}

function beginPointerInteraction(event) {
  if (QR_STORE === "downtown" && state.zone === "overview" && (state.mode === "view" || event.pointerType === "touch" || matchMedia("(max-width: 700px)").matches)) return;
  const target = event.target.closest("[data-item-id]");
  if (!target) {
    if (event.target.id === "mapCanvas") {
      state.selectedId = null;
      renderAll();
    }
    return;
  }
  const item = currentLayout().items.find((candidate) => candidate.id === target.dataset.itemId);
  if (!item) return;
  state.selectedId = item.id;
  renderAll();
  if (state.mode !== "edit") return;

  event.preventDefault();
  const point = pointerPercent(event);
  state.pointer = {
    pointerId: event.pointerId,
    action: event.target.closest("[data-resize]") ? "resize" : "move",
    itemId: item.id,
    startPoint: point,
    startItem: clone(item),
    beforeSnapshot: captureLayoutSnapshot(),
    moved: false
  };
  document.getElementById("mapCanvas").setPointerCapture?.(event.pointerId);
}

function movePointerInteraction(event) {
  if (!state.pointer || event.pointerId !== state.pointer.pointerId) return;
  const layout = currentLayout();
  const item = layout.items.find((candidate) => candidate.id === state.pointer.itemId);
  if (!item) return;
  const point = pointerPercent(event);
  const deltaX = point.x - state.pointer.startPoint.x;
  const deltaY = point.y - state.pointer.startPoint.y;
  state.pointer.moved = state.pointer.moved || Math.abs(deltaX) > 0.15 || Math.abs(deltaY) > 0.15;

  if (state.pointer.action === "move") {
    item.x = clamp(roundValue(state.pointer.startItem.x + deltaX), 0, 100 - item.w);
    item.y = clamp(roundValue(state.pointer.startItem.y + deltaY), 0, 100 - item.h);
  } else {
    item.w = clamp(roundValue(state.pointer.startItem.w + deltaX), 2, 100 - item.x);
    item.h = clamp(roundValue(state.pointer.startItem.h + deltaY), 2, 100 - item.y);
  }
  renderCanvas();
}

function endPointerInteraction(event) {
  if (!state.pointer || event.pointerId !== state.pointer.pointerId) return;
  const { startItem, moved, action } = state.pointer;
  if (QR_STORE === "downtown" && startItem.targetZone && action === "move" && !moved && event.type === "pointerup") {
    state.pointer = null;
    selectZone(startItem.targetZone);
    return;
  }
  if (state.pointer.moved) {
    pushUndo(state.pointer.beforeSnapshot);
    markDirty();
  }
  state.pointer = null;
  renderAll();
}

async function bootstrap() {
  setSaveState("Loading tables and saved maps");
  const [tableResult, layoutResult] = await Promise.allSettled([
    fetchTableOptions(),
    fetchLayouts()
  ]);

  if (tableResult.status === "fulfilled") {
    state.tableOptions = tableResult.value;
  } else {
    console.error(tableResult.reason);
    state.loadError = "Could not load tables for this location.";
  }

  if (layoutResult.status === "fulfilled") {
    layoutResult.value.forEach((layout) => state.layouts.set(layout.zone, layout));
    state.databaseAvailable = true;
  } else {
    console.error(layoutResult.reason);
    state.databaseAvailable = false;
    state.loadError = "Layout storage unavailable. Refresh or contact your manager.";
  }

  if (QR_STORE === "uptown") {
    // Keep saved custom tables available for re-adding after removal.
    const savedCodes = currentLayout().items.filter(item => item.type === "table").map(item => item.tableCode);
    state.tableOptions = [...new Set([...state.tableOptions, ...savedCodes])];
  } else {
    ["overview", "first", "second", "patio"].forEach((zone) => {
      if (!state.layouts.has(zone)) state.layouts.set(zone, defaultLayout(zone));
    });
  }

  if (!state.databaseAvailable) {
    setSaveState("Could not load saved layouts", "is-error");
  } else {
    const layout = currentLayout();
    const title = QR_STORE === "uptown" ? "Uptown map" : "All Areas";
    setSaveState(
      layout.revision ? `${title} loaded · revision ${layout.revision}` : `${title} is ready to save`,
      "is-saved"
    );
  }
  renderAll();
}

document.getElementById("floorTabs")?.addEventListener("click", (event) => {
  const button = event.target.closest("[data-zone]");
  if (button) selectZone(button.dataset.zone);
});

document.getElementById("availableTables").addEventListener("click", (event) => {
  const button = event.target.closest("[data-add-table]");
  if (button) addTable(button.dataset.addTable);
});

document.getElementById("addCustomTable").addEventListener("click", () => {
  const input = document.getElementById("customTableCode");
  addTable(input.value);
  input.value = "";
});

document.getElementById("customTableCode").addEventListener("keydown", (event) => {
  if (event.key !== "Enter") return;
  event.preventDefault();
  document.getElementById("addCustomTable").click();
});

document.getElementById("placeAllTables").addEventListener("click", placeAllTables);

document.getElementById("obstaclePalette").addEventListener("click", (event) => {
  const button = event.target.closest("[data-obstacle]");
  if (button) addObstacle(button.dataset.obstacle);
});

document.getElementById("inspector").addEventListener("change", (event) => {
  const itemField = event.target.dataset.itemField;
  if (!itemField) return;
  if (itemField === "canvasWidth" || itemField === "canvasHeight") {
    updateCanvasField(itemField, event.target.value);
  } else {
    updateItemField(itemField, event.target.value);
  }
});

document.getElementById("inspector").addEventListener("click", (event) => {
  const openZone = event.target.closest("[data-open-zone]");
  if (openZone) {
    selectZone(openZone.dataset.openZone);
    return;
  }
  if (event.target.closest("[data-delete-item]")) deleteSelected();
  if (event.target.closest("[data-duplicate-item]")) duplicateSelected();
});

const mapCanvas = document.getElementById("mapCanvas");
if (QR_STORE === "downtown") {
  // Pointer capture can retarget a table drag's click to the canvas.
  let startedOnBackground = false;
  mapCanvas.addEventListener("pointerdown", (event) => {
    startedOnBackground = event.target === mapCanvas && state.zone !== "overview";
  });
  mapCanvas.addEventListener("click", (event) => {
    const area = event.target.closest("[data-overview-zone]");
    if (area) selectZone(area.dataset.overviewZone);
    else if (startedOnBackground && event.target === mapCanvas) selectZone("overview");
    startedOnBackground = false;
  });
}
mapCanvas.addEventListener("pointerdown", beginPointerInteraction);
mapCanvas.addEventListener("pointermove", movePointerInteraction);
mapCanvas.addEventListener("pointerup", endPointerInteraction);
mapCanvas.addEventListener("pointercancel", endPointerInteraction);

document.getElementById("undoButton").addEventListener("click", undo);
document.getElementById("redoButton").addEventListener("click", redo);
document.getElementById("saveButton").addEventListener("click", saveCurrentLayout);
document.getElementById("reloadButton").addEventListener("click", reloadCurrentLayout);
document.getElementById("snapButton").addEventListener("click", () => {
  state.snap = !state.snap;
  updateButtons();
});
document.getElementById("modeToggle").addEventListener("click", () => {
  state.mode = state.mode === "edit" ? "view" : "edit";
  state.selectedId = null;
  renderAll();
});

document.addEventListener("keydown", (event) => {
  const activeTag = document.activeElement?.tagName;
  if (["INPUT", "SELECT", "TEXTAREA"].includes(activeTag)) return;
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") {
    event.preventDefault();
    saveCurrentLayout();
    return;
  }
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "z") {
    event.preventDefault();
    if (event.shiftKey) redo();
    else undo();
    return;
  }
  if (event.key === "Delete" || event.key === "Backspace") {
    event.preventDefault();
    deleteSelected();
    return;
  }
  const directions = {
    ArrowLeft: [-1, 0],
    ArrowRight: [1, 0],
    ArrowUp: [0, -1],
    ArrowDown: [0, 1]
  };
  if (!directions[event.key] || !state.selectedId || state.mode !== "edit") return;
  event.preventDefault();
  const [deltaX, deltaY] = directions[event.key];
  mutateLayout((layout) => {
    const item = layout.items.find((candidate) => candidate.id === state.selectedId);
    if (!item) return;
    const step = event.shiftKey ? 5 : 1;
    item.x = clamp(roundValue(item.x + deltaX * step), 0, 100 - item.w);
    item.y = clamp(roundValue(item.y + deltaY * step), 0, 100 - item.h);
  });
});

window.addEventListener("beforeunload", (event) => {
  if (![...state.layouts.values()].some((layout) => layout.dirty)) return;
  event.preventDefault();
  event.returnValue = "";
});

document.getElementById("staffAuthForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  const status = document.getElementById("staffAuthStatus");
  const submitButton = event.currentTarget.querySelector('button[type="submit"]');
  const pinInput = document.getElementById("staffAuthPin");
  const pin = pinInput.value.replace(/\D/g, "");
  if (!/^\d{4}$/.test(pin)) {
    status.textContent = "Enter a 4-digit PIN.";
    pinInput.focus();
    return;
  }
  status.textContent = "Signing in…";
  submitButton.disabled = true;
  try {
    await signInWithStaffPin(pin);
    document.getElementById("staffAuthGate").hidden = true;
    await bootstrap();
  } catch (error) {
    console.error("Staff sign in failed", error);
    status.textContent = error?.message || "Sign in failed.";
    pinInput.value = "";
    pinInput.focus();
  } finally {
    submitButton.disabled = false;
  }
});
document.getElementById("staffAuthPin").addEventListener("input", (event) => {
  event.currentTarget.value = event.currentTarget.value.replace(/\D/g, "").slice(0, 4);
});
document.getElementById("staffLogoutBtn").addEventListener("click", async (event) => {
  event.currentTarget.disabled = true;
  try {
    await signOutStaffSession();
  } finally {
    window.location.reload();
  }
});

(async () => {
  try {
    const { data, error } = await getStaffSupabaseClient().auth.getSession();
    if (error) throw error;
    staffSession = data.session;
    if (staffSession && await verifyDiningAdmin(staffSession)) {
      document.getElementById("staffAuthGate").hidden = true;
      await bootstrap();
      return;
    }
    if (staffSession) await getStaffSupabaseClient().auth.signOut({ scope: "local" });
  } catch (error) {
    console.error("Staff session check failed", error);
    document.getElementById("staffAuthStatus").textContent = "Could not verify the staff session.";
  }
  document.getElementById("staffAuthGate").hidden = false;
})();
