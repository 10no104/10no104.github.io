const branchLabel = QR_STORE_LABEL;

const SUPABASE_CONFIG = {
  url: "https://pzhzdjsjfdzbzkhnaxmc.supabase.co",
  anonKey: "sb_publishable_3Ox2JIQXVLwusT-xzIMJ4g_YXTR5q8e"
};
const STAFF_PIN_LOGIN_URL = `${SUPABASE_CONFIG.url}/functions/v1/dining-staff-pin-login`;
const DINING_REQUESTS_TABLE = "dining_requests";
const DINING_QR_SESSIONS_TABLE = "dining_qr_sessions";
const DINING_TABLE_LAYOUTS_TABLE = "dining_table_layouts";
const TABLE_MAP_ZONE_ORDER = ["first", "second", "patio"];
const TABLE_MAP_ZONE_META = {
  first: {
    label: "1st Floor",
    shortLabel: "1F",
    description: "Main dining room"
  },
  second: {
    label: "2nd Floor",
    shortLabel: "2F",
    description: "Upper dining room"
  },
  patio: {
    label: "Patio",
    shortLabel: "PT",
    description: "Outdoor seating"
  }
};
const TABLE_MAP_STORE_ZONE_BOUNDS = {
  first: { x: 2.2, y: 3.5, w: 59.5, h: 93 },
  second: { x: 70.2, y: 3.5, w: 27.6, h: 42 },
  patio: { x: 70.2, y: 54.5, w: 27.6, h: 42 }
};
const RESERVATION_REFRESH_MS = 5000;
const DINING_REALTIME_DEBOUNCE_MS = 350;
const DINING_SAFETY_REFRESH_MS = 5 * 60 * 1000;
const ORDER_ALARM_REPEAT_MS = 2200;
const DEFAULT_DOCUMENT_TITLE = document.title;
let orderAlarmAudioContext = null;
let orderAlarmIntervalHandle = null;
let staffSupabaseClient = null;
let staffSession = null;
let staffAppStarted = false;
let staffLocked = false;

function getStaffSupabaseClient() {
  if (staffSupabaseClient) return staffSupabaseClient;
  if (!window.supabase?.createClient) throw new Error("Supabase client did not load");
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
    if (!session && staffAppStarted) {
      // Leave the auth callback before removing realtime subscriptions.
      setTimeout(() => { if (!staffSession) lockStaffDashboard(); }, 0);
    }
  });
  return staffSupabaseClient;
}

function lockStaffDashboard() {
  if (staffLocked || !staffAppStarted) return;
  staffLocked = true;
  staffAppStarted = false;
  window.clearInterval(state.reservationRefreshHandle);
  document.getElementById("staffAuthGate").hidden = false;
  document.getElementById("staffAuthStatus").textContent = "Staff access expired. Enter your PIN again.";
  document.getElementById("staffAuthPin").value = "";
  document.querySelectorAll("dialog[open]").forEach(dialog => dialog.close());
  document.querySelector(".shell").inert = true;
  state.orderAlarmUnlocked = false;
  stopOrderAlarm();
  stopDiningRealtime();
  queenReservations.stop();
  document.getElementById("staffAuthPin").focus();
}

async function renewStaffToken() {
  const { data, error } = await getStaffSupabaseClient().auth.refreshSession();
  if (error) {
    if ([400, 401, 403].includes(error.status)) return null;
    throw error;
  }
  return data.session?.access_token;
}

// A dashboard refresh issues several reads together. Only share an unfinished
// permission check for this exact session, never a previous authorization.
const pendingAdminChecks = new Map();
function verifyDiningAdmin(session) {
  const token = session?.access_token;
  if (!token) return Promise.resolve(false);
  if (!pendingAdminChecks.has(token)) {
    pendingAdminChecks.set(token, checkDiningAdmin(session).finally(() => pendingAdminChecks.delete(token)));
  }
  return pendingAdminChecks.get(token);
}

async function checkDiningAdmin(session) {
  if (!session?.access_token) return false;
  const response = await fetch(`${SUPABASE_CONFIG.url}/rest/v1/rpc/is_dining_admin`, {
    method: "POST",
    headers: {
      apikey: SUPABASE_CONFIG.anonKey,
      Authorization: `Bearer ${session.access_token}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ p_branch: branchLabel.toLowerCase() })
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
    throw activationError || new Error("This PIN cannot open Queen at this location.");
  }
  return staffSession;
}

async function requireStaffSession() {
  if (staffLocked) throw new Error("Staff sign-in required");
  const client = getStaffSupabaseClient();
  const { data, error } = await client.auth.getSession();
  if (error) throw error;
  staffSession = data.session;
  if (!staffSession?.access_token || !(await verifyDiningAdmin(staffSession))) {
    throw new Error("Dining administrator access is required");
  }
  return staffSession;
}

async function getStaffApiHeaders({ json = false } = {}) {
  const session = await requireStaffSession();
  return {
    apikey: SUPABASE_CONFIG.anonKey,
    Authorization: `Bearer ${session.access_token}`,
    ...(json ? { "Content-Type": "application/json" } : {})
  };
}

async function startAuthorizedAdmin() {
  // Rebuild the full dashboard after a new PIN login, including all subscriptions.
  if (staffLocked) return window.location.reload();
  if (staffAppStarted) return;
  staffAppStarted = true;
  document.getElementById("staffAuthGate").hidden = true;
  // Reservation availability is independent of the dining and table requests.
  renderReservations();
  void performAutoRefresh();
  state.reservationRefreshHandle = window.setInterval(
    () => {
      if (!queenReservations.canSkipPoll()) void performAutoRefresh();
    },
    RESERVATION_REFRESH_MS
  );
  await refreshBusinessDay();
  if (staffLocked) return;
  await bootstrapAdmin();
  if (staffLocked) return;
  queenReservations.watch(getStaffSupabaseClient());
  await startDiningRealtime();
  if (staffLocked) return stopDiningRealtime();
  startDiningSafetyRefresh();
}

async function initializeStaffAuth() {
  const status = document.getElementById("staffAuthStatus");
  try {
    const client = getStaffSupabaseClient();
    const { data, error } = await client.auth.getSession();
    if (error) throw error;
    staffSession = data.session;
    if (staffSession && await verifyDiningAdmin(staffSession)) {
      await startAuthorizedAdmin();
      return;
    }
    if (staffSession) await client.auth.signOut({ scope: "local" });
  } catch (error) {
    console.error("Staff session check failed", error);
    status.textContent = "Could not verify the staff session.";
  }
  document.getElementById("staffAuthGate").hidden = false;
}

function getDeviceDateValue(value = new Date()) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

const torontoClock = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/Toronto", hourCycle: "h23",
  year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit"
});

function getBusinessDateValue(value = new Date()) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const { year, month, day, hour } = Object.fromEntries(
    torontoClock.formatToParts(date).map(({ type, value }) => [type, Number(value)])
  );
  // Subtract from Toronto wall time so the cutoff stays at 06:00 across DST.
  return new Date(Date.UTC(year, month - 1, day, hour - 6)).toISOString().slice(0, 10);
}

const state = {
  reservations: [],
  selectedDate: "",
  trashMode: false,
  activeForm: "quick",
  calendarCursor: null,
  knownReservationKeys: new Set(),
  knownReservationSnapshots: new Map(),
  reservationsLoaded: false,
  reservationRefreshHandle: null,
  diningSafetyRefreshHandle: null,
  diningRealtimeClient: null,
  diningRealtimeChannel: null,
  diningRealtimeStatus: "DISCONNECTED",
  diningRealtimeRefreshTimer: null,
  diningRealtimeFlushInFlight: false,
  diningRealtimePendingRequestChanges: new Map(),
  diningRealtimePendingQrSessionIds: new Set(),
  diningRealtimePendingLayoutZones: new Set(),
  diningRealtimeNeedsRequestReconcile: false,
  diningRealtimeNeedsSessionRefresh: false,
  diningRealtimeNeedsLayoutRefresh: false,
  diningRealtimeNeedsPartyRefresh: false,
  diningRefreshInFlight: false,
  diningRefreshPending: false,
  diningRefreshPendingManual: false,
  feedbackQueue: [],
  feedbackTransitionLocked: false,
  tableOptions: [],
  activeTableMapZone: "overview",
  tableLayouts: new Map(),
  tableLayoutLoadError: false,
  selectedMapTableCode: null,
  partyArchitectureAvailable: null,
  partySnapshot: {
    parties: [],
    tables: [],
    partyTables: [],
    partyQrs: [],
    guests: []
  },
  partyQrPoolAvailable: false,
  partyLoadError: false,
  partyActionError: "",
  partySetupSaving: false,
  selectedPartyTableCodes: new Set(),
  guestLookupBusy: false,
  guestLookupBill: null,
  paymentSaving: false,
  businessDate: getBusinessDateValue(),
  activeTableReservation: null,
  selectedTableAssignments: [],
  pendingRemoveReservation: null,
  diningRequests: [],
  requestFilter: "active",
  requestsLoadedAt: null,
  requestLoadError: false,
  requestActionError: "",
  orderHistoryDate: getBusinessDateValue(),
  orderHistoryTableCode: "",
  servedOrderHistoryDate: getBusinessDateValue(),
  qrSessions: [],
  qrSessionLoadError: false,
  qrSessionActionError: "",
  qrSessionUpdatingNumbers: new Set(),
  selectedRequestQrNumber: null,
  selectedRequestTableCode: null,
  qrAssignmentTableCodes: [],
  qrAssignmentSelectedNumbers: new Set(),
  tableOrderHistoryTableCode: null,
  tableOrderHistoryScope: "table",
  tableOrderHistoryPartyId: null,
  tableOrderHistoryPartyTableCodes: [],
  tableOrderHistoryPartyGuests: [],
  tableOrderBalance: null,
  tableOrderBalanceBusy: false,
  staffMenuItems: [],
  staffMenuLoaded: false,
  staffMenuBusy: false,
  staffMenuError: "",
  staffManualOrderOpen: false,
  staffMenuQuery: "",
  staffMenuCategory: "All",
  staffManualCart: {},
  staffManualNote: "",
  staffManualOrderSaving: false,
  adjustmentSavingIds: new Set(),
  partyPaymentSaving: false,
  tableOrderAudit: null,
  tableOrderAuditPartyId: null,
  tableOrderAuditBusy: false,
  tableOrderAuditError: "",
  tableOrderHistoryCheckoutComplete: false,
  tableOrderHistoryDetailMode: false,
  tableSessionEnding: false,
  orderAlarmUnlocked: false,
  orderAlarmUnsupported: false,
  dismissedFullscreenRequestIds: new Set(),
  dismissedFullscreenReservationKeys: new Set(),
  requestUpdatingIds: new Set(),
  requestTransitionCooldownIds: new Set()
};
function escapeHtml(value = "") {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function parseTableAssignments(value = "") {
  return String(value || "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function formatTableAssignments(value = "") {
  const items = Array.isArray(value) ? value : parseTableAssignments(value);
  return items.join(" + ");
}

const REQUEST_STATUS_LABELS = {
  new: "New",
  acknowledged: "Preparing",
  preparing: "Preparing",
  ready: "Preparing",
  completed: "Served",
  served: "Served",
  canceled: "Canceled"
};

const REQUEST_TYPE_LABELS = {
  order: "Table order",
  water: "Bring water",
  napkins: "Bring napkins",
  server: "Server requested"
};

function normalizeDiningRequest(row = {}) {
  return {
    ...row,
    id: Number(row.id),
    table_code: String(row.table_code || "").trim(),
    qr_number: Number(row.qr_number) || null,
    qr_session_id: Number(row.qr_session_id) || null,
    party_id: Number(row.party_id) || null,
    guest_id: row.guest_id ? String(row.guest_id) : null,
    table_id: Number(row.table_id) || null,
    added_by: String(row.added_by || "guest").toLowerCase(),
    guest_count: Number(row.guest_count || 0),
    item_count: Number(row.item_count || 0),
    subtotal: Number(row.subtotal || 0),
    tax: Number(row.tax || 0),
    total: Number(row.total || 0),
    items: Array.isArray(row.items) ? row.items : [],
    status: String(row.status || "new").toLowerCase(),
    kind: String(row.kind || "service").toLowerCase(),
    request_type: String(row.request_type || "server").toLowerCase()
  };
}

function normalizeQrSession(row = {}) {
  return {
    ...row,
    id: Number(row.id),
    qr_number: Number(row.qr_number),
    table_code: String(row.table_code || "").trim(),
    status: String(row.status || "closed").toLowerCase()
  };
}

function clampTableMapNumber(value, minimum, maximum) {
  return Math.min(maximum, Math.max(minimum, Number(value) || 0));
}

function normalizeDiningTableMapItem(item = {}, index = 0) {
  const type = item.type === "obstacle" ? "obstacle" : "table";
  const targetZone = TABLE_MAP_ZONE_ORDER.includes(item.targetZone) ? item.targetZone : "";
  return {
    id: String(item.id || `${type}-${index}`).slice(0, 80),
    type,
    tableCode: type === "table" ? String(item.tableCode || item.label || "").trim().slice(0, 40) : "",
    label: String(item.label || item.tableCode || (type === "table" ? "Table" : "Reference")).trim().slice(0, 80),
    obstacleKind: ["wall", "pillar", "bar", "door", "window", "stairs", "service"].includes(item.obstacleKind)
      ? item.obstacleKind
      : "wall",
    shape: ["rectangle", "round", "booth"].includes(item.shape) ? item.shape : "rectangle",
    targetZone,
    x: clampTableMapNumber(item.x, 0, 98),
    y: clampTableMapNumber(item.y, 0, 98),
    w: clampTableMapNumber(item.w || 10, 2, targetZone ? 98 : 80),
    h: clampTableMapNumber(item.h || 9, 2, targetZone ? 98 : 80),
    rotation: clampTableMapNumber(item.rotation, -180, 180)
  };
}

function normalizeDiningTableLayout(row = {}) {
  let items = row.items;
  if (typeof items === "string") {
    try {
      items = JSON.parse(items);
    } catch {
      items = [];
    }
  }
  return {
    zone: ["overview", "first", "second", "patio"].includes(row.zone) ? row.zone : "first",
    canvasWidth: clampTableMapNumber(row.canvas_width || 1200, 600, 2400),
    canvasHeight: clampTableMapNumber(row.canvas_height || 800, 400, 1800),
    items: Array.isArray(items) ? items.map(normalizeDiningTableMapItem) : [],
    revision: Number(row.revision || 0),
    updatedAt: row.updated_at || ""
  };
}

function normalizeDiningPartySnapshot(payload = {}) {
  return {
    parties: (Array.isArray(payload.parties) ? payload.parties : []).map((party) => ({
      ...party,
      id: Number(party.id),
      status: String(party.status || "ACTIVE").toUpperCase()
    })),
    tables: (Array.isArray(payload.tables) ? payload.tables : []).map((table) => ({
      ...table,
      id: Number(table.id),
      qr_number: Number(table.qr_number) || null,
      current_party_id: Number(table.current_party_id) || null,
      table_code: String(table.table_code || "").trim()
    })),
    partyTables: (Array.isArray(payload.party_tables) ? payload.party_tables : []).map((partyTable) => ({
      ...partyTable,
      id: Number(partyTable.id),
      party_id: Number(partyTable.party_id),
      table_id: Number(partyTable.table_id),
      qr_number: Number(partyTable.qr_number) || null,
      table_code: String(partyTable.table_code || "").trim()
    })),
    partyQrs: (Array.isArray(payload.party_qrs) ? payload.party_qrs : []).map((partyQr) => ({
      ...partyQr,
      id: Number(partyQr.id),
      party_id: Number(partyQr.party_id),
      table_id: Number(partyQr.table_id),
      qr_number: Number(partyQr.qr_number),
      table_code: String(partyQr.table_code || "").trim()
    })),
    qrPoolAvailable: payload.qr_pool_available === true,
    guests: (Array.isArray(payload.guests) ? payload.guests : []).map((guest) => ({
      ...guest,
      id: String(guest.id || ""),
      party_id: Number(guest.party_id),
      display_code: String(guest.display_code || "").toUpperCase(),
      status: String(guest.status || "ACTIVE").toUpperCase()
    }))
  };
}

function getDiningTableRecord(tableCode) {
  const normalizedCode = String(tableCode || "").trim().toLowerCase();
  return state.partySnapshot.tables.find(
    (table) => table.table_code.toLowerCase() === normalizedCode
  ) || null;
}

function getDiningParty(partyId) {
  const numericId = Number(partyId);
  return state.partySnapshot.parties.find((party) => party.id === numericId) || null;
}

function getDiningPartyTables(partyId, { activeOnly = false } = {}) {
  const numericId = Number(partyId);
  return state.partySnapshot.partyTables.filter((partyTable) => (
    partyTable.party_id === numericId
    && (!activeOnly || !partyTable.left_at)
  ));
}

function getDiningPartyQrs(partyId) {
  const numericId = Number(partyId);
  const party = getDiningParty(numericId);
  if (!party || party.status !== "ACTIVE") return [];
  return state.partySnapshot.partyQrs.filter((partyQr) => (
    partyQr.party_id === numericId
    && !partyQr.released_at
  ));
}

function getDiningTableQrs(tableOrCode) {
  const tableId = typeof tableOrCode === "object"
    ? Number(tableOrCode?.id)
    : Number(getDiningTableRecord(tableOrCode)?.id);
  const normalizedCode = typeof tableOrCode === "object"
    ? String(tableOrCode?.table_code || "").trim().toLowerCase()
    : String(tableOrCode || "").trim().toLowerCase();
  return state.partySnapshot.partyQrs
    .filter((partyQr) => (
      !partyQr.released_at
      && getDiningParty(partyQr.party_id)?.status === "ACTIVE"
      && (
        (Number.isFinite(tableId) && tableId > 0 && partyQr.table_id === tableId)
        || (!tableId && partyQr.table_code.toLowerCase() === normalizedCode)
      )
    ))
    .sort((left, right) => left.qr_number - right.qr_number);
}

function getActiveDiningPartyQr(qrNumber) {
  return state.partySnapshot.partyQrs.find(
    (partyQr) => (
      partyQr.qr_number === Number(qrNumber)
      && !partyQr.released_at
      && getDiningParty(partyQr.party_id)?.status === "ACTIVE"
    )
  ) || null;
}

function getDiningPartyToneClass(partyId) {
  const numericId = Math.abs(Number(partyId) || 0);
  const partyTableCount = getDiningPartyTables(numericId, { activeOnly: true }).length;
  if (partyTableCount <= 1) return "is-qr-single";
  return `is-party-tone-${numericId % 4}`;
}

function getDiningPartyGuests(partyId) {
  const numericId = Number(partyId);
  return state.partySnapshot.guests.filter((guest) => guest.party_id === numericId);
}

function formatRequestMoney(value) {
  return new Intl.NumberFormat("en-CA", {
    style: "currency",
    currency: "CAD"
  }).format(Number(value || 0));
}

function stripOrderEmoji(value = "") {
  return String(value || "")
    .replace(/\p{Extended_Pictographic}/gu, "")
    .replace(/[\uFE0F\u200D]/g, "")
    .replace(/\s{2,}/g, " ")
    .trim();
}

function getOrderCustomizationKind(option = {}) {
  const searchableText = [
    option.groupId,
    option.groupLabel,
    option.optionId,
    option.label
  ].map((value) => String(value || "").toLowerCase()).join(" ");
  return /remove|without|exclude|omit|no[-\s]|빼|제외|삭제/.test(searchableText)
    ? "removed"
    : "added";
}

function formatOrderItemCustomizations(customizations = []) {
  return (Array.isArray(customizations) ? customizations : [])
    .map((option) => {
      const groupLabel = stripOrderEmoji(option.groupLabel || "Option");
      const optionLabel = stripOrderEmoji(option.label || "");
      return optionLabel ? `${groupLabel}: ${optionLabel}` : "";
    })
    .filter(Boolean)
    .join(" · ");
}

function renderOrderItemCustomizations(customizations = []) {
  const options = (Array.isArray(customizations) ? customizations : [])
    .map((option) => ({
      kind: getOrderCustomizationKind(option),
      label: stripOrderEmoji(option.label || "")
    }))
    .filter((option) => option.label);
  if (!options.length) return "";
  return `
    <div class="order-customization-list" aria-label="Menu customizations">
      ${options.map((option) => `
        <div class="order-customization-line is-${option.kind}">
          <strong>${option.kind === "removed" ? "Remove" : "Add"}</strong>
          <span>${escapeHtml(option.label)}</span>
        </div>
      `).join("")}
    </div>
  `;
}

function formatRequestClock(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "Time unavailable";
  return new Intl.DateTimeFormat("en-CA", {
    hour: "numeric",
    minute: "2-digit"
  }).format(date);
}

function findOrderHistoryQrSession(request) {
  const directSessionId = Number(request.qr_session_id) || null;
  if (directSessionId) {
    const directSession = state.qrSessions.find((session) => session.id === directSessionId);
    if (directSession) return directSession;
  }

  const requestTime = new Date(request.created_at || 0).getTime();
  if (!Number.isFinite(requestTime)) return null;
  const tableCode = String(request.table_code || "").trim().toLowerCase();
  const qrNumber = Number(request.qr_number) || null;
  return state.qrSessions
    .filter((session) => {
      const startedAt = new Date(session.started_at || 0).getTime();
      const endedAt = session.ended_at ? new Date(session.ended_at).getTime() : Number.POSITIVE_INFINITY;
      const sameAssignment = (qrNumber && session.qr_number === qrNumber)
        || (tableCode && session.table_code.toLowerCase() === tableCode);
      return sameAssignment
        && Number.isFinite(startedAt)
        && requestTime >= startedAt
        && requestTime <= endedAt;
    })
    .sort((left, right) => new Date(right.started_at) - new Date(left.started_at))[0] || null;
}

function getOrderHistorySessionItems(requests) {
  const lines = new Map();
  let fallbackQuantity = 0;
  let fallbackTotal = 0;

  requests
    .filter((request) => request.status !== "canceled")
    .sort((left, right) => new Date(left.created_at) - new Date(right.created_at))
    .forEach((request) => {
      const items = Array.isArray(request.items) ? request.items : [];
      if (!items.length) {
        fallbackQuantity += Math.max(0, Number(request.item_count || 0));
        fallbackTotal += Number(request.total || 0);
        return;
      }

      items.forEach((item) => {
        const quantity = Math.max(1, Number(item.quantity || 1));
        const name = item.nameEn || item.nameKo || "Menu item";
        const customizations = Array.isArray(item.customizations) ? item.customizations : [];
        const customizationKey = formatOrderItemCustomizations(customizations);
        const menuType = String(item.menuType || item.category || "unassigned").trim().toLowerCase();
        const unitPrice = Number(item.unitPrice || 0);
        const rawLineTotal = Number(item.lineTotal);
        const lineTotal = Number.isFinite(rawLineTotal) ? rawLineTotal : unitPrice * quantity;
        const key = `${name}\u0000${customizationKey}\u0000${menuType}\u0000${unitPrice}`;
        const saved = lines.get(key) || { name, customizations, menuType, quantity: 0, total: 0 };
        saved.quantity += quantity;
        saved.total += lineTotal;
        lines.set(key, saved);
      });
    });

  if (fallbackQuantity || fallbackTotal) {
    lines.set("__legacy__", {
      name: "Recorded menu items",
      customizations: [],
      menuType: "unassigned",
      quantity: fallbackQuantity,
      total: fallbackTotal
    });
  }
  return [...lines.values()];
}

function getPastOrderHistorySessions() {
  const groupedSessions = new Map();

  state.diningRequests.forEach((request) => {
    if (request.kind !== "order") return;
    const qrSession = findOrderHistoryQrSession(request);
    const partyId = Number(request.party_id) || null;
    const isLegacyPastOrder = ["completed", "served", "canceled"].includes(request.status);
    if (!qrSession && !partyId && !isLegacyPastOrder) return;

    const fallbackDate = getBusinessDateValue(request.created_at);
    const fallbackTable = String(request.table_code || "unknown").trim().toLowerCase();
    const key = partyId
      ? `party:${partyId}`
      : qrSession
        ? `qr-session:${qrSession.id}`
        : `legacy:${fallbackTable}:${fallbackDate}`;
    const group = groupedSessions.get(key) || {
      key,
      partyId,
      requests: [],
      qrSessions: new Map(),
      tableCodes: new Map()
    };
    group.requests.push(request);
    if (qrSession) group.qrSessions.set(qrSession.id, qrSession);
    if (request.table_code) group.tableCodes.set(request.table_code.toLowerCase(), request.table_code);
    if (qrSession?.table_code) group.tableCodes.set(qrSession.table_code.toLowerCase(), qrSession.table_code);
    groupedSessions.set(key, group);
  });

  return [...groupedSessions.values()]
    .map((group) => {
      const qrSessions = [...group.qrSessions.values()];
      const requestTimes = group.requests
        .map((request) => new Date(request.created_at || 0).getTime())
        .filter(Number.isFinite);
      const sessionStartTimes = qrSessions
        .map((session) => new Date(session.started_at || 0).getTime())
        .filter(Number.isFinite);
      const sessionEndTimes = qrSessions
        .map((session) => new Date(session.ended_at || 0).getTime())
        .filter((value) => Number.isFinite(value) && value > 0);
      const activeParty = group.partyId ? getDiningParty(group.partyId) : null;
      const isActive = activeParty?.status === "ACTIVE"
        || qrSessions.some((session) => session.status === "active");
      const openedAt = sessionStartTimes.length ? new Date(Math.min(...sessionStartTimes)).toISOString() : null;
      const closedAt = sessionEndTimes.length ? new Date(Math.max(...sessionEndTimes)).toISOString() : null;
      const firstOrderAt = requestTimes.length ? new Date(Math.min(...requestTimes)).toISOString() : null;
      const billedRequests = group.requests.filter((request) => request.status !== "canceled");
      const items = getOrderHistorySessionItems(group.requests);
      return {
        ...group,
        tableCodes: [...group.tableCodes.values()].sort((a, b) => a.localeCompare(b, undefined, { numeric: true })),
        openedAt,
        closedAt,
        firstOrderAt,
        isActive,
        items,
        itemCount: items.reduce((sum, item) => sum + Number(item.quantity || 0), 0),
        canceledCount: group.requests.length - billedRequests.length,
        subtotal: billedRequests.reduce((sum, request) => sum + Number(request.subtotal || 0), 0),
        tax: billedRequests.reduce((sum, request) => sum + Number(request.tax || 0), 0),
        total: billedRequests.reduce((sum, request) => sum + Number(request.total || 0), 0)
      };
    })
    .filter((session) => {
      const historyDate = session.requests[0]?.business_date
        || getBusinessDateValue(session.openedAt || session.firstOrderAt);
      const normalizedTable = state.orderHistoryTableCode.toLowerCase();
      const matchesTable = !normalizedTable
        || session.tableCodes.some((tableCode) => tableCode.toLowerCase() === normalizedTable);
      return !session.isActive && historyDate === state.orderHistoryDate && matchesTable;
    })
    .sort((left, right) => (
      new Date(right.openedAt || right.firstOrderAt || 0)
      - new Date(left.openedAt || left.firstOrderAt || 0)
    ));
}

function getOrderHistoryTableCodes() {
  return Array.from(new Map(
    [
      ...state.tableOptions,
      ...state.partySnapshot.tables.map((table) => table.table_code),
      ...state.diningRequests.map((request) => request.table_code)
    ]
      .map((tableCode) => String(tableCode || "").trim())
      .filter(Boolean)
      .map((tableCode) => [tableCode.toLowerCase(), tableCode])
  ).values()).sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" }));
}

function formatOrderHistorySessionTime(value, openedAt = null) {
  if (!value) return "Unavailable";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "Unavailable";
  const clock = formatRequestClock(value);
  if (!openedAt || getDeviceDateValue(openedAt) === getDeviceDateValue(value)) return clock;
  const dateLabel = new Intl.DateTimeFormat("en-CA", {
    month: "short",
    day: "numeric"
  }).format(date);
  return `${dateLabel} · ${clock}`;
}

function renderPastOrderHistory() {
  const dateInput = document.getElementById("orderHistoryDate");
  const tableSelect = document.getElementById("orderHistoryTable");
  const summary = document.getElementById("orderHistorySummary");
  const list = document.getElementById("orderHistoryList");
  if (!dateInput || !tableSelect || !summary || !list) return;
  const expandedSessionKeys = new Set(
    [...list.querySelectorAll(".order-history-session[open][data-session-key]")]
      .map((element) => element.dataset.sessionKey)
      .filter(Boolean)
  );

  if (!state.orderHistoryDate) state.orderHistoryDate = state.businessDate;
  dateInput.value = state.orderHistoryDate;

  const tableCodes = getOrderHistoryTableCodes();
  tableSelect.innerHTML = [
    '<option value="">All tables</option>',
    ...tableCodes.map((tableCode) => (
      `<option value="${escapeHtml(tableCode)}" ${tableCode.toLowerCase() === state.orderHistoryTableCode.toLowerCase() ? "selected" : ""}>Table ${escapeHtml(tableCode)}</option>`
    ))
  ].join("");

  const sessions = getPastOrderHistorySessions();
  const billedTotal = sessions.reduce((sum, session) => sum + session.total, 0);
  summary.innerHTML = `
    <span>${sessions.length} table session${sessions.length === 1 ? "" : "s"}${state.orderHistoryTableCode ? ` · Table ${escapeHtml(state.orderHistoryTableCode)}` : ""}</span>
    <strong>${escapeHtml(formatRequestMoney(billedTotal))}</strong>
  `;

  if (!sessions.length) {
    list.innerHTML = '<div class="order-history-empty">No closed table sessions for this date and table.</div>';
    return;
  }

  list.innerHTML = sessions.map((session) => {
    const tableLabel = session.tableCodes.length > 1 ? "Tables" : "Table";
    const tableCodes = session.tableCodes.length ? session.tableCodes.join(" + ") : "Unknown";
    const itemsMarkup = session.items.length
      ? session.items.map((item) => `
          <div class="order-history-session-item" data-menu-type="${escapeHtml(item.menuType || "unassigned")}">
            <strong>${escapeHtml(item.quantity)}×</strong>
            <div class="order-history-session-item-copy">
              <span>${escapeHtml(item.name)}</span>
               ${renderOrderItemCustomizations(item.customizations)}
            </div>
            <b>${escapeHtml(formatRequestMoney(item.total))}</b>
          </div>
        `).join("")
      : '<div class="order-history-session-item"><span></span><div class="order-history-session-item-copy"><span>No billed items</span></div><b>$0.00</b></div>';
    return `
      <details
        class="order-history-session"
        data-session-key="${escapeHtml(session.key)}"
        ${expandedSessionKeys.has(session.key) ? "open" : ""}
      >
        <summary class="order-history-session-head">
          <div class="order-history-session-title">
            <strong>${tableLabel} ${escapeHtml(tableCodes)}</strong>
            <small>Menu items</small>
          </div>
          <div class="order-history-session-times">
            <span>
              <small>Open</small>
              <strong>${escapeHtml(formatOrderHistorySessionTime(session.openedAt))}</strong>
            </span>
            <i aria-hidden="true">→</i>
            <span>
              <small>Closed</small>
              <strong>${escapeHtml(formatOrderHistorySessionTime(session.closedAt, session.openedAt))}</strong>
            </span>
          </div>
          <div class="order-history-session-total">
            <small>${session.itemCount} item${session.itemCount === 1 ? "" : "s"}</small>
            <strong>${escapeHtml(formatRequestMoney(session.total))}</strong>
          </div>
          <span class="order-history-session-chevron" aria-hidden="true">⌄</span>
        </summary>
        <div class="order-history-session-items">
          ${itemsMarkup}
        </div>
        <div class="order-history-session-breakdown" aria-label="Session bill breakdown">
          <div><span>Subtotal</span><strong>${escapeHtml(formatRequestMoney(session.subtotal))}</strong></div>
          <div><span>Tax</span><strong>${escapeHtml(formatRequestMoney(session.tax))}</strong></div>
          <div class="is-total"><span>Total</span><strong>${escapeHtml(formatRequestMoney(session.total))}</strong></div>
        </div>
        ${session.canceledCount ? `<div class="order-history-session-note">${session.canceledCount} canceled order${session.canceledCount === 1 ? "" : "s"} excluded from this total.</div>` : ""}
      </details>
    `;
  }).join("");
}

function formatRequestAge(value) {
  const createdAt = new Date(value);
  if (Number.isNaN(createdAt.getTime())) return "";
  const elapsedMinutes = Math.max(0, Math.floor((Date.now() - createdAt.getTime()) / 60000));
  if (elapsedMinutes < 1) return "just now";
  if (elapsedMinutes < 60) return `${elapsedMinutes}m ago`;
  const elapsedHours = Math.floor(elapsedMinutes / 60);
  if (elapsedHours < 24) return `${elapsedHours}h ago`;
  return `${Math.floor(elapsedHours / 24)}d ago`;
}

function getActiveTableSession(tableCode) {
  const normalizedTable = String(tableCode || "").trim().toLowerCase();
  return state.qrSessions.find((session) => (
    session.status === "active"
    && session.table_code.toLowerCase() === normalizedTable
  )) || null;
}

function isRequestInCurrentDiningSession(request) {
  const partyId = Number(request?.party_id) || null;
  if (partyId) {
    const party = getDiningParty(partyId);
    if (party) return party.status === "ACTIVE";
    if (state.partyArchitectureAvailable === true) return false;
  }

  const qrSessionId = Number(request?.qr_session_id) || null;
  if (qrSessionId) {
    return state.qrSessions.some((session) => (
      session.id === qrSessionId
      && session.status === "active"
    ));
  }

  const activeSession = getActiveTableSession(request?.table_code);
  if (!activeSession) return false;
  const requestTime = new Date(request?.created_at || 0).getTime();
  const sessionStart = new Date(activeSession.started_at || 0).getTime();
  return Number.isFinite(requestTime)
    && Number.isFinite(sessionStart)
    && requestTime >= sessionStart;
}

function getTableRequestHistory(tableCode) {
  const normalizedTable = String(tableCode || "").trim().toLowerCase();
  return state.diningRequests.filter((request) => (
    request.table_code.toLowerCase() === normalizedTable
    && isRequestInCurrentDiningSession(request)
  ));
}

function formatPartyDiagnosticTime(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  return new Intl.DateTimeFormat("en-CA", {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit"
  }).format(date);
}

function getDiningTableMapZone(tableCode) {
  const normalizedTable = String(tableCode || "").trim().toUpperCase();
  if (normalizedTable.startsWith("2")) return "second";
  if (normalizedTable.startsWith("P")) return "patio";
  return "first";
}

function formatDiningQrList(partyQrs) {
  if (!partyQrs.length) return "No QR";
  return partyQrs
    .map((partyQr) => `QR ${String(partyQr.qr_number).padStart(2, "0")}`)
    .join(" + ");
}

function renderFallbackTableCards(tableOptions) {
  if (!tableOptions.length) {
    return '<div class="table-map-empty">No tables are configured for this area.</div>';
  }
  return tableOptions.map((tableCode) => {
    const tableRecord = getDiningTableRecord(tableCode);
    const activeParty = tableRecord?.current_party_id ? getDiningParty(tableRecord.current_party_id) : null;
    const partyQrs = getDiningTableQrs(tableRecord || tableCode);
    const activeSession = state.partyQrPoolAvailable ? null : getActiveTableSession(tableCode);
    const history = getTableRequestHistory(tableCode);
    const activeRequests = activeParty
      ? history.filter((request) => request.party_id === activeParty.id && !["completed", "canceled"].includes(request.status))
      : activeSession
        ? history.filter((request) => request.qr_session_id === activeSession.id && !["completed", "canceled"].includes(request.status))
      : [];
    const isUpdating = activeSession && state.qrSessionUpdatingNumbers.has(activeSession.qr_number);
    const occupied = Boolean(activeParty || activeSession);
    const partySelected = state.selectedPartyTableCodes.has(tableRecord?.table_code || tableCode);
    const partyToneClass = activeParty ? getDiningPartyToneClass(activeParty.id) : "";
    const stateClasses = [
      occupied ? "is-assigned" : "is-empty",
      partyQrs.length ? "is-qr-active" : "",
      partyToneClass,
      partySelected ? "is-party-selected" : ""
    ].filter(Boolean).join(" ");
    const sessionCopy = partySelected
      ? "<strong>Selected</strong><br>Select more tables or choose one shared QR."
      : activeParty
        ? `<strong>${escapeHtml(formatDiningQrList(partyQrs))}</strong><br>${activeRequests.length} open request${activeRequests.length === 1 ? "" : "s"}`
      : activeSession
      ? `<strong>QR ${String(activeSession.qr_number).padStart(2, "0")}</strong><br>${activeRequests.length} open request${activeRequests.length === 1 ? "" : "s"} · since ${formatRequestClock(activeSession.started_at)}`
      : "Empty · Tap to activate a QR.";
    return `
      <article
        class="floor-table-card ${stateClasses}"
        data-map-table-code="${escapeHtml(tableCode)}"
      >
        <div class="floor-table-top">
          <strong class="floor-table-name">${escapeHtml(tableCode)}</strong>
          <span class="floor-table-state">${partySelected ? "Selected" : partyQrs.length ? "QR Active" : occupied ? "Active" : "Empty"}</span>
        </div>
        <div class="floor-table-session">${sessionCopy}</div>
        <div class="floor-table-actions">
          ${activeParty ? `
            <button
              class="qr-station-btn reset"
              type="button"
              data-close-party="${activeParty.id}"
            >Payment &amp; end session</button>
          ` : activeSession ? `
            <button
              class="qr-station-btn reset"
              type="button"
              data-end-qr-session="${activeSession.qr_number}"
              data-table-code="${escapeHtml(tableCode)}"
              ${isUpdating ? "disabled" : ""}
            >${isUpdating ? "Working…" : "Payment &amp; end session"}</button>
          ` : ""}
        </div>
      </article>
    `;
  }).join("");
}

function renderSelectedMapTable(tableCode) {
  if (!tableCode) {
    return `
      <div class="table-map-detail">
        <div class="table-map-detail-copy">
          <strong>Select tables</strong>
          <span>Tap one or more empty tables, then choose one shared QR. Tap an active table to review its session.</span>
        </div>
      </div>
    `;
  }

  const tableRecord = getDiningTableRecord(tableCode);
  const activeParty = tableRecord?.current_party_id ? getDiningParty(tableRecord.current_party_id) : null;
  const partyQrs = getDiningTableQrs(tableRecord || tableCode);
  const activeSession = state.partyQrPoolAvailable ? null : getActiveTableSession(tableCode);
  const history = getTableRequestHistory(tableCode);
  const activeRequests = activeParty
    ? history.filter((request) => (
        request.party_id === activeParty.id
        && !["completed", "canceled"].includes(request.status)
      ))
    : activeSession
      ? history.filter((request) => (
        request.qr_session_id === activeSession.id
        && !["completed", "canceled"].includes(request.status)
      ))
    : [];
  const isUpdating = activeSession && state.qrSessionUpdatingNumbers.has(activeSession.qr_number);
  const partySelected = state.selectedPartyTableCodes.has(tableRecord?.table_code || tableCode);
  const detail = partySelected
    ? "Selected · Select more tables or choose one shared QR"
    : activeParty
      ? `${formatDiningQrList(partyQrs)} · ${activeRequests.length} open request${activeRequests.length === 1 ? "" : "s"}`
    : activeSession
    ? `QR ${String(activeSession.qr_number).padStart(2, "0")} · ${activeRequests.length} open request${activeRequests.length === 1 ? "" : "s"} · since ${formatRequestClock(activeSession.started_at)}`
    : "Empty · Ready for a new session";

  return `
    <div class="table-map-detail">
      <div class="table-map-detail-copy">
        <strong>Table ${escapeHtml(tableCode)}</strong>
        <span>${escapeHtml(detail)}</span>
      </div>
      <div class="table-map-detail-actions">
        ${activeParty ? `
          <button
            class="qr-station-btn reset"
            type="button"
            data-close-party="${activeParty.id}"
          >Payment &amp; end session</button>
        ` : activeSession ? `
          <button
            class="qr-station-btn reset"
            type="button"
            data-end-qr-session="${activeSession.qr_number}"
            data-table-code="${escapeHtml(tableCode)}"
            ${isUpdating ? "disabled" : ""}
          >${isUpdating ? "Working…" : "Payment &amp; end session"}</button>
        ` : ""}
      </div>
    </div>
  `;
}

function renderSavedTableMap(layout) {
  const tableItems = layout.items.filter((item) => item.type === "table" && item.tableCode);
  const obstacleItems = layout.items.filter((item) => item.type === "obstacle");
  const currentTableCodes = new Set(tableItems.map((item) => item.tableCode.toLowerCase()));
  if (state.selectedMapTableCode && !currentTableCodes.has(state.selectedMapTableCode.toLowerCase())) {
    state.selectedMapTableCode = null;
  }

  const obstacleMarkup = obstacleItems.map((item) => {
    const x = Math.min(item.x, 100 - item.w);
    const y = Math.min(item.y, 100 - item.h);
    const style = `left:${x}%;top:${y}%;width:${item.w}%;height:${item.h}%;transform:rotate(${item.rotation}deg)`;
    return `
      <div
        class="queen-map-item queen-map-obstacle"
        data-kind="${escapeHtml(item.obstacleKind)}"
        style="${style}"
        aria-hidden="true"
      >
        <span class="queen-map-obstacle-label">${escapeHtml(item.label)}</span>
      </div>
    `;
  }).join("");

  const tableMarkup = tableItems.map((item) => {
    const tableRecord = getDiningTableRecord(item.tableCode);
    const activeParty = tableRecord?.current_party_id ? getDiningParty(tableRecord.current_party_id) : null;
    const partyQrs = getDiningTableQrs(tableRecord || item.tableCode);
    const activeSession = state.partyQrPoolAvailable ? null : getActiveTableSession(item.tableCode);
    const activeRequests = activeParty
      ? getTableRequestHistory(item.tableCode).filter((request) => (
          request.party_id === activeParty.id
          && !["completed", "canceled"].includes(request.status)
        ))
      : activeSession
        ? getTableRequestHistory(item.tableCode).filter((request) => (
          request.qr_session_id === activeSession.id
          && !["completed", "canceled"].includes(request.status)
        ))
      : [];
    const x = Math.min(item.x, 100 - item.w);
    const y = Math.min(item.y, 100 - item.h);
    const selected = state.selectedMapTableCode?.toLowerCase() === item.tableCode.toLowerCase();
    const partySelected = state.selectedPartyTableCodes.has(tableRecord?.table_code || item.tableCode);
    const occupied = Boolean(activeParty || activeSession);
    const partyToneClass = activeParty ? getDiningPartyToneClass(activeParty.id) : "";
    const mappedQr = partyQrs[0]?.qr_number || activeSession?.qr_number || null;
    const qrStateLabel = partyQrs.length > 1
      ? `${partyQrs.length} QRs`
      : mappedQr
        ? `QR ${String(mappedQr).padStart(2, "0")}`
        : activeParty
          ? "PARTY"
          : "EMPTY";
    const stateClasses = [
      occupied ? "is-assigned" : "is-empty",
      partyQrs.length ? "is-qr-active" : "",
      partyToneClass,
      selected ? "is-selected" : "",
      partySelected ? "is-party-selected" : ""
    ].filter(Boolean).join(" ");
    const style = `left:${x}%;top:${y}%;width:${item.w}%;height:${item.h}%;transform:rotate(${item.rotation}deg)`;
    return `
      <button
        class="queen-map-item queen-map-table is-${escapeHtml(item.shape)} ${stateClasses}"
        type="button"
        data-map-table-code="${escapeHtml(item.tableCode)}"
        style="${style}"
        ${state.partySetupSaving ? "disabled" : ""}
        aria-pressed="${partySelected || selected ? "true" : "false"}"
        aria-label="Table ${escapeHtml(item.tableCode)}, ${partySelected ? "selected for QR assignment" : activeParty ? `active session, ${formatDiningQrList(partyQrs)}` : "empty"}"
      >
        <span class="queen-map-table-label">${escapeHtml(item.label || item.tableCode)}</span>
        <span class="queen-map-table-state">${partySelected ? "SELECTED" : qrStateLabel}</span>
        ${activeRequests.length ? `<span class="queen-map-open-count">${activeRequests.length}</span>` : ""}
      </button>
    `;
  }).join("");

  return `
    <div class="table-map-layout-shell">
      <div class="table-map-canvas-scroll">
        <div
          class="queen-floor-canvas"
          style="aspect-ratio:${layout.canvasWidth} / ${layout.canvasHeight}"
          aria-label="${escapeHtml(state.activeTableMapZone)} table map"
        >
          ${obstacleMarkup}
          ${tableMarkup}
          ${tableItems.length ? "" : '<div class="table-map-empty">This saved floor has no tables yet.</div>'}
        </div>
      </div>
      ${renderSelectedMapTable(state.selectedMapTableCode)}
    </div>
  `;
}

function getTableMapPreviewStatus(tableCode) {
  const tableRecord = getDiningTableRecord(tableCode);
  const activeParty = tableRecord?.current_party_id ? getDiningParty(tableRecord.current_party_id) : null;
  const activeSession = state.partyQrPoolAvailable ? null : getActiveTableSession(tableCode);
  return {
    activeParty,
    activeSession,
    occupied: Boolean(activeParty || activeSession || tableRecord?.current_party_id)
  };
}

function getSavedTableMapZoneBounds(zone) {
  const frame = state.tableLayouts.get("overview")?.items.find((item) => item.targetZone === zone);
  if (!frame) return TABLE_MAP_STORE_ZONE_BOUNDS[zone];
  return {
    x: Math.min(frame.x, 100 - frame.w),
    y: Math.min(frame.y, 100 - frame.h),
    w: frame.w,
    h: frame.h
  };
}

function renderSavedTableMapPreviewZone(zone, layout) {
  const meta = TABLE_MAP_ZONE_META[zone];
  const bounds = getSavedTableMapZoneBounds(zone);
  const tableItems = layout?.items.filter((item) => item.type === "table" && item.tableCode) || [];
  const obstacleItems = layout?.items.filter((item) => item.type === "obstacle") || [];
  const activeCount = tableItems.filter((item) => getTableMapPreviewStatus(item.tableCode).occupied).length;
  const obstacleMarkup = obstacleItems.map((item) => {
    const x = Math.min(item.x, 100 - item.w);
    const height = item.h * 0.8;
    const y = Math.min(17 + item.y * 0.8, 100 - height);
    const style = `left:${x}%;top:${y}%;width:${item.w}%;height:${height}%;transform:rotate(${item.rotation}deg)`;
    return `
      <span
        class="queen-map-item queen-map-obstacle"
        data-kind="${escapeHtml(item.obstacleKind)}"
        style="${style}"
        aria-hidden="true"
      >
        <span class="queen-map-obstacle-label">${escapeHtml(item.label)}</span>
      </span>
    `;
  }).join("");
  const tableMarkup = tableItems.map((item) => {
    const x = Math.min(item.x, 100 - item.w);
    const height = item.h * 0.8;
    const y = Math.min(17 + item.y * 0.8, 100 - height);
    const { activeParty, activeSession, occupied } = getTableMapPreviewStatus(item.tableCode);
    const tableRecord = getDiningTableRecord(item.tableCode);
    const partyQrs = getDiningTableQrs(tableRecord || item.tableCode);
    const activeRequests = activeParty
      ? getTableRequestHistory(item.tableCode).filter((request) => (
        request.party_id === activeParty.id
        && !["completed", "canceled"].includes(request.status)
      ))
      : activeSession
        ? getTableRequestHistory(item.tableCode).filter((request) => (
          request.qr_session_id === activeSession.id
          && !["completed", "canceled"].includes(request.status)
        ))
        : [];
    const partyToneClass = activeParty ? getDiningPartyToneClass(activeParty.id) : "";
    const mappedQr = partyQrs[0]?.qr_number || activeSession?.qr_number || null;
    const stateLabel = partyQrs.length > 1
      ? `${partyQrs.length} QRs`
      : mappedQr
        ? `QR ${String(mappedQr).padStart(2, "0")}`
        : occupied
          ? "ACTIVE"
          : "EMPTY";
    const stateClasses = [
      occupied ? "is-assigned" : "is-empty",
      partyQrs.length ? "is-qr-active" : "",
      partyToneClass
    ].filter(Boolean).join(" ");
    const style = `left:${x}%;top:${y}%;width:${item.w}%;height:${height}%;transform:rotate(${item.rotation}deg)`;
    return `
      <span
        class="queen-map-item queen-map-table store-map-preview-table is-${escapeHtml(item.shape)} ${stateClasses}"
        style="${style}"
        aria-hidden="true"
      >
        <span class="queen-map-table-label">${escapeHtml(item.label || item.tableCode)}</span>
        <span class="queen-map-table-state">${escapeHtml(stateLabel)}</span>
        ${activeRequests.length ? `<span class="queen-map-open-count">${activeRequests.length}</span>` : ""}
      </span>
    `;
  }).join("");
  const style = `left:${bounds.x}%;top:${bounds.y}%;width:${bounds.w}%;height:${bounds.h}%`;
  return `
    <button
      class="table-map-zone-preview"
      type="button"
      data-zone="${escapeHtml(zone)}"
      ${layout ? `data-map-preview-zone="${escapeHtml(zone)}"` : "disabled"}
      style="${style}"
      aria-label="${layout ? `Open the saved ${meta.label} map, ${activeCount} active of ${tableItems.length} tables` : `${meta.label} has no saved map`}"
    >
      <span class="store-map-zone-heading">
        <span class="store-map-zone-heading-copy">
          <strong>${escapeHtml(meta.label)}</strong>
          <small>${layout ? `Saved revision ${layout.revision} · Tap to zoom` : "No saved map"}</small>
        </span>
        <span class="table-map-zone-preview-stats">
          <strong>${activeCount} active</strong>
          <span>${tableItems.length} tables</span>
        </span>
      </span>
      ${obstacleMarkup}
      ${tableMarkup}
    </button>
  `;
}

function renderSavedTableMapOverview(layouts) {
  const savedLayouts = [...layouts.values()];
  const tableCount = savedLayouts.reduce((sum, layout) => (
    sum + layout.items.filter((item) => item.type === "table" && item.tableCode).length
  ), 0);
  const activeCount = savedLayouts.reduce((sum, layout) => (
    sum + layout.items.filter((item) => (
      item.type === "table"
      && item.tableCode
      && getTableMapPreviewStatus(item.tableCode).occupied
    )).length
  ), 0);
  const zoneMarkup = TABLE_MAP_ZONE_ORDER
    .map((zone) => renderSavedTableMapPreviewZone(zone, layouts.get(zone) || null))
    .join("");
  return `
    <div class="saved-map-overview-shell">
      <div class="saved-map-overview-head">
        <strong>${branchLabel} saved floor plans</strong>
        <span>${savedLayouts.length} areas &middot; ${activeCount} active &middot; ${tableCount} tables &middot; Tap an area to expand</span>
      </div>
      <div class="table-map-overview" style="aspect-ratio:16 / 9">
        <div class="store-map-plan" aria-label="All saved restaurant areas">
          ${zoneMarkup}
          <span class="store-map-passage is-stairs" aria-hidden="true">2F<br>STAIRS &uarr;</span>
          <span class="store-map-passage is-patio" aria-hidden="true">PATIO<br>PASSAGE &rarr;</span>
          <span class="store-map-entrance" aria-hidden="true">MAIN ENTRANCE</span>
        </div>
      </div>
    </div>
  `;
}

function renderSavedFocusedTableMap(zone, layout) {
  const meta = TABLE_MAP_ZONE_META[zone];
  const tableItems = layout.items.filter((item) => item.type === "table" && item.tableCode);
  const activeCount = tableItems.filter((item) => getTableMapPreviewStatus(item.tableCode).occupied).length;
  return `
    <section class="table-map-zone-focus" data-zone="${escapeHtml(zone)}">
      <div class="table-map-focus-head">
        <button
          class="table-map-back-button"
          type="button"
          data-map-back-overview
          aria-label="Return to the whole restaurant map"
        >&larr; All Areas</button>
        <div class="table-map-focus-copy">
          <strong>${escapeHtml(meta.label)} · Expanded</strong>
          <small>Tap an empty table to select it, or tap an active table to review.</small>
        </div>
        <span class="table-map-focus-badge">${activeCount} active · ${tableItems.length} tables</span>
      </div>
      ${renderSavedTableMap(layout)}
    </section>
  `;
}

function getSelectedPartyTableLabel(tableCodes = [...state.selectedPartyTableCodes]) {
  return tableCodes.length ? tableCodes.join(" + ") : "No tables selected";
}

function renderPartySelectionBar() {
  const bar = document.getElementById("partySelectionBar");
  const title = document.getElementById("partySelectionTitle");
  const summary = document.getElementById("partySelectionSummary");
  const assignButton = document.getElementById("openPartyQrAssignment");
  if (!bar || !title || !summary || !assignButton) return;
  const tableCodes = [...state.selectedPartyTableCodes];
  bar.hidden = tableCodes.length === 0;
  title.textContent = `${tableCodes.length} table${tableCodes.length === 1 ? "" : "s"} selected`;
  summary.textContent = `${getSelectedPartyTableLabel(tableCodes)} · one shared QR and one combined session`;
  assignButton.disabled = tableCodes.length === 0 || state.partySetupSaving;
}

function renderTableMap() {
  const grid = document.getElementById("tableMapGrid");
  if (!grid) return;
  renderPartySelectionBar();
  const layouts = new Map(
    TABLE_MAP_ZONE_ORDER
      .map((zone) => [zone, state.tableLayouts.get(zone)])
      .filter(([, layout]) => layout?.items.length)
  );
  // A historical table record can outlive a rename in the floor plan.
  const allTables = Array.from(new Set([
    ...state.tableOptions,
    ...state.partySnapshot.tables
      .filter(table => table.current_party_id || !state.tableOptions.length)
      .map(table => table.table_code),
    ...Array.from(layouts.values()).flatMap(layout => layout.items
      .filter(item => item.type === "table").map(item => item.tableCode))
  ].filter(Boolean).map(code => code.toUpperCase()))).sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
  if (!layouts.size && state.activeTableMapZone === "overview") state.activeTableMapZone = "list";
  if (!["overview", "list"].includes(state.activeTableMapZone) && !layouts.has(state.activeTableMapZone)) {
    state.activeTableMapZone = "overview";
    state.selectedMapTableCode = null;
  }
  const zoneCounts = Object.fromEntries(TABLE_MAP_ZONE_ORDER.map((zone) => [
    zone,
    layouts.get(zone)?.items.filter((item) => item.type === "table" && item.tableCode).length || 0
  ]));
  zoneCounts.overview = Object.values(zoneCounts).reduce((sum, count) => sum + count, 0);
  zoneCounts.list = allTables.length;
  document.querySelectorAll("[data-table-map-count]").forEach((count) => {
    count.textContent = String(zoneCounts[count.dataset.tableMapCount] || 0);
  });
  document.querySelectorAll("[data-table-map-zone]").forEach((button) => {
    const zone = button.dataset.tableMapZone;
    const unavailable = zone === "overview" ? !layouts.size : zone !== "list" && !layouts.has(zone);
    const isActive = zone === state.activeTableMapZone;
    button.disabled = unavailable;
    button.title = unavailable ? "No saved map for this area yet" : "";
    button.classList.toggle("is-active", isActive);
    button.setAttribute("aria-pressed", isActive ? "true" : "false");
  });

  const showList = state.activeTableMapZone === "list";
  grid.classList.toggle("is-list", showList);
  if (showList || state.activeTableMapZone === "overview") {
    state.selectedMapTableCode = null;
    grid.classList.toggle("is-overview", !showList);
    grid.classList.remove("is-zone-view");
    grid.removeAttribute("data-zone");
    const note = state.tableLayoutLoadError
      ? '<p class="table-map-layout-note is-error">Could not load the floor plan. Select a table below.</p>'
      : "";
    grid.innerHTML = showList ? note + renderFallbackTableCards(allTables) : renderSavedTableMapOverview(layouts);
    return;
  }

  const zone = state.activeTableMapZone;
  grid.classList.remove("is-overview");
  grid.classList.add("is-zone-view");
  grid.dataset.zone = zone;
  grid.innerHTML = renderSavedFocusedTableMap(zone, layouts.get(zone));
}

function renderTableOrderHistoryEntry(request, { activePartyId = null, activeSessionId = null } = {}) {
  const requestTypeLabel = REQUEST_TYPE_LABELS[request.request_type] || request.request_type;
  const statusLabel = REQUEST_STATUS_LABELS[request.status] || request.status;
  const isCurrentSession = (
    (activePartyId && request.party_id === activePartyId)
    || (activeSessionId && request.qr_session_id === activeSessionId)
  );
  const itemsMarkup = request.kind === "order"
    ? request.items.map((item) => {
      const quantity = Number(item.quantity || 0);
      const name = item.nameEn || item.nameKo || "Menu item";
      return `
        <div>
          <span>${escapeHtml(quantity)}× ${escapeHtml(name)}</span>
          ${renderOrderItemCustomizations(item.customizations)}
        </div>
      `;
      }).join("") || "<span>No item details included.</span>"
    : `<span>${escapeHtml(requestTypeLabel)}</span>`;
  return `
    <article class="table-order-history-entry">
      <div class="table-order-history-head">
        <strong>${request.kind === "order" ? `Order #${escapeHtml(request.id)}` : `Call #${escapeHtml(request.id)}`}</strong>
        <span>${escapeHtml(statusLabel)}</span>
      </div>
      <div class="table-order-history-meta">
        <span>${escapeHtml(formatPartyDiagnosticTime(request.created_at))}</span>
        <span>Table ${escapeHtml(request.table_code || "—")}</span>
        ${request.qr_number ? `<span>QR ${String(request.qr_number).padStart(2, "0")}</span>` : ""}
        <span>${isCurrentSession ? "Current session" : "History"}</span>
      </div>
      <div class="table-order-history-items">${itemsMarkup}</div>
      ${request.note ? `<div class="table-order-history-meta">Note: ${escapeHtml(request.note)}</div>` : ""}
      ${request.kind === "order" ? `
        <div class="table-order-history-total">
          <span>${escapeHtml(request.item_count)} item${request.item_count === 1 ? "" : "s"}</span>
          <strong>${escapeHtml(formatRequestMoney(request.total))}</strong>
        </div>
      ` : ""}
    </article>
  `;
}

function getCurrentTableSessionRequests(tableCode, activeParty, activeSession) {
  const normalizedTableCode = String(tableCode || "").trim().toLowerCase();
  if (!normalizedTableCode || (!activeParty && !activeSession)) return [];
  return state.diningRequests
    .filter((request) => (
      activeParty
        ? request.party_id === activeParty.id
        : request.table_code.toLowerCase() === normalizedTableCode
          && request.qr_session_id === activeSession.id
    ))
    .sort((left, right) => new Date(left.created_at) - new Date(right.created_at));
}

function buildSimpleBillData(requests) {
  const orders = requests.filter((request) => (
    request.kind === "order"
    && request.status !== "canceled"
  ));
  const itemMap = new Map();
  let subtotal = 0;
  let tax = 0;
  let total = 0;

  orders.forEach((request) => {
    const requestTotal = Number(request.total || 0);
    const requestSubtotal = Number(request.subtotal || 0);
    const requestTax = Number(request.tax || 0);
    const fallbackSubtotal = requestSubtotal
      || (requestTax ? requestTotal - requestTax : Number((requestTotal / 1.13).toFixed(2)));
    subtotal += fallbackSubtotal;
    tax += requestTax || Number((requestTotal - fallbackSubtotal).toFixed(2));
    total += requestTotal;

    const requestItems = Array.isArray(request.items) ? request.items : [];
    requestItems.forEach((item) => {
      const quantity = Math.max(0, Number(item.quantity || 0));
      const name = item.nameEn || item.nameKo || "Menu item";
      const tableCode = request.table_code || "";
      const lineTotal = Number(item.lineTotal ?? (Number(item.unitPrice || 0) * quantity));
      const customizations = Array.isArray(item.customizations) ? item.customizations : [];
      const customizationKey = formatOrderItemCustomizations(customizations).toLowerCase();
      const key = `${String(item.cartKey || name).toLowerCase()}::${customizationKey}::${String(tableCode).toLowerCase()}`;
      const current = itemMap.get(key) || { name, tableCode, customizations, quantity: 0, total: 0 };
      current.quantity += quantity;
      current.total += lineTotal;
      itemMap.set(key, current);
    });
  });

  const rows = [...itemMap.values()];
  return {
    orders,
    rows: rows.length
      ? rows
      : orders.map((request) => ({
          name: `Order #${request.id}`,
          tableCode: request.table_code || "",
          quantity: Math.max(1, Number(request.item_count || 1)),
          total: Number(request.total || 0)
        })),
    subtotal: Number(subtotal.toFixed(2)),
    tax: Number(tax.toFixed(2)),
    total: Number(total.toFixed(2))
  };
}

function renderSimpleBill(requests, {
  ariaLabel = "Bill items",
  emptyMessage = "No orders in the current session yet.",
  showTable = false,
  totalOverride = null
} = {}) {
  const bill = buildSimpleBillData(requests);
  const total = totalOverride !== null && Number.isFinite(Number(totalOverride))
    ? Number(totalOverride)
    : bill.total;

  return `
    <div class="table-current-order-summary" role="region" aria-label="${escapeHtml(ariaLabel)}">
      ${bill.rows.length ? `
        <div class="table-current-order-items">
          ${bill.rows.map((item) => `
            <div class="table-current-order-item">
              <strong>${escapeHtml(item.quantity)}×</strong>
              <div class="table-current-order-item-copy">
                <span>${escapeHtml(item.name)}</span>
                ${renderOrderItemCustomizations(item.customizations)}
                ${showTable && item.tableCode ? `<small>Table ${escapeHtml(item.tableCode)}</small>` : ""}
              </div>
              <b>${escapeHtml(formatRequestMoney(item.total))}</b>
            </div>
          `).join("")}
        </div>
      ` : `<p class="table-option-empty">${escapeHtml(emptyMessage)}</p>`}
      ${bill.rows.length ? `
        <div class="table-current-order-breakdown">
          <div><span>Subtotal</span><strong>${escapeHtml(formatRequestMoney(bill.subtotal))}</strong></div>
          <div><span>Tax</span><strong>${escapeHtml(formatRequestMoney(bill.tax))}</strong></div>
        </div>
      ` : ""}
      <div class="table-current-order-total">
        <div>
          <span>Total</span>
          <strong>${escapeHtml(formatRequestMoney(total))}</strong>
        </div>
        <small>${bill.orders.length} order${bill.orders.length === 1 ? "" : "s"}</small>
      </div>
    </div>
  `;
}

function renderCurrentTableOrderSummary(requests) {
  return renderSimpleBill(requests, {
    ariaLabel: "Current table bill",
    emptyMessage: "No orders in the current session yet."
  });
}

function renderTableOrderGuestSplits(history, partyId, { activeParty = null } = {}) {
  const container = document.getElementById("tableOrderGuestSplits");
  if (!container || !partyId) {
    if (container) container.innerHTML = "";
    return;
  }

  const currentGuests = activeParty
    ? getDiningPartyGuests(partyId)
    : state.tableOrderHistoryPartyGuests;
  const guestsById = new Map(
    currentGuests.map((guest) => [String(guest.id || ""), guest])
  );
  history.forEach((request) => {
    if (!request.guest_id || guestsById.has(request.guest_id)) return;
    guestsById.set(request.guest_id, {
      id: request.guest_id,
      display_code: String(request.guest_id).slice(0, 6).toUpperCase(),
      status: state.tableOrderHistoryCheckoutComplete ? "PAID" : "ACTIVE"
    });
  });

  const guestSections = [...guestsById.values()]
    .map((guest) => {
      const guestOrders = history
        .filter((request) => request.guest_id === guest.id && request.kind === "order")
        .sort((left, right) => new Date(right.created_at) - new Date(left.created_at));
      const total = guestOrders
        .filter((request) => request.status !== "canceled")
        .reduce((sum, request) => sum + Number(request.total || 0), 0);
      if (!guestOrders.length && guest.status !== "ACTIVE") return "";
      const status = state.tableOrderHistoryCheckoutComplete
        ? "PAID"
        : String(guest.status || "ACTIVE").toUpperCase();
      return `
        <details class="table-order-guest-split">
          <summary>
            <span>Guest ${escapeHtml(guest.display_code || String(guest.id).slice(0, 6))}</span>
            <strong>${escapeHtml(formatRequestMoney(total))}</strong>
            <em>${escapeHtml(status)}</em>
          </summary>
          <div class="table-order-guest-split-body">
            <div class="table-order-history-meta">
              <span>Guest ID</span>
              <span>${escapeHtml(guest.id)}</span>
            </div>
            ${guestOrders.length
              ? guestOrders.map((request) => renderTableOrderHistoryEntry(request, {
                  activePartyId: activeParty?.id || null
                })).join("")
              : '<p class="table-option-empty">No orders on this Guest bill.</p>'}
            ${status === "ACTIVE" ? `
              <button class="party-pay-btn" type="button" data-mark-guest-paid="${escapeHtml(guest.display_code)}">
                Mark Guest paid
              </button>
            ` : ""}
          </div>
        </details>
      `;
    })
    .filter(Boolean);

  container.innerHTML = guestSections.length
    ? `<h4>Split payment · Guest details</h4>${guestSections.join("")}`
    : "";
}

function renderTableOrderHistoryModal() {
  const tableCode = state.tableOrderHistoryTableCode;
  const title = document.getElementById("tableOrderHistoryTitle");
  const meta = document.getElementById("tableOrderHistoryMeta");
  const list = document.getElementById("tableOrderHistoryList");
  const detailButton = document.getElementById("toggleTableOrderHistoryDetails");
  const endButton = document.getElementById("endTableSessionFromHistory");
  const paymentSummary = document.getElementById("tableOrderPaymentSummary");
  const manualOrderPanel = document.getElementById("tableManualOrderPanel");
  const ledgerPanel = document.getElementById("tableOrderLedgerPanel");
  const auditPanel = document.getElementById("tableOrderAuditPanel");
  if (!tableCode || !title || !meta || !list || !detailButton || !endButton
    || !paymentSummary || !manualOrderPanel || !ledgerPanel || !auditPanel) return;

  const tableRecord = getDiningTableRecord(tableCode);
  const activeParty = tableRecord?.current_party_id ? getDiningParty(tableRecord.current_party_id) : null;
  const partyId = activeParty?.id || state.tableOrderHistoryPartyId;
  const partyTableCodes = activeParty
    ? getDiningPartyTables(activeParty.id, { activeOnly: true })
        .map((partyTable) => partyTable.table_code)
        .filter(Boolean)
    : state.tableOrderHistoryPartyTableCodes;
  const canUsePartyScope = Boolean(partyId && partyTableCodes.length > 1);
  if (!canUsePartyScope) state.tableOrderHistoryScope = "table";
  const partyQrs = activeParty ? getDiningPartyQrs(activeParty.id) : [];
  const activeSession = state.partyQrPoolAvailable ? null : getActiveTableSession(tableCode);
  const currentRequests = getCurrentTableSessionRequests(tableCode, activeParty, activeSession);
  const history = (state.tableOrderHistoryScope === "party" && partyId
    ? state.diningRequests.filter((request) => request.party_id === partyId)
    : getTableRequestHistory(tableCode))
    .slice()
    .sort((left, right) => new Date(right.created_at) - new Date(left.created_at));
  const sessionLabel = state.tableOrderHistoryCheckoutComplete && partyId
    ? "Payment complete"
    : activeParty
      ? `${formatDiningQrList(partyQrs)} · Active session`
      : activeSession
        ? `QR ${String(activeSession.qr_number).padStart(2, "0")} · Active session`
        : "No active session";

  const isDetailMode = state.tableOrderHistoryDetailMode;
  title.textContent = isDetailMode
    ? state.tableOrderHistoryScope === "party" && partyId
      ? `Tables ${partyTableCodes.join(" + ")} Details`
      : `Table ${tableCode} Details`
    : canUsePartyScope
      ? `Tables ${partyTableCodes.join(" + ")} Current Order`
      : `Table ${tableCode} Current Order`;
  meta.textContent = state.partyActionError || sessionLabel;
  meta.classList.toggle("is-error", Boolean(state.partyActionError));
  document.querySelector("#tableOrderHistoryModal .table-modal")?.classList.toggle("is-audit", isDetailMode);
  paymentSummary.innerHTML = activeParty && !isDetailMode
    ? state.tableOrderBalanceBusy && !state.tableOrderBalance
      ? '<p class="table-option-empty">Loading payment ledger…</p>'
      : renderLedgerSummary(state.tableOrderBalance)
    : "";
  manualOrderPanel.innerHTML = activeParty && !isDetailMode
    ? renderStaffManualOrderPanel(activeParty, tableCode)
    : "";
  ledgerPanel.innerHTML = activeParty && !isDetailMode && !state.tableOrderBalanceBusy
    ? renderPartyLedgerPanel(state.tableOrderBalance)
    : "";
  auditPanel.innerHTML = isDetailMode
    ? renderDiningPartyAuditPanel(state.tableOrderAudit)
    : "";

  if (isDetailMode) {
    list.innerHTML = "";
    document.getElementById("tableOrderGuestSplits").innerHTML = "";
  } else {
    list.innerHTML = renderCurrentTableOrderSummary(currentRequests);
    document.getElementById("tableOrderGuestSplits").innerHTML = "";
  }
  detailButton.hidden = !partyId;
  detailButton.textContent = isDetailMode ? "Back to Table" : "Details";
  endButton.hidden = state.tableOrderHistoryCheckoutComplete || (!activeParty && !activeSession);
  endButton.disabled = state.tableSessionEnding
    || Boolean(activeParty && (state.tableOrderBalanceBusy || Number(state.tableOrderBalance?.remaining || 0) > 0));
  const remainingAmount = Number(state.tableOrderBalance?.remaining || 0);
  endButton.textContent = state.tableSessionEnding
    ? "Closing…"
    : activeParty && state.tableOrderBalance?.ledger_enabled && remainingAmount > 0
      ? `Close Table · ${formatRequestMoney(remainingAmount)} remaining`
      : "Close Table";
}

function openTableOrderHistoryModal(tableCode, { detailMode = false } = {}) {
  const normalizedTableCode = String(tableCode || "").trim();
  if (!normalizedTableCode) return;
  state.partyActionError = "";
  const tableRecord = getDiningTableRecord(normalizedTableCode);
  const activeParty = tableRecord?.current_party_id ? getDiningParty(tableRecord.current_party_id) : null;
  const partyTableCodes = activeParty
    ? getDiningPartyTables(activeParty.id, { activeOnly: true })
        .map((partyTable) => partyTable.table_code)
        .filter(Boolean)
    : [];
  state.tableOrderHistoryTableCode = normalizedTableCode;
  state.tableOrderHistoryPartyId = activeParty?.id || null;
  state.tableOrderHistoryPartyTableCodes = partyTableCodes;
  state.tableOrderHistoryPartyGuests = activeParty
    ? getDiningPartyGuests(activeParty.id).map((guest) => ({ ...guest }))
    : [];
  state.tableOrderBalance = null;
  state.tableOrderAudit = null;
  state.tableOrderAuditPartyId = null;
  state.tableOrderAuditError = "";
  state.tableOrderHistoryCheckoutComplete = false;
  state.tableOrderHistoryDetailMode = detailMode;
  state.tableOrderHistoryScope = partyTableCodes.length > 1 ? "party" : "table";
  renderTableOrderHistoryModal();
  const modal = document.getElementById("tableOrderHistoryModal");
  modal?.classList.add("is-open");
  modal?.setAttribute("aria-hidden", "false");
  window.setTimeout(() => document.getElementById("dismissTableOrderHistory")?.focus(), 0);
  if (activeParty?.id) {
    loadTableOrderBalance(activeParty.id);
    loadDiningStaffMenu();
    if (detailMode) loadDiningPartyAudit(activeParty.id);
  }
}

function openPartyCheckout(partyId) {
  const firstTable = getDiningPartyTables(partyId, { activeOnly: true })
    .map((partyTable) => partyTable.table_code)
    .find(Boolean);
  if (firstTable) openTableOrderHistoryModal(firstTable);
}

function closeTableOrderHistoryModal() {
  if (state.tableSessionEnding) return;
  state.tableOrderHistoryTableCode = null;
  state.tableOrderHistoryScope = "table";
  state.tableOrderHistoryPartyId = null;
  state.tableOrderHistoryPartyTableCodes = [];
  state.tableOrderHistoryPartyGuests = [];
  state.tableOrderBalance = null;
  state.staffManualOrderOpen = false;
  state.staffMenuQuery = "";
  state.staffMenuCategory = "All";
  state.staffManualCart = {};
  state.staffManualNote = "";
  state.tableOrderAudit = null;
  state.tableOrderAuditPartyId = null;
  state.tableOrderAuditBusy = false;
  state.tableOrderAuditError = "";
  state.tableOrderHistoryCheckoutComplete = false;
  state.tableOrderHistoryDetailMode = false;
  const modal = document.getElementById("tableOrderHistoryModal");
  modal?.classList.remove("is-open");
  modal?.setAttribute("aria-hidden", "true");
}

function closeQrAssignmentModal() {
  if (state.partySetupSaving) return;
  const modal = document.getElementById("qrAssignmentModal");
  state.qrAssignmentTableCodes = [];
  state.qrAssignmentSelectedNumbers = new Set();
  state.selectedPartyTableCodes = new Set();
  modal?.classList.remove("is-open");
  modal?.setAttribute("aria-hidden", "true");
  renderTableMap();
}

function renderQrAssignmentOptions() {
  const options = document.getElementById("qrAssignmentOptions");
  const empty = document.getElementById("qrAssignmentEmpty");
  const meta = document.getElementById("qrAssignmentMeta");
  const summary = document.getElementById("qrAssignmentSelectionSummary");
  const preview = document.getElementById("qrAssignmentPreview");
  const confirmButton = document.getElementById("confirmQrAssignment");
  if (!options || !empty || !meta || !summary || !preview || !confirmButton) return;
  const tableCodes = state.qrAssignmentTableCodes;
  const selectedQrNumbers = [...state.qrAssignmentSelectedNumbers];
  const availableQrNumbers = Array.from({ length: DINING_QR_COUNT }, (_, index) => index + 1)
    .filter((qrNumber) => !getActiveDiningPartyQr(qrNumber));
  const tableLabel = getSelectedPartyTableLabel(tableCodes);
  meta.textContent = `${tableCodes.length} table${tableCodes.length === 1 ? "" : "s"}: ${tableLabel} · Choose one available QR.`;
  summary.textContent = selectedQrNumbers.length
    ? `QR ${String(selectedQrNumbers[0]).padStart(2, "0")} selected for ${tableLabel}`
    : "No QR selected";
  empty.hidden = availableQrNumbers.length > 0;
  options.innerHTML = availableQrNumbers.map((qrNumber) => `
    <button
      class="qr-assignment-option ${state.qrAssignmentSelectedNumbers.has(qrNumber) ? "is-selected" : ""}"
      type="button"
      data-select-party-qr="${qrNumber}"
      aria-pressed="${state.qrAssignmentSelectedNumbers.has(qrNumber) ? "true" : "false"}"
      ${state.partySetupSaving ? "disabled" : ""}
    >QR ${String(qrNumber).padStart(2, "0")}</button>
  `).join("");

  preview.hidden = selectedQrNumbers.length === 0;
  preview.innerHTML = selectedQrNumbers.map((qrNumber) => (
    `<span>QR ${String(qrNumber).padStart(2, "0")} → ${escapeHtml(tableLabel)} · combined session</span>`
  )).join("");
  confirmButton.disabled = selectedQrNumbers.length !== 1 || tableCodes.length < 1 || state.partySetupSaving;
  const selectedQrLabel = selectedQrNumbers.length
    ? `QR ${String(selectedQrNumbers[0]).padStart(2, "0")}`
    : "Choose QR";
  confirmButton.textContent = state.partySetupSaving
    ? "Assigning…"
    : selectedQrNumbers.length
      ? `Activate ${selectedQrLabel}`
      : "Choose a QR";
}

function openQrAssignmentModal() {
  const tableCodes = [...state.selectedPartyTableCodes];
  if (tableCodes.length < 1 || state.partySetupSaving) return;
  if (!state.partyQrPoolAvailable) {
    state.partyActionError = "Table assignment is unavailable. Refresh or contact your manager.";
    renderDiningRequests();
    return;
  }
  state.qrAssignmentTableCodes = tableCodes;
  state.qrAssignmentSelectedNumbers = new Set();
  renderQrAssignmentOptions();
  const modal = document.getElementById("qrAssignmentModal");
  modal?.classList.add("is-open");
  modal?.setAttribute("aria-hidden", "false");
  window.setTimeout(() => document.querySelector("#qrAssignmentOptions button")?.focus(), 0);
}

function toggleQrAssignmentNumber(qrNumber) {
  if (
    state.partySetupSaving
    || !Number.isInteger(qrNumber)
    || qrNumber < 1
    || qrNumber > DINING_QR_COUNT
    || getActiveDiningPartyQr(qrNumber)
  ) {
    return;
  }
  state.qrAssignmentSelectedNumbers = state.qrAssignmentSelectedNumbers.has(qrNumber)
    ? new Set()
    : new Set([qrNumber]);
  renderQrAssignmentOptions();
}

async function endQrSession(qrNumber) {
  if (!Number.isInteger(qrNumber) || qrNumber < 1 || qrNumber > DINING_QR_COUNT) return false;
  const activeAssignment = getActiveDiningPartyQr(qrNumber);
  if (activeAssignment?.party_id) {
    return closeDiningParty(activeAssignment.party_id);
  }
  if (state.qrSessionUpdatingNumbers.has(qrNumber)) return false;
  state.qrSessionUpdatingNumbers.add(qrNumber);
  state.qrSessionActionError = "";
  renderDiningRequests();
  let succeeded = false;

  try {
    await callQueenDiningRpc("reset_dining_qr_session", {
      p_branch: branchLabel.toLowerCase(),
      p_qr_number: qrNumber
    });

    const sessions = await fetchQrSessions();
    state.qrSessions = sessions;
    state.qrSessionLoadError = false;
    succeeded = true;
  } catch (error) {
    console.error("QR session end failed", error);
    state.qrSessionActionError = `QR ${String(qrNumber).padStart(2, "0")} session could not be ended. Please try again.`;
  } finally {
    state.qrSessionUpdatingNumbers.delete(qrNumber);
    renderDiningRequests();
  }
  return succeeded;
}

async function callQueenDiningRpc(functionName, payload) {
  const { url } = SUPABASE_CONFIG;
  const response = await fetch(`${url}/rest/v1/rpc/${functionName}`, {
    method: "POST",
    headers: await getStaffApiHeaders({ json: true }),
    body: JSON.stringify(payload)
  });
  const responseText = await response.text();
  if (!response.ok) {
    const error = new Error(`${functionName} failed (${response.status}): ${responseText}`);
    error.status = response.status;
    throw error;
  }
  return responseText ? JSON.parse(responseText) : null;
}

let businessDayRefreshId = 0;
async function refreshBusinessDay() {
  const refreshId = ++businessDayRefreshId;
  const status = document.getElementById("businessDayStatus");
  let day;
  try {
    day = await callQueenDiningRpc("get_current_dining_business_day", {
      p_branch: branchLabel.toLowerCase()
    });
    if (!day?.business_date) throw new Error("Missing Business Day");
  } catch (error) {
    if (refreshId !== businessDayRefreshId) return;
    console.error("Business Day refresh failed", error);
    status.textContent = "Business Day unavailable";
    return;
  }
  if (refreshId !== businessDayRefreshId) return;
  const previous = state.businessDate;
  state.businessDate = day.business_date;
  const remaining = Math.max(Number(day.total || 0) - Number(day.paid || 0), 0);
  status.textContent = `Business Day ${day.business_date} · ${formatRequestMoney(remaining)} remaining`;
  if (day.prior_remaining > 0) {
    status.textContent += ` · ${formatRequestMoney(day.prior_remaining)} from earlier days`;
  }

  // Follow the rollover unless staff are browsing an older date.
  if (previous !== state.businessDate) {
    if (state.orderHistoryDate === previous) state.orderHistoryDate = state.businessDate;
    if (state.servedOrderHistoryDate === previous) state.servedOrderHistoryDate = state.businessDate;
    renderPastOrderHistory();
    renderServedOrderHistory();
  }
}

function createPaymentIdempotencyKey() {
  if (typeof crypto?.randomUUID === "function") return crypto.randomUUID();
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (character) => {
    const random = Math.floor(Math.random() * 16);
    const value = character === "x" ? random : ((random & 3) | 8);
    return value.toString(16);
  });
}

function renderLedgerSummary(balance) {
  if (!balance?.ledger_enabled) return "";
  return `
    <div class="payment-ledger-summary" aria-label="Payment ledger totals">
      <div><span>Total</span><strong>${escapeHtml(formatRequestMoney(balance.total))}</strong></div>
      <div><span>Paid</span><strong>${escapeHtml(formatRequestMoney(balance.paid))}</strong></div>
      <div><span>Remaining</span><strong>${escapeHtml(formatRequestMoney(balance.remaining))}</strong></div>
    </div>
  `;
}

function normalizeStaffMenuSearch(value = "") {
  return String(value || "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9\u1100-\u11ff\u3130-\u318f\uac00-\ud7af]+/g, " ")
    .trim();
}

function getFilteredStaffMenuItems() {
  const queryParts = normalizeStaffMenuSearch(state.staffMenuQuery).split(/\s+/).filter(Boolean);
  const category = String(state.staffMenuCategory || "All");
  return state.staffMenuItems.filter((item) => {
    if (category !== "All" && String(item.category || "Uncategorized") !== category) return false;
    if (!queryParts.length) return true;
    const haystack = normalizeStaffMenuSearch([
      item.name_ko,
      item.name_en,
      item.romanized_name,
      item.label,
      item.category,
      item.tags
    ].filter(Boolean).join(" "));
    return queryParts.every((part) => haystack.includes(part));
  });
}

function renderStaffMenuResultRows() {
  const items = getFilteredStaffMenuItems();
  const visibleItems = items.slice(0, 60);
  const rows = visibleItems.length ? visibleItems.map((item) => {
    const quantity = Math.max(0, Number(state.staffManualCart[String(item.id)] || 0));
    const primaryName = item.name_ko || item.name_en || `Menu ${item.id}`;
    const secondaryNames = [item.name_en, item.romanized_name]
      .filter((name, index, values) => name && name !== primaryName && values.indexOf(name) === index);
    return `
      <div class="staff-order-result" data-staff-menu-row="${escapeHtml(item.id)}">
        <div class="staff-order-result-copy">
          <strong>${escapeHtml(primaryName)} · ${escapeHtml(formatRequestMoney(item.price))}</strong>
          <small>${escapeHtml(secondaryNames.join(" · ") || item.category || "Menu")}</small>
        </div>
        <div class="staff-order-stepper" aria-label="Quantity for ${escapeHtml(primaryName)}">
          <button type="button" data-staff-menu-decrement="${escapeHtml(item.id)}"
            ${quantity <= 0 || state.staffManualOrderSaving ? "disabled" : ""}>−</button>
          <span>${escapeHtml(quantity)}</span>
          <button type="button" data-staff-menu-increment="${escapeHtml(item.id)}"
            ${quantity >= 50 || state.staffManualOrderSaving ? "disabled" : ""}>+</button>
        </div>
      </div>
    `;
  }).join("") : '<p class="table-option-empty">No menu matches this search.</p>';
  return {
    rows,
    count: `${items.length} match${items.length === 1 ? "" : "es"}${items.length > visibleItems.length ? " · refine search" : ""}`
  };
}

function refreshStaffMenuSearchResults() {
  const result = renderStaffMenuResultRows();
  const rows = document.getElementById("staffManualMenuResults");
  const count = document.getElementById("staffManualMenuResultCount");
  if (rows) rows.innerHTML = result.rows;
  if (count) count.textContent = result.count;
}

function renderStaffManualOrderPanel(activeParty, tableCode) {
  if (!activeParty?.id) return "";
  if (!state.staffManualOrderOpen) {
    return `
      <section class="staff-order-panel" aria-label="Staff manual order">
        <button class="staff-order-launch" type="button" data-open-staff-order="true">+ Add Order</button>
      </section>
    `;
  }
  if (state.staffMenuBusy && !state.staffMenuLoaded) {
    return '<div class="staff-order-panel"><div class="staff-order-panel-head"><h4>Add Order</h4><button type="button" data-close-staff-order="true">Done</button></div><p class="table-option-empty">Loading staff menu…</p></div>';
  }
  if (state.staffMenuError) {
    return `<div class="staff-order-panel"><div class="staff-order-panel-head"><h4>Add Order</h4><button type="button" data-close-staff-order="true">Done</button></div><p class="table-option-empty">${escapeHtml(state.staffMenuError)}</p></div>`;
  }
  const menuItems = state.staffMenuItems;
  if (!menuItems.length) {
    return '<div class="staff-order-panel"><div class="staff-order-panel-head"><h4>Add Order</h4><button type="button" data-close-staff-order="true">Done</button></div><p class="table-option-empty">No available menu items.</p></div>';
  }
  const categories = ["All", ...new Set(menuItems.map((item) => String(item.category || "Uncategorized")))];
  const result = renderStaffMenuResultRows();
  const cartItems = Object.entries(state.staffManualCart)
    .map(([menuId, quantity]) => ({
      item: menuItems.find((entry) => String(entry.id) === menuId),
      quantity: Math.max(0, Number(quantity || 0))
    }))
    .filter((entry) => entry.item && entry.quantity > 0);
  const cartQuantity = cartItems.reduce((sum, entry) => sum + entry.quantity, 0);
  const cartSubtotal = cartItems.reduce((sum, entry) => sum + (Number(entry.item.price || 0) * entry.quantity), 0);
  return `
    <section class="staff-order-panel" aria-label="Staff manual order">
      <div class="staff-order-panel-head">
        <h4>+ Add Order · Table ${escapeHtml(tableCode)}</h4>
        <button type="button" data-close-staff-order="true">Done</button>
      </div>
      <input class="staff-order-search" id="staffManualMenuSearch" type="search"
        value="${escapeHtml(state.staffMenuQuery)}" placeholder="Search Korean, English, or pronunciation"
        autocomplete="off" aria-label="Search staff menu" />
      <div class="staff-order-categories" aria-label="Menu categories">
        ${categories.map((category) => `
          <button class="staff-order-category ${category === state.staffMenuCategory ? "is-active" : ""}"
            type="button" data-staff-menu-category="${escapeHtml(category)}">${escapeHtml(category)}</button>
        `).join("")}
      </div>
      <p class="staff-order-result-count" id="staffManualMenuResultCount">${escapeHtml(result.count)}</p>
      <div class="staff-order-results" id="staffManualMenuResults">${result.rows}</div>
      <div class="staff-order-cart">
        <div class="staff-order-cart-head">
          <h4>${escapeHtml(cartQuantity)} queued · ${escapeHtml(formatRequestMoney(cartSubtotal))} menu subtotal</h4>
          ${cartQuantity ? '<button type="button" data-clear-staff-order="true">Clear</button>' : ""}
        </div>
        ${cartItems.length ? `<div class="staff-order-cart-items">${cartItems.map(({ item, quantity }) => `
          <span>${escapeHtml(quantity)}× ${escapeHtml(item.name_ko || item.name_en || `Menu ${item.id}`)}</span>
        `).join("")}</div>` : ""}
        <input class="staff-order-note" id="staffManualNote" type="text" maxlength="1000"
          value="${escapeHtml(state.staffManualNote)}" placeholder="Optional order note"
          aria-label="Manual order note" ${state.staffManualOrderSaving ? "disabled" : ""} />
        <button class="party-pay-btn" type="button" data-submit-staff-order="true"
          ${state.staffManualOrderSaving || !cartQuantity ? "disabled" : ""}>
          ${state.staffManualOrderSaving ? "Adding…" : `Add ${cartQuantity || ""} item${cartQuantity === 1 ? "" : "s"}`}
        </button>
      </div>
    </section>
  `;
}

function renderPartyLedgerPanel(balance) {
  if (!balance?.ledger_enabled) return "";
  const items = Array.isArray(balance.items) ? balance.items : [];
  const payableItems = items.filter((item) => Number(item.remaining || 0) > 0);
  return `
    <section class="party-ledger-panel" aria-label="Current item quantities and payment allocations">
      <h4>Current items · unpaid items only can be adjusted</h4>
      <div class="party-ledger-items">
        ${items.length ? items.map((item) => {
          const itemId = Number(item.order_item_id);
          const quantity = Math.max(0, Number(item.quantity || 0));
          const originalQuantity = Math.max(quantity, Number(item.original_quantity || quantity));
          const paid = Number(item.paid || 0);
          const isLocked = paid > 0 || item.locked === true;
          const isSaving = state.adjustmentSavingIds.has(itemId);
          const sourceLabel = item.added_by === "staff" || item.source === "staff-manual" ? "Staff" : "Guest";
          const itemStatus = String(item.status || "new").toUpperCase();
          return `
            <div class="party-ledger-item" data-ledger-order-item="${escapeHtml(itemId)}">
              <div class="party-ledger-item-copy">
                <strong>${escapeHtml(item.name_ko || item.name_en || `Item ${itemId}`)} · ${escapeHtml(formatRequestMoney(item.total))}<span class="party-ledger-status">${escapeHtml(itemStatus)}</span></strong>
                <small>${escapeHtml(sourceLabel)}${item.guest_id ? ` ${escapeHtml(String(item.guest_id).slice(0, 6).toUpperCase())}` : ""} · Original ${escapeHtml(originalQuantity)} → Current ${escapeHtml(quantity)} · ${escapeHtml(formatRequestMoney(paid))} paid · ${escapeHtml(formatRequestMoney(item.remaining))} remaining</small>
              </div>
              ${quantity > 0 && !isLocked ? `
                <div class="party-ledger-item-actions">
                  <input type="number" inputmode="numeric" min="0" max="${escapeHtml(Math.max(quantity - 1, 0))}"
                    value="${escapeHtml(Math.max(quantity - 1, 0))}" data-adjust-quantity-input="${escapeHtml(itemId)}"
                    aria-label="New quantity for ${escapeHtml(item.name_en || item.name_ko || `Item ${itemId}`)}"
                    ${isSaving ? "disabled" : ""} />
                  <input type="text" maxlength="240" data-adjust-reason-input="${escapeHtml(itemId)}"
                    aria-label="Adjustment reason for ${escapeHtml(item.name_en || item.name_ko || `Item ${itemId}`)}"
                    placeholder="Reason (optional)" ${isSaving ? "disabled" : ""} />
                  <button type="button" data-adjust-order-item="${escapeHtml(itemId)}" ${isSaving ? "disabled" : ""}>Adjust</button>
                  <button class="is-danger" type="button" data-cancel-order-item="${escapeHtml(itemId)}" ${isSaving ? "disabled" : ""}>Cancel</button>
                </div>
              ` : isLocked ? `<span class="party-ledger-lock">Payment locked · ${escapeHtml(formatRequestMoney(paid))} allocated</span>` : '<span class="party-ledger-lock">Canceled</span>'}
            </div>
          `;
        }).join("") : '<p class="table-option-empty">No order items yet.</p>'}
      </div>
      ${payableItems.length ? `
        <h4>Record Party payment</h4>
        <div class="payment-allocation-list">
          ${payableItems.map((item) => `
            <label class="payment-allocation-row">
              <span>
                <strong>${escapeHtml(item.name_en || item.name_ko || `Item ${item.order_item_id}`)}</strong>
                <small>${escapeHtml(formatRequestMoney(item.paid))} paid · ${escapeHtml(formatRequestMoney(item.remaining))} remaining</small>
              </span>
              <input type="number" inputmode="decimal" min="0"
                max="${escapeHtml(Number(item.remaining || 0).toFixed(2))}" step="0.01"
                value="${escapeHtml(Number(item.remaining || 0).toFixed(2))}"
                data-party-payment-order-item-id="${escapeHtml(item.order_item_id)}"
                aria-label="Party payment for ${escapeHtml(item.name_en || item.name_ko || `Item ${item.order_item_id}`)}"
                ${state.partyPaymentSaving ? "disabled" : ""} />
            </label>
          `).join("")}
        </div>
        <button class="party-pay-btn" type="button" data-record-party-payment="true"
          ${state.partyPaymentSaving ? "disabled" : ""}>
          ${state.partyPaymentSaving ? "Recording…" : "Record selected Party payment"}
        </button>
      ` : ""}
    </section>
  `;
}

function formatDiningAuditTime(value) {
  if (value === null || value === undefined || value === "") return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value ? String(value) : "—";
  return new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit"
  }).format(date);
}

function getDiningAuditGuest(audit, guestId) {
  return (Array.isArray(audit?.guests) ? audit.guests : [])
    .find((guest) => String(guest.id) === String(guestId));
}

function getDiningAuditActorLabel(audit, {
  authUserId = null,
  credentialId = null,
  guestId = null,
  fallback = "Staff"
} = {}) {
  if (guestId) {
    const guest = getDiningAuditGuest(audit, guestId);
    return guest?.display_code ? `Guest ${guest.display_code}` : `Guest ${String(guestId).slice(0, 6).toUpperCase()}`;
  }
  const actors = Array.isArray(audit?.actors) ? audit.actors : [];
  const actor = actors.find((entry) => (
    credentialId && String(entry.credential_id) === String(credentialId)
  ) || (
    authUserId && String(entry.auth_user_id) === String(authUserId)
  ));
  if (actor?.label) return actor.label;
  if (credentialId) return `Staff #${credentialId}`;
  return fallback;
}

function renderDiningAuditJson(value) {
  if (value == null) return "";
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return escapeHtml(text === "{}" ? "" : text);
}

function renderDiningPartyAuditTimeline(audit) {
  const itemsById = new Map((audit.order_items || []).map((item) => [Number(item.id), item]));
  const requestsById = new Map((audit.requests || []).map((request) => [Number(request.id), request]));
  const allocationsByPayment = new Map();
  (audit.allocations || []).forEach((allocation) => {
    const paymentId = Number(allocation.payment_id);
    allocationsByPayment.set(paymentId, [...(allocationsByPayment.get(paymentId) || []), allocation]);
  });
  const timeline = [];

  (audit.requests || []).forEach((request) => {
    const sourceIsStaff = request.source === "staff-manual" || request.added_by === "staff";
    const actor = sourceIsStaff
      ? getDiningAuditActorLabel(audit, {
          authUserId: request.created_by_staff_auth_user_id,
          credentialId: request.created_by_staff_credential_id
        })
      : getDiningAuditActorLabel(audit, { guestId: request.guest_id, fallback: "Guest" });
    timeline.push({
      time: request.created_at,
      title: `${sourceIsStaff ? "Staff Manual" : "Guest QR"} order #${request.id}`,
      detail: `${actor} · Table ${request.table_code || "—"} · ${request.item_count || 0} item${Number(request.item_count) === 1 ? "" : "s"} · ${formatRequestMoney(request.total)}`
    });
  });

  (audit.order_events || []).filter((event) => event.event_type !== "CREATED").forEach((event) => {
    const request = requestsById.get(Number(event.request_id));
    const previousStatus = event.previous_value?.status;
    const nextStatus = event.next_value?.status;
    const statusChange = previousStatus || nextStatus ? `${previousStatus || "—"} → ${nextStatus || "—"}` : "";
    timeline.push({
      time: event.created_at,
      title: `${String(event.event_type || "EVENT").replaceAll("_", " ")} · Order #${event.request_id}`,
      detail: [
        event.actor ? String(event.actor).replace(/^./, (letter) => letter.toUpperCase()) : "System",
        request?.table_code ? `Table ${request.table_code}` : "",
        statusChange,
        event.note
      ].filter(Boolean).join(" · ")
    });
  });

  (audit.adjustments || []).forEach((adjustment) => {
    const item = itemsById.get(Number(adjustment.order_item_id));
    const actor = getDiningAuditActorLabel(audit, {
      authUserId: adjustment.adjusted_by_auth_user_id,
      credentialId: adjustment.adjusted_by_credential_id
    });
    timeline.push({
      time: adjustment.created_at,
      title: `${Number(adjustment.quantity_after) === 0 ? "Item canceled" : "Quantity adjusted"} · ${item?.name_ko || item?.name_en || `Item #${adjustment.order_item_id}`}`,
      detail: `${actor} · ${adjustment.quantity_before} → ${adjustment.quantity_after}${adjustment.reason ? ` · ${adjustment.reason}` : ""}`
    });
  });

  (audit.payments || []).forEach((payment) => {
    const recorder = getDiningAuditActorLabel(audit, {
      authUserId: payment.recorded_by_auth_user_id,
      credentialId: payment.recorded_by_credential_id
    });
    const payer = payment.payer_guest_id
      ? getDiningAuditActorLabel(audit, { guestId: payment.payer_guest_id })
      : "Party / Cashier";
    const allocationText = (allocationsByPayment.get(Number(payment.id)) || []).map((allocation) => {
      const item = itemsById.get(Number(allocation.order_item_id));
      return `${item?.name_ko || item?.name_en || `Item #${allocation.order_item_id}`} ${formatRequestMoney(allocation.amount)}`;
    }).join(" · ");
    timeline.push({
      time: payment.created_at,
      title: `Payment #${payment.id} · ${formatRequestMoney(payment.amount)}`,
      detail: `${payer} · recorded by ${recorder}${allocationText ? ` · ${allocationText}` : ""}`
    });
  });

  return timeline.sort((left, right) => new Date(left.time) - new Date(right.time)).map((entry) => `
    <div class="dining-audit-timeline-row">
      <small>${escapeHtml(formatDiningAuditTime(entry.time))}</small>
      <div><strong>${escapeHtml(entry.title)}</strong><span>${escapeHtml(entry.detail)}</span></div>
    </div>
  `).join("") || '<p class="table-option-empty">No audit timeline entries.</p>';
}

function renderDiningPartyAuditOrders(audit) {
  const allItems = Array.isArray(audit.order_items) ? audit.order_items : [];
  const allAdjustments = Array.isArray(audit.adjustments) ? audit.adjustments : [];
  const allAllocations = Array.isArray(audit.allocations) ? audit.allocations : [];
  return (audit.requests || []).map((request) => {
    const items = allItems.filter((item) => Number(item.request_id) === Number(request.id));
    const sourceIsStaff = request.source === "staff-manual" || request.added_by === "staff";
    const actor = sourceIsStaff
      ? getDiningAuditActorLabel(audit, {
          authUserId: request.created_by_staff_auth_user_id,
          credentialId: request.created_by_staff_credential_id
        })
      : getDiningAuditActorLabel(audit, { guestId: request.guest_id, fallback: "Guest" });
    return `
      <details class="dining-audit-order">
        <summary>Order #${escapeHtml(request.id)} · ${escapeHtml(sourceIsStaff ? "Staff Manual" : "Guest QR")} · ${escapeHtml(formatRequestMoney(request.total))} · ${escapeHtml(String(request.status || "new").toUpperCase())}</summary>
        <div class="dining-audit-order-body">
          <div class="dining-audit-grid">
            <div class="dining-audit-fact"><span>Ordered by</span><strong>${escapeHtml(actor)}</strong></div>
            <div class="dining-audit-fact"><span>Ordered at</span><strong>${escapeHtml(formatDiningAuditTime(request.created_at))}</strong></div>
            <div class="dining-audit-fact"><span>Table / QR</span><strong>${escapeHtml(request.table_code || "—")} / ${request.qr_number ? `QR ${String(request.qr_number).padStart(2, "0")}` : "Staff"}</strong></div>
            <div class="dining-audit-fact"><span>Original → Current</span><strong>${escapeHtml(formatRequestMoney(request.original_total))} → ${escapeHtml(formatRequestMoney(request.total))}</strong></div>
          </div>
          ${request.note ? `<div class="dining-audit-row"><small>Order note</small><strong>${escapeHtml(request.note)}</strong></div>` : ""}
          ${items.map((item) => {
            const adjustments = allAdjustments.filter((entry) => Number(entry.order_item_id) === Number(item.id));
            const allocations = allAllocations.filter((entry) => Number(entry.order_item_id) === Number(item.id));
            return `
              <div class="dining-audit-row">
                <small>Item #${escapeHtml(item.id)} · ${escapeHtml(String(item.status || "new").toUpperCase())}${item.payment_locked ? " · PAYMENT LOCKED" : ""}</small>
                <strong>${escapeHtml(item.name_ko || item.name_en || `Item ${item.id}`)} · Original ${escapeHtml(item.original_quantity)} ${Number(item.adjustment_quantity) ? `(${Number(item.adjustment_quantity)})` : ""} → Current ${escapeHtml(item.current_quantity)}</strong>
                <div class="dining-audit-json">Original ${escapeHtml(formatRequestMoney(item.original_total))} · Adjusted ${escapeHtml(formatRequestMoney(item.adjustment_total))} · Current ${escapeHtml(formatRequestMoney(item.current_total))} · Paid ${escapeHtml(formatRequestMoney(item.paid))} · Remaining ${escapeHtml(formatRequestMoney(item.remaining))}</div>
                ${adjustments.map((entry) => `<div class="dining-audit-json">${escapeHtml(formatDiningAuditTime(entry.created_at))} · ${escapeHtml(getDiningAuditActorLabel(audit, { authUserId: entry.adjusted_by_auth_user_id, credentialId: entry.adjusted_by_credential_id }))} · ${escapeHtml(entry.quantity_before)} → ${escapeHtml(entry.quantity_after)}${entry.reason ? ` · ${escapeHtml(entry.reason)}` : ""}</div>`).join("")}
                ${allocations.map((entry) => `<div class="dining-audit-json">Allocation #${escapeHtml(entry.id)} · Payment #${escapeHtml(entry.payment_id)} · ${escapeHtml(formatRequestMoney(entry.amount))} · ${escapeHtml(formatDiningAuditTime(entry.created_at))}</div>`).join("")}
              </div>
            `;
          }).join("") || '<p class="table-option-empty">No item rows.</p>'}
        </div>
      </details>
    `;
  }).join("") || '<p class="table-option-empty">No requests for this Party.</p>';
}

function renderDiningPartyAuditPanel(audit) {
  if (state.tableOrderAuditBusy && !audit) {
    return '<div class="dining-audit-panel"><p class="table-option-empty">Loading complete Party audit…</p></div>';
  }
  if (state.tableOrderAuditError) {
    return `<div class="dining-audit-panel"><p class="table-option-empty">${escapeHtml(state.tableOrderAuditError)}</p></div>`;
  }
  if (!audit?.party) {
    return '<div class="dining-audit-panel"><p class="table-option-empty">No Party audit is available.</p></div>';
  }
  const party = audit.party;
  const day = audit.business_day || {};
  const balance = audit.balance || {};
  const tables = Array.isArray(audit.tables) ? audit.tables : [];
  const qrs = Array.isArray(audit.qrs) ? audit.qrs : [];
  const sessions = Array.isArray(audit.qr_sessions) ? audit.qr_sessions : [];
  const guests = Array.isArray(audit.guests) ? audit.guests : [];
  const guestEvents = Array.isArray(audit.guest_events) ? audit.guest_events : [];
  const itemsById = new Map((audit.order_items || []).map((item) => [Number(item.id), item]));
  return `
    <div class="dining-audit-panel" aria-label="Dining Party audit">
      <details class="dining-audit-section" open>
        <summary><span>Session overview</span><small>Business Day · Party · Table · QR · totals</small></summary>
        <div class="dining-audit-body">
          <div class="dining-audit-grid">
            <div class="dining-audit-fact"><span>Business Day</span><strong>#${escapeHtml(day.id || party.business_day_id || "—")} · ${escapeHtml(day.business_date || "—")} · ${escapeHtml(day.status || "—")}</strong></div>
            <div class="dining-audit-fact"><span>Dining Session / Party</span><strong>#${escapeHtml(party.id)} · ${escapeHtml(party.status)}</strong></div>
            <div class="dining-audit-fact"><span>Table history</span><strong>${escapeHtml(tables.map((entry) => entry.table_code).filter(Boolean).join(" + ") || "—")}</strong></div>
            <div class="dining-audit-fact"><span>QR history</span><strong>${escapeHtml(qrs.map((entry) => `QR ${String(entry.qr_number).padStart(2, "0")}`).join(" · ") || "—")}</strong></div>
            <div class="dining-audit-fact"><span>Total</span><strong>${escapeHtml(formatRequestMoney(balance.total))}</strong></div>
            <div class="dining-audit-fact"><span>Paid</span><strong>${escapeHtml(formatRequestMoney(balance.paid))}</strong></div>
            <div class="dining-audit-fact"><span>Remaining</span><strong>${escapeHtml(formatRequestMoney(balance.remaining))}</strong></div>
            <div class="dining-audit-fact"><span>Opened / Closed</span><strong>${escapeHtml(formatDiningAuditTime(party.created_at))} / ${party.closed_at ? escapeHtml(formatDiningAuditTime(party.closed_at)) : "Active"}</strong></div>
          </div>
          ${tables.map((entry) => `<div class="dining-audit-row"><small>Table ${escapeHtml(entry.table_code)} · table_id ${escapeHtml(entry.table_id)}</small><strong>${escapeHtml(formatDiningAuditTime(entry.joined_at))} → ${entry.left_at ? escapeHtml(formatDiningAuditTime(entry.left_at)) : "Active"}</strong></div>`).join("")}
          ${qrs.map((entry) => `<div class="dining-audit-row"><small>QR ${escapeHtml(String(entry.qr_number).padStart(2, "0"))} · table_id ${escapeHtml(entry.table_id)}</small><strong>${escapeHtml(formatDiningAuditTime(entry.assigned_at))} → ${entry.released_at ? escapeHtml(formatDiningAuditTime(entry.released_at)) : "Active"}</strong></div>`).join("")}
          ${sessions.map((entry) => `<div class="dining-audit-row"><small>QR Session #${escapeHtml(entry.id)} · ${escapeHtml(entry.status)}</small><strong>${escapeHtml(formatDiningAuditTime(entry.started_at))} → ${entry.ended_at ? escapeHtml(formatDiningAuditTime(entry.ended_at)) : "Active"}${entry.ended_reason ? ` · ${escapeHtml(entry.ended_reason)}` : ""}</strong></div>`).join("")}
        </div>
      </details>
      <details class="dining-audit-section" open>
        <summary><span>Audit timeline</span><small>Order → adjustment → status → payment</small></summary>
        <div class="dining-audit-body">${renderDiningPartyAuditTimeline(audit)}</div>
      </details>
      <details class="dining-audit-section">
        <summary><span>Orders & items</span><small>${escapeHtml((audit.requests || []).length)} requests · ${escapeHtml((audit.order_items || []).length)} item rows</small></summary>
        <div class="dining-audit-body">${renderDiningPartyAuditOrders(audit)}</div>
      </details>
      <details class="dining-audit-section">
        <summary><span>Payments & allocations</span><small>${escapeHtml((audit.payments || []).length)} payments · ${escapeHtml((audit.allocations || []).length)} allocations</small></summary>
        <div class="dining-audit-body">
          ${(audit.payments || []).map((payment) => {
            const allocations = (audit.allocations || []).filter((entry) => Number(entry.payment_id) === Number(payment.id));
            const recorder = getDiningAuditActorLabel(audit, { authUserId: payment.recorded_by_auth_user_id, credentialId: payment.recorded_by_credential_id });
            const payer = payment.payer_guest_id ? getDiningAuditActorLabel(audit, { guestId: payment.payer_guest_id }) : "Party / Cashier";
            return `<div class="dining-audit-row"><small>Payment #${escapeHtml(payment.id)} · ${escapeHtml(payment.payment_method)} · ${escapeHtml(formatDiningAuditTime(payment.created_at))}</small><strong>${escapeHtml(formatRequestMoney(payment.amount))} · ${escapeHtml(payer)} · recorded by ${escapeHtml(recorder)}</strong>${allocations.map((entry) => { const item = itemsById.get(Number(entry.order_item_id)); return `<div class="dining-audit-json">Allocation #${escapeHtml(entry.id)} · ${escapeHtml(item?.name_ko || item?.name_en || `Item #${entry.order_item_id}`)} · ${escapeHtml(formatRequestMoney(entry.amount))}</div>`; }).join("")}</div>`;
          }).join("") || '<p class="table-option-empty">No payments recorded.</p>'}
        </div>
      </details>
      <details class="dining-audit-section">
        <summary><span>Guests & devices</span><small>${escapeHtml(guests.length)} guests · ${escapeHtml(guestEvents.length)} guest events</small></summary>
        <div class="dining-audit-body">
          ${guests.map((guest) => {
            const device = guest.device_info || {};
            const events = guestEvents.filter((entry) => String(entry.guest_id) === String(guest.id));
            return `<div class="dining-audit-row"><small>Guest ${escapeHtml(guest.display_code)} · ${escapeHtml(guest.status)} · ${escapeHtml(guest.id)}</small><strong>Created ${escapeHtml(formatDiningAuditTime(guest.created_at))} · Last seen ${escapeHtml(formatDiningAuditTime(guest.last_seen_at))}</strong><div class="dining-audit-json">Device ${escapeHtml(device.deviceId || "—")} · ${escapeHtml(device.platform || "—")} · ${escapeHtml(device.screen || "—")} · ${escapeHtml(device.language || "—")} · ${escapeHtml(device.timezone || "—")}</div><div class="dining-audit-json">Page ${escapeHtml(guest.current_page || "—")} · Auth ${escapeHtml(guest.auth_user_id || "—")}</div>${events.map((entry) => `<div class="dining-audit-json">${escapeHtml(formatDiningAuditTime(entry.created_at))} · ${escapeHtml(entry.event_type)}${Object.keys(entry.detail || {}).length ? ` · ${renderDiningAuditJson(entry.detail)}` : ""}</div>`).join("")}</div>`;
          }).join("") || '<p class="table-option-empty">No guests recorded.</p>'}
        </div>
      </details>
      <details class="dining-audit-section">
        <summary><span>Raw status events</span><small>${escapeHtml((audit.order_events || []).length)} append-only events</small></summary>
        <div class="dining-audit-body">
          ${(audit.order_events || []).map((event) => `<div class="dining-audit-row"><small>${escapeHtml(formatDiningAuditTime(event.created_at))} · Order #${escapeHtml(event.request_id)}${event.order_item_id ? ` · Item #${escapeHtml(event.order_item_id)}` : ""}</small><strong>${escapeHtml(event.event_type)} · ${escapeHtml(event.actor || "system")}${event.note ? ` · ${escapeHtml(event.note)}` : ""}</strong><div class="dining-audit-json">${renderDiningAuditJson(event.previous_value)} → ${renderDiningAuditJson(event.next_value)}</div></div>`).join("") || '<p class="table-option-empty">No status events recorded.</p>'}
        </div>
      </details>
    </div>
  `;
}

async function loadDiningPartyAudit(partyId, { force = false } = {}) {
  const numericPartyId = Number(partyId);
  if (!Number.isFinite(numericPartyId) || state.tableOrderAuditBusy) return null;
  if (!force && state.tableOrderAuditPartyId === numericPartyId && state.tableOrderAudit) return state.tableOrderAudit;
  state.tableOrderAuditBusy = true;
  state.tableOrderAuditError = "";
  if (state.tableOrderAuditPartyId !== numericPartyId) state.tableOrderAudit = null;
  state.tableOrderAuditPartyId = numericPartyId;
  renderTableOrderHistoryModal();
  try {
    const audit = await callQueenDiningRpc("get_dining_party_audit", {
      p_branch: branchLabel.toLowerCase(),
      p_party_id: numericPartyId
    });
    if (state.tableOrderHistoryPartyId === numericPartyId) state.tableOrderAudit = audit;
    return audit;
  } catch (error) {
    console.error("Dining Party audit load failed", error);
    if (state.tableOrderHistoryPartyId === numericPartyId) {
      state.tableOrderAuditError = "Complete Party audit could not be loaded.";
    }
    return null;
  } finally {
    state.tableOrderAuditBusy = false;
    renderTableOrderHistoryModal();
  }
}

async function loadDiningStaffMenu() {
  if (state.staffMenuBusy || state.staffMenuLoaded) return state.staffMenuItems;
  state.staffMenuBusy = true;
  state.staffMenuError = "";
  renderTableOrderHistoryModal();
  try {
    const rows = await callQueenDiningRpc("get_dining_staff_menu", {
      p_branch: branchLabel.toLowerCase()
    });
    state.staffMenuItems = (Array.isArray(rows) ? rows : []).map((item) => ({
      ...item,
      id: Number(item.id),
      price: Number(item.price || 0)
    })).filter((item) => Number.isFinite(item.id));
    state.staffMenuLoaded = true;
  } catch (error) {
    window.ehwaReportError?.("menu-load", error);
    console.error("Staff menu load failed", error);
    state.staffMenuError = "Staff menu could not be loaded.";
  } finally {
    state.staffMenuBusy = false;
    renderTableOrderHistoryModal();
  }
  return state.staffMenuItems;
}

async function submitDiningStaffOrder() {
  const partyId = Number(state.tableOrderHistoryPartyId);
  const tableCode = String(state.tableOrderHistoryTableCode || "").trim();
  const items = Object.entries(state.staffManualCart)
    .map(([menuId, quantity]) => ({
      menuId: `menu-${Number(menuId)}`,
      quantity: Math.max(1, Math.min(50, Number.parseInt(quantity, 10) || 1))
    }))
    .filter((item) => /^menu-\d+$/.test(item.menuId));
  if (!Number.isFinite(partyId) || !tableCode || !items.length || state.staffManualOrderSaving) return;
  state.staffManualOrderSaving = true;
  state.partyActionError = "";
  renderTableOrderHistoryModal();
  try {
    const result = await callQueenDiningRpc("submit_dining_staff_order", {
      p_branch: branchLabel.toLowerCase(),
      p_party_id: partyId,
      p_table_code: tableCode,
      p_note: state.staffManualNote,
      p_items: items,
      p_idempotency_key: createPaymentIdempotencyKey()
    });
    if (result?.request?.id) {
      const normalized = normalizeDiningRequest(result.request);
      state.diningRequests = [normalized, ...state.diningRequests.filter((request) => request.id !== normalized.id)];
    }
    state.tableOrderBalance = result?.balance || await loadTableOrderBalance(partyId);
    state.staffManualCart = {};
    state.staffManualNote = "";
    state.tableOrderAudit = null;
    state.tableOrderAuditPartyId = null;
    await refreshBusinessDay();
  } catch (error) {
    window.ehwaReportError?.("staff-order", error);
    console.error("Staff manual order failed", error);
    state.partyActionError = "The staff order was not added. Check the active session and try again.";
  } finally {
    state.staffManualOrderSaving = false;
    renderDiningRequests();
    renderTableOrderHistoryModal();
  }
}

async function adjustDiningOrderItem(orderItemId, newQuantity, reason = "") {
  const itemId = Number(orderItemId);
  const quantity = Number.parseInt(newQuantity, 10);
  if (!Number.isFinite(itemId) || !Number.isInteger(quantity) || quantity < 0 || state.adjustmentSavingIds.has(itemId)) return;
  const normalizedReason = String(reason || "").trim().slice(0, 240);
  state.adjustmentSavingIds.add(itemId);
  state.partyActionError = "";
  renderTableOrderHistoryModal();
  try {
    const result = await callQueenDiningRpc("adjust_dining_order_item", {
      p_branch: branchLabel.toLowerCase(),
      p_order_item_id: itemId,
      p_new_quantity: quantity,
      p_reason: normalizedReason,
      p_idempotency_key: createPaymentIdempotencyKey()
    });
    state.tableOrderBalance = result?.balance || state.tableOrderBalance;
    state.tableOrderAudit = null;
    state.tableOrderAuditPartyId = null;
    await refreshDiningRequests({ manual: true });
    await refreshBusinessDay();
  } catch (error) {
    window.ehwaReportError?.("item-adjust", error);
    console.error("Order Item adjustment failed", error);
    state.partyActionError = /PAID_ORDER_ITEM_LOCKED/i.test(String(error?.message || ""))
      ? "This item is payment locked and cannot be changed."
      : "The item quantity was not changed. Refresh and try again.";
  } finally {
    state.adjustmentSavingIds.delete(itemId);
    renderDiningRequests();
    renderTableOrderHistoryModal();
  }
}

async function recordSelectedPartyPayment() {
  const partyId = Number(state.tableOrderHistoryPartyId);
  if (!Number.isFinite(partyId) || state.partyPaymentSaving) return;
  const allocations = [...document.querySelectorAll("[data-party-payment-order-item-id]")]
    .map((input) => ({
      orderItemId: Number(input.dataset.partyPaymentOrderItemId),
      amount: Number(input.value || 0)
    }))
    .filter((allocation) => Number.isFinite(allocation.orderItemId) && allocation.amount > 0);
  if (!allocations.length) {
    state.partyActionError = "Enter at least one Party payment amount.";
    renderTableOrderHistoryModal();
    return;
  }
  state.partyPaymentSaving = true;
  state.partyActionError = "";
  renderTableOrderHistoryModal();
  try {
    const result = await recordDiningPayment({ partyId, allocations });
    state.tableOrderBalance = result?.balance || await loadTableOrderBalance(partyId);
    state.tableOrderAudit = null;
    state.tableOrderAuditPartyId = null;
    await refreshBusinessDay();
  } catch (error) {
    window.ehwaReportError?.("payment", error);
    console.error("Party payment failed", error);
    state.partyActionError = /EXCEEDS_REMAINING/i.test(String(error?.message || ""))
      ? "The remaining balance changed. Refresh and try again."
      : "The Party payment was not recorded.";
  } finally {
    state.partyPaymentSaving = false;
    renderDiningRequests();
    renderTableOrderHistoryModal();
  }
}

async function loadTableOrderBalance(partyId) {
  const numericPartyId = Number(partyId);
  if (!Number.isFinite(numericPartyId)) return null;
  state.tableOrderBalanceBusy = true;
  renderTableOrderHistoryModal();
  try {
    const balance = await callQueenDiningRpc("get_dining_party_balance", {
      p_branch: branchLabel.toLowerCase(),
      p_party_id: numericPartyId
    });
    if (state.tableOrderHistoryPartyId === numericPartyId) {
      state.tableOrderBalance = balance;
      renderTableOrderHistoryModal();
    }
    return balance;
  } catch (error) {
    console.error("Party balance load failed", error);
    if (state.tableOrderHistoryPartyId === numericPartyId) state.tableOrderBalance = null;
    return null;
  } finally {
    state.tableOrderBalanceBusy = false;
    if (state.tableOrderHistoryPartyId === numericPartyId) renderTableOrderHistoryModal();
  }
}

async function recordDiningPayment({ partyId, payerGuestId = null, allocations }) {
  const normalizedAllocations = (Array.isArray(allocations) ? allocations : [])
    .map((allocation) => ({
      orderItemId: Number(allocation.orderItemId),
      amount: Number(Number(allocation.amount).toFixed(2))
    }))
    .filter((allocation) => Number.isFinite(allocation.orderItemId) && allocation.amount > 0);
  if (!normalizedAllocations.length) throw new Error("Enter at least one payment amount");
  return callQueenDiningRpc("record_dining_payment", {
    p_branch: branchLabel.toLowerCase(),
    p_party_id: Number(partyId),
    p_payer_guest_id: payerGuestId || null,
    p_payment_method: "cashier",
    p_idempotency_key: createPaymentIdempotencyKey(),
    p_allocations: normalizedAllocations
  });
}

function isTableAvailableForPartySelection(tableCode) {
  const tableRecord = getDiningTableRecord(tableCode);
  return Boolean(
    state.partyArchitectureAvailable === true
    && state.partyQrPoolAvailable
    && !tableRecord?.current_party_id
    && !getActiveTableSession(tableRecord?.table_code || tableCode)
  );
}

function selectTableForQrAssignment(tableCode) {
  if (state.partySetupSaving) return;
  const tableRecord = getDiningTableRecord(tableCode);
  const normalizedTableCode = tableRecord?.table_code || String(tableCode || "").trim();
  if (!state.partyQrPoolAvailable) {
    state.partyActionError = "Table assignment is unavailable. Refresh or contact your manager.";
    renderDiningRequests();
    return;
  }
  if (tableRecord?.current_party_id) {
    state.partyActionError = `Table ${normalizedTableCode} already has an active session.`;
    renderDiningRequests();
    return;
  }
  if (getActiveTableSession(normalizedTableCode)) {
    state.partyActionError = `Table ${normalizedTableCode} still has an active compatibility session.`;
    renderDiningRequests();
    return;
  }
  const selectedTableCodes = new Set(state.selectedPartyTableCodes);
  if (selectedTableCodes.has(normalizedTableCode)) {
    selectedTableCodes.delete(normalizedTableCode);
  } else {
    selectedTableCodes.add(normalizedTableCode);
  }
  state.selectedPartyTableCodes = selectedTableCodes;
  state.selectedMapTableCode = normalizedTableCode;
  state.partyActionError = "";
  renderTableMap();
}

async function refreshPartyOperationData() {
  const [snapshot, sessions] = await Promise.all([
    fetchDiningAdminSnapshot(),
    fetchQrSessions()
  ]);
  state.partySnapshot = snapshot;
  state.partyQrPoolAvailable = snapshot.qrPoolAvailable;
  state.qrSessions = sessions;
  state.partyLoadError = false;
  state.qrSessionLoadError = false;
}

async function savePartySetup(tableCodes, qrNumbers) {
  if (
    tableCodes.length < 1
    || qrNumbers.length !== 1
    || state.partyArchitectureAvailable !== true
    || !state.partyQrPoolAvailable
    || state.partySetupSaving
  ) {
    return;
  }
  state.partySetupSaving = true;
  state.partyActionError = "";
  renderQrAssignmentOptions();
  try {
    await callQueenDiningRpc("configure_dining_party_qrs", {
      p_branch: branchLabel.toLowerCase(),
      p_table_codes: tableCodes,
      p_qr_numbers: qrNumbers,
      p_party_id: null
    });
    await refreshPartyOperationData();
    state.partySetupSaving = false;
    closeQrAssignmentModal();
    state.selectedPartyTableCodes = new Set();
  } catch (error) {
    console.error("Party setup failed", error);
    state.partyActionError = /BUSINESS_DAY_NOT_OPEN/i.test(String(error?.message || ""))
      ? "Business Day unavailable. Refresh and try again."
      : /PGRST202|schema cache/i.test(String(error?.message || ""))
        ? "Table assignment is unavailable. Refresh or contact your manager."
        : "The session was not started. Check that the table and QR are still available.";
  } finally {
    state.partySetupSaving = false;
  }
  renderDiningRequests();
  if (document.getElementById("qrAssignmentModal")?.classList.contains("is-open")) {
    renderQrAssignmentOptions();
  }
}

async function closeDiningParty(partyId) {
  const numericPartyId = Number(partyId);
  if (!Number.isFinite(numericPartyId) || state.partyArchitectureAvailable !== true) return false;
  state.partyActionError = "";
  let succeeded = false;
  try {
    const basePayload = {
      p_branch: branchLabel.toLowerCase(),
      p_party_id: numericPartyId
    };
    try {
      await callQueenDiningRpc("close_dining_party", {
        ...basePayload,
        p_reason: "payment-complete"
      });
    } catch (error) {
      if (!/p_reason|PGRST202|schema cache|function.*not found/i.test(String(error?.message || ""))) {
        throw error;
      }
      await callQueenDiningRpc("close_dining_party", basePayload);
    }
    await refreshPartyOperationData();
    state.selectedMapTableCode = null;
    succeeded = true;
  } catch (error) {
    window.ehwaReportError?.("party-close", error);
    console.error("Party close failed", error);
    state.partyActionError = "The dining session could not be closed. Please try again.";
  }
  renderDiningRequests();
  return succeeded;
}

async function endSelectedTableSession() {
  const tableCode = state.tableOrderHistoryTableCode;
  if (!tableCode || state.tableSessionEnding) return;
  state.partyActionError = "";
  const tableRecord = getDiningTableRecord(tableCode);
  const activeParty = tableRecord?.current_party_id ? getDiningParty(tableRecord.current_party_id) : null;
  const partyQrs = activeParty
    ? getDiningPartyQrs(activeParty.id)
    : getDiningTableQrs(tableRecord || tableCode);
  const activeSession = state.partyQrPoolAvailable ? null : getActiveTableSession(tableCode);
  if (!activeParty && !activeSession) return;

  const partyTableCodes = activeParty
    ? getDiningPartyTables(activeParty.id, { activeOnly: true })
        .map((partyTable) => partyTable.table_code)
        .filter(Boolean)
    : [tableCode];
  const displayedRemaining = Number(state.tableOrderBalance?.remaining || 0);
  const shouldEnd = window.confirm(activeParty
    ? displayedRemaining > 0
      ? `Table ${partyTableCodes.join(" + ")} still has ${formatRequestMoney(displayedRemaining)} remaining. Close is blocked until payment is fully allocated.`
      : `Close paid Table ${partyTableCodes.join(" + ")}? ${partyQrs.length || "Its"} QR code${partyQrs.length === 1 ? "" : "s"} will turn off. The next activation starts with an empty guest history.`
    : `Close Table ${tableCode}? QR ${String(activeSession.qr_number).padStart(2, "0")} will turn off.`);
  if (!shouldEnd) return;

  state.tableSessionEnding = true;
  renderTableOrderHistoryModal();
  let succeeded = false;
  try {
    if (activeParty) {
      const balance = await loadTableOrderBalance(activeParty.id);
      const remaining = Number(balance?.remaining || 0);
      if (remaining > 0) {
        throw new Error(`PARTY_HAS_REMAINING_BALANCE:${remaining.toFixed(2)}`);
      }
      succeeded = await closeDiningParty(activeParty.id);
    } else {
      succeeded = await endQrSession(activeSession.qr_number);
    }
  } catch (error) {
    window.ehwaReportError?.("payment", error);
    console.error("Checkout payment failed", error);
    const errorMessage = String(error?.message || "");
    state.partyActionError = /PARTY_HAS_REMAINING_BALANCE/i.test(errorMessage)
      ? "Close blocked · record the full remaining payment first."
      : /EXCEEDS_REMAINING|IDEMPOTENCY|BALANCE/i.test(errorMessage)
        ? "The balance changed. Review the current ledger and try again."
      : "Payment was not recorded. The session remains open.";
  }
  state.tableSessionEnding = false;
  if (succeeded) {
    closeTableOrderHistoryModal();
  } else {
    renderTableOrderHistoryModal();
  }
}

async function markDiningGuestPaid(displayCode) {
  const normalizedCode = String(displayCode || "").trim().toUpperCase();
  if (!normalizedCode) return;
  state.partyActionError = "";
  try {
    const bill = await callQueenDiningRpc("mark_dining_guest_paid", {
      p_branch: branchLabel.toLowerCase(),
      p_display_code: normalizedCode
    });
    await refreshPartyOperationData();
    if (document.getElementById("guestLookupModal")?.classList.contains("is-open")) {
      renderGuestLookupBill(bill);
    }
  } catch (error) {
    window.ehwaReportError?.("payment", error);
    console.error("Guest payment update failed", error);
    state.partyActionError = `Guest ${normalizedCode} was not marked paid. Please try again.`;
  }
  renderDiningRequests();
}

function closeGuestLookupModal() {
  const modal = document.getElementById("guestLookupModal");
  modal?.classList.remove("is-open");
  modal?.setAttribute("aria-hidden", "true");
}

function renderGuestLookupBill(bill) {
  const result = document.getElementById("guestLookupResult");
  const meta = document.getElementById("guestLookupMeta");
  if (!result || !meta) return;
  state.guestLookupBill = bill || null;
  const guest = bill?.guest;
  if (!guest) {
    result.innerHTML = '<div class="table-option-empty">Guest not found.</div>';
    return;
  }
  const orders = Array.isArray(bill.orders) ? bill.orders : [];
  const normalizedOrders = orders.map((order) => normalizeDiningRequest(order));
  const tables = Array.isArray(bill.tables) ? bill.tables : [];
  const ledgerItems = Array.isArray(bill.items) ? bill.items : [];
  const ledgerEnabled = bill.ledger_enabled === true;
  const remaining = Number(bill.remaining || 0);
  const status = ledgerEnabled && remaining <= 0
    ? "PAID"
    : String(guest.status || "ACTIVE").toUpperCase();
  meta.textContent = `Guest ${guest.display_code} · ${tables.map((table) => table.table_code).join(" + ") || "No tables"}`;
  result.innerHTML = `
    <div class="guest-lookup-total">
      <span>Guest ${escapeHtml(guest.display_code)} · ${escapeHtml(status)}</span>
      <strong>${normalizedOrders.length} order${normalizedOrders.length === 1 ? "" : "s"}</strong>
    </div>
    ${renderSimpleBill(normalizedOrders, {
      ariaLabel: `Guest ${guest.display_code} bill`,
      emptyMessage: "No orders on this bill.",
      showTable: true,
      totalOverride: bill.total
    })}
    ${renderLedgerSummary(bill)}
    ${ledgerEnabled && remaining > 0 ? `
      <div class="payment-allocation-list" aria-label="Item payment allocations">
        ${ledgerItems.filter((item) => Number(item.remaining || 0) > 0).map((item) => `
          <label class="payment-allocation-row">
            <span>
              <strong>${escapeHtml(item.name_en || item.name_ko || `Item ${item.order_item_id}`)}</strong>
              <small>${escapeHtml(formatRequestMoney(item.paid))} paid · ${escapeHtml(formatRequestMoney(item.remaining))} remaining</small>
            </span>
            <input
              type="number"
              inputmode="decimal"
              min="0"
              max="${escapeHtml(Number(item.remaining || 0).toFixed(2))}"
              step="0.01"
              value="${escapeHtml(Number(item.remaining || 0).toFixed(2))}"
              data-payment-order-item-id="${escapeHtml(item.order_item_id)}"
              aria-label="Payment for ${escapeHtml(item.name_en || item.name_ko || `Item ${item.order_item_id}`)}"
            />
          </label>
        `).join("")}
      </div>
      <div class="payment-ledger-actions">
        <button class="party-pay-btn" type="button" data-record-selected-payment="true" ${state.paymentSaving ? "disabled" : ""}>
          ${state.paymentSaving ? "Recording…" : "Record selected payment"}
        </button>
      </div>
    ` : ""}
    ${ledgerEnabled && remaining <= 0 && String(guest.status || "ACTIVE").toUpperCase() === "ACTIVE" ? `
      <button class="party-pay-btn" type="button" data-mark-guest-paid="${escapeHtml(guest.display_code)}">Complete Guest checkout</button>
    ` : ""}
  `;
}

async function recordSelectedGuestPayment() {
  const bill = state.guestLookupBill;
  const guest = bill?.guest;
  if (!guest || state.paymentSaving || bill?.ledger_enabled !== true) return;
  const inputs = [...document.querySelectorAll("#guestLookupResult [data-payment-order-item-id]")];
  const allocations = inputs.map((input) => ({
    orderItemId: Number(input.dataset.paymentOrderItemId),
    amount: Number(input.value || 0)
  })).filter((allocation) => allocation.amount > 0);
  if (!allocations.length) {
    state.partyActionError = "Enter at least one payment amount.";
    return;
  }
  state.paymentSaving = true;
  renderGuestLookupBill(bill);
  try {
    await recordDiningPayment({
      partyId: bill.party_id,
      payerGuestId: guest.id,
      allocations
    });
    await lookupDiningGuestBill(guest.display_code);
    if (state.tableOrderHistoryPartyId === Number(bill.party_id)) {
      await loadTableOrderBalance(bill.party_id);
    }
  } catch (error) {
    window.ehwaReportError?.("payment", error);
    console.error("Guest payment failed", error);
    const result = document.getElementById("guestLookupResult");
    if (result) {
      const message = /EXCEEDS_REMAINING/i.test(String(error?.message || ""))
        ? "The remaining balance changed. Refresh and try again."
        : "Payment was not recorded. Check the amounts and try again.";
      result.insertAdjacentHTML("afterbegin", `<p class="table-option-empty">${escapeHtml(message)}</p>`);
    }
  } finally {
    state.paymentSaving = false;
    if (state.guestLookupBill) renderGuestLookupBill(state.guestLookupBill);
  }
}

async function lookupDiningGuestBill(displayCode) {
  const normalizedCode = String(displayCode || "").trim().toUpperCase();
  if (!normalizedCode || state.guestLookupBusy) return;
  const modal = document.getElementById("guestLookupModal");
  const result = document.getElementById("guestLookupResult");
  state.guestLookupBusy = true;
  modal?.classList.add("is-open");
  modal?.setAttribute("aria-hidden", "false");
  if (result) result.innerHTML = '<div class="table-option-empty">Loading Guest bill…</div>';
  try {
    const bill = await callQueenDiningRpc("lookup_dining_guest_bill", {
      p_branch: branchLabel.toLowerCase(),
      p_guest_id: null,
      p_display_code: normalizedCode
    });
    renderGuestLookupBill(bill);
  } catch (error) {
    console.error("Guest lookup failed", error);
    if (result) result.innerHTML = '<div class="table-option-empty">Guest not found. Check the code and try again.</div>';
  } finally {
    state.guestLookupBusy = false;
  }
}

function getUnconfirmedDiningRequests() {
  return state.diningRequests.filter((request) => (
    request.status === "new"
    && isRequestInCurrentDiningSession(request)
  ));
}

function getPendingReservations() {
  return state.reservations.filter((reservation) => {
    return isPendingAlert(reservation);
  });
}

function hasAudibleOperationsAlerts() {
  return getUnconfirmedDiningRequests().length > 0 || getPendingReservations().length > 0;
}

function playOrderAlarmPattern() {
  const context = orderAlarmAudioContext;
  if (!context || context.state !== "running") return;
  const startAt = context.currentTime + 0.03;
  const notes = [
    { offset: 0, frequency: 880, duration: 0.16 },
    { offset: 0.25, frequency: 880, duration: 0.16 },
    { offset: 0.5, frequency: 660, duration: 0.25 }
  ];

  notes.forEach(({ offset, frequency, duration }) => {
    const oscillator = context.createOscillator();
    const gain = context.createGain();
    const noteStart = startAt + offset;
    const noteEnd = noteStart + duration;
    oscillator.type = "triangle";
    oscillator.frequency.setValueAtTime(frequency, noteStart);
    gain.gain.setValueAtTime(0.0001, noteStart);
    gain.gain.exponentialRampToValueAtTime(0.22, noteStart + 0.025);
    gain.gain.exponentialRampToValueAtTime(0.0001, noteEnd);
    oscillator.connect(gain);
    gain.connect(context.destination);
    oscillator.start(noteStart);
    oscillator.stop(noteEnd + 0.03);
  });
}

function ringOrderAlarm() {
  if (!orderAlarmAudioContext) return;
  if (orderAlarmAudioContext.state === "suspended") {
    orderAlarmAudioContext.resume()
      .then(playOrderAlarmPattern)
      .catch((error) => console.error("Order alarm resume failed", error));
    return;
  }
  playOrderAlarmPattern();
}

function stopOrderAlarm() {
  if (orderAlarmIntervalHandle) {
    window.clearInterval(orderAlarmIntervalHandle);
    orderAlarmIntervalHandle = null;
  }
}

function startOrderAlarm() {
  if (!state.orderAlarmUnlocked || !hasAudibleOperationsAlerts()) {
    stopOrderAlarm();
    return;
  }
  if (orderAlarmIntervalHandle) return;
  ringOrderAlarm();
  orderAlarmIntervalHandle = window.setInterval(() => {
    if (!hasAudibleOperationsAlerts()) {
      stopOrderAlarm();
      return;
    }
    ringOrderAlarm();
  }, ORDER_ALARM_REPEAT_MS);
}

async function enableOrderAlarm() {
  if (state.orderAlarmUnsupported) return false;
  const AudioContextClass = window.AudioContext || window.webkitAudioContext;
  if (!AudioContextClass) {
    state.orderAlarmUnsupported = true;
    syncUnconfirmedRequestAlert();
    return false;
  }

  try {
    if (!orderAlarmAudioContext) orderAlarmAudioContext = new AudioContextClass();
    if (orderAlarmAudioContext.state !== "running") {
      await orderAlarmAudioContext.resume();
    }
    state.orderAlarmUnlocked = orderAlarmAudioContext.state === "running";
    syncUnconfirmedRequestAlert();
    return state.orderAlarmUnlocked;
  } catch (error) {
    console.error("Order alarm could not be enabled", error);
    state.orderAlarmUnlocked = false;
    syncUnconfirmedRequestAlert();
    return false;
  }
}

function syncUnconfirmedRequestAlert() {
  const pendingRequests = getUnconfirmedDiningRequests();
  const pendingReservations = getPendingReservations();
  const pendingRequestCount = pendingRequests.length;
  const pendingReservationCount = pendingReservations.length;
  const pendingCount = pendingRequestCount + pendingReservationCount;
  const pendingOrders = pendingRequests.filter((request) => request.kind === "order").length;
  const pendingCalls = pendingRequests.filter((request) => request.kind === "service").length;
  const alertBar = document.getElementById("orderAlertBar");
  const alertTitle = document.getElementById("orderAlertTitle");
  const alertMessage = document.getElementById("orderAlertMessage");
  const alertReviewButton = document.getElementById("orderAlertReviewBtn");
  const fullscreenAlert = document.getElementById("fullscreenOrderAlert");
  const fullscreenAlertLabel = document.getElementById("fullscreenOrderAlertLabel");
  const fullscreenAlertMessage = document.getElementById("fullscreenOrderAlertMessage");
  const ordersTab = document.querySelector('[data-queen-tab="online"]');
  const reservationsTab = document.querySelector('[data-queen-tab="reservation"]');
  const pendingRequestIds = new Set(pendingRequests.map((request) => request.id));
  const pendingReservationKeys = new Set(pendingReservations.map((reservation) => getAlertQueueKey(reservation)));
  state.dismissedFullscreenRequestIds = new Set(
    [...state.dismissedFullscreenRequestIds].filter((requestId) => pendingRequestIds.has(requestId))
  );
  state.dismissedFullscreenReservationKeys = new Set(
    [...state.dismissedFullscreenReservationKeys].filter((reservationKey) => pendingReservationKeys.has(reservationKey))
  );
  const fullscreenShouldShow = pendingRequests.some(
    (request) => !state.dismissedFullscreenRequestIds.has(request.id)
  ) || pendingReservations.some(
    (reservation) => !state.dismissedFullscreenReservationKeys.has(getAlertQueueKey(reservation))
  );
  const fullscreenLabelParts = [];
  if (pendingOrders) fullscreenLabelParts.push(`NEW ORDER ×${pendingOrders}`);
  if (pendingCalls) fullscreenLabelParts.push(`NEW CALL ×${pendingCalls}`);
  if (pendingReservationCount) fullscreenLabelParts.push(`RESERVATION ALERT ×${pendingReservationCount}`);
  const hasReservationAlert = pendingReservationCount > 0;

  document.body.classList.toggle("has-unconfirmed-requests", pendingCount > 0);
  if (fullscreenAlert) fullscreenAlert.hidden = !fullscreenShouldShow;
  if (fullscreenAlert && pendingCount > 0) {
    fullscreenAlert.setAttribute(
      "aria-label",
      hasReservationAlert ? "Open new reservations" : "Open new orders"
    );
  }
  if (fullscreenAlertLabel && pendingCount > 0) {
    fullscreenAlertLabel.textContent = fullscreenLabelParts.join(" · ");
  }
  if (fullscreenAlertMessage && pendingCount > 0) {
    fullscreenAlertMessage.textContent = hasReservationAlert
      ? "Tap anywhere to open reservations"
      : "Tap anywhere to view and confirm";
  }
  if (alertBar) alertBar.hidden = pendingCount === 0;
  if (ordersTab) ordersTab.classList.toggle("has-pending", pendingRequestCount > 0);
  if (reservationsTab) reservationsTab.classList.toggle("has-pending", pendingReservationCount > 0);
  if (alertReviewButton) {
    alertReviewButton.textContent = hasReservationAlert ? "Review reservations" : "Review & confirm";
  }
  document.title = pendingCount > 0
    ? `🔔 ${pendingCount} NEW · ${DEFAULT_DOCUMENT_TITLE}`
    : DEFAULT_DOCUMENT_TITLE;

  if (pendingCount > 0 && alertTitle && alertMessage) {
    const requestParts = [];
    if (pendingOrders) requestParts.push(`${pendingOrders} order${pendingOrders === 1 ? "" : "s"}`);
    if (pendingCalls) requestParts.push(`${pendingCalls} call${pendingCalls === 1 ? "" : "s"}`);
    if (pendingReservationCount) {
      requestParts.push(`${pendingReservationCount} reservation${pendingReservationCount === 1 ? "" : "s"}`);
    }
    const tableList = pendingRequests
      .slice(0, 3)
      .map(getRequestLocationLabel)
      .join(", ");
    const reservationNames = pendingReservations
      .slice(0, 2)
      .map((reservation) => reservation.name || "Guest")
      .join(", ");
    const locationParts = [tableList, reservationNames].filter(Boolean);
    alertTitle.textContent = `${pendingCount} new ${pendingCount === 1 ? "alert needs" : "alerts need"} confirmation`;
    alertMessage.textContent = `${requestParts.join(" + ")}${locationParts.length ? ` · ${locationParts.join(" · ")}` : ""}. The alarm continues until everything is confirmed.`;
  }

  if (pendingCount > 0 && state.orderAlarmUnlocked) {
    startOrderAlarm();
  } else {
    stopOrderAlarm();
  }
}

function getActiveDiningRequests() {
  return state.diningRequests.filter((request) => (
    !["completed", "canceled"].includes(request.status)
    && isRequestInCurrentDiningSession(request)
  ));
}

function getFilteredDiningRequests() {
  if (state.selectedRequestQrNumber) {
    return state.diningRequests
      .filter((request) => (
        request.qr_number === state.selectedRequestQrNumber
        && isRequestInCurrentDiningSession(request)
      ))
      .sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
  }
  if (state.selectedRequestTableCode) {
    const normalizedTable = state.selectedRequestTableCode.toLowerCase();
    return state.diningRequests
      .filter((request) => (
        request.table_code.toLowerCase() === normalizedTable
        && isRequestInCurrentDiningSession(request)
      ))
      .sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
  }
  const activeRequests = getActiveDiningRequests();
  if (state.requestFilter === "orders") {
    return activeRequests.filter((request) => request.kind === "order");
  }
  if (state.requestFilter === "service") {
    return activeRequests.filter((request) => request.kind === "service");
  }
  if (state.requestFilter === "completed") {
    return state.diningRequests.filter((request) => (
      ["completed", "canceled"].includes(request.status)
      && isRequestInCurrentDiningSession(request)
    ));
  }
  return activeRequests.slice().sort((a, b) => new Date(a.created_at) - new Date(b.created_at));
}

function getNextRequestAction(request) {
  if (["completed", "canceled"].includes(request.status)) {
    return { status: "new", label: "Reopen" };
  }
  if (request.kind === "service") {
    return request.status === "new"
      ? { status: "completed", label: "Confirm & done" }
      : { status: "completed", label: "Done" };
  }
  const orderFlow = {
    new: { status: "preparing", label: "Confirm order" },
    acknowledged: { status: "completed", label: "Mark served" },
    preparing: { status: "completed", label: "Mark served" },
    ready: { status: "completed", label: "Mark served" }
  };
  return orderFlow[request.status] || { status: "completed", label: "Complete" };
}

function getRequestGuestLabel(request) {
  if (!request.guest_id) return "";
  const guest = state.partySnapshot.guests.find(
    (candidate) => candidate.id === String(request.guest_id)
  );
  return guest?.display_code ? `Guest ${guest.display_code}` : "Guest device";
}

function getRequestLocationLabel(request) {
  const partyTableCodes = request.party_id
    ? getDiningPartyTables(request.party_id, { activeOnly: true })
        .map((partyTable) => partyTable.table_code)
        .filter(Boolean)
    : [];
  return partyTableCodes.length > 1
    ? `Tables ${partyTableCodes.join(" + ")}`
    : `Table ${partyTableCodes[0] || request.table_code || "-"}`;
}

function renderDiningRequestCard(request) {
  const nextAction = getNextRequestAction(request);
  const requestTypeLabel = REQUEST_TYPE_LABELS[request.request_type] || request.request_type;
  const statusLabel = REQUEST_STATUS_LABELS[request.status] || request.status;
  const guestLabel = getRequestGuestLabel(request);
  const locationLabel = getRequestLocationLabel(request);
  const isUpdating = state.requestUpdatingIds.has(request.id);
  const isCoolingDown = state.requestTransitionCooldownIds.has(request.id);
  const isActionDisabled = isUpdating || isCoolingDown;
  const actionLabel = isUpdating
    ? "Updating…"
    : isCoolingDown
      ? "Moved · one moment"
      : nextAction.label;
  const itemsMarkup = request.kind === "order"
    ? `
      <div class="request-items">
        ${request.items.map((item) => {
          const quantity = Number(item.quantity || 0);
          const name = item.nameEn || item.nameKo || "Menu item";
          const lineTotal = Number(item.lineTotal ?? (Number(item.unitPrice || 0) * quantity));
          const menuType = String(item.menuType || item.category || "unassigned").trim().toLowerCase();
          return `
            <div class="request-item-row" data-menu-type="${escapeHtml(menuType)}">
              <strong>${escapeHtml(quantity)}×</strong>
              <div class="request-item-row-copy">
                <span>${escapeHtml(name)}</span>
                ${renderOrderItemCustomizations(item.customizations)}
              </div>
              <small>${escapeHtml(formatRequestMoney(lineTotal))}</small>
            </div>
          `;
        }).join("") || '<span>No item details were included.</span>'}
      </div>
      <div class="request-total-row">
        <span>${escapeHtml(request.item_count)} item${request.item_count === 1 ? "" : "s"}</span>
        <strong>${escapeHtml(formatRequestMoney(request.total))}</strong>
      </div>
    `
    : `<div class="request-service-copy">${escapeHtml(requestTypeLabel)}</div>`;

  return `
    <article class="request-card is-${escapeHtml(request.kind)} is-${escapeHtml(request.status)}">
      <div class="request-card-top">
        <div class="request-table-code">${escapeHtml(locationLabel)}</div>
        <div class="request-age">${escapeHtml(formatRequestClock(request.created_at))}<br />${escapeHtml(formatRequestAge(request.created_at))}</div>
      </div>
      <div class="request-card-meta">
        <span class="request-status-badge">${escapeHtml(statusLabel)}</span>
        <span class="request-kind-badge">${request.kind === "order" ? `Order #${escapeHtml(request.id)}` : escapeHtml(requestTypeLabel)}</span>
        ${guestLabel ? `<span class="request-device-badge">${escapeHtml(guestLabel)}</span>` : ""}
      </div>
      ${itemsMarkup}
      ${request.note ? `<p class="request-note"><strong>Request</strong><span>${escapeHtml(request.note)}</span></p>` : ""}
      <div class="request-card-actions">
        <button
          class="request-action-btn"
          type="button"
          data-request-id="${escapeHtml(request.id)}"
          data-request-status="${escapeHtml(nextAction.status)}"
          ${isActionDisabled ? "disabled" : ""}
        >${escapeHtml(actionLabel)}</button>
      </div>
    </article>
  `;
}

function renderRequestLane({ tone, title, subtitle, requests, emptyMessage }) {
  return `
    <section class="request-lane is-${escapeHtml(tone)}">
      <div class="request-lane-head">
        <div class="request-lane-title">
          <span aria-hidden="true"></span>
          <div>
            <strong>${escapeHtml(title)}</strong>
            <small>${escapeHtml(subtitle)}</small>
          </div>
        </div>
        <span class="request-lane-count" aria-label="${escapeHtml(requests.length)} orders">${escapeHtml(requests.length)}</span>
      </div>
      <div class="request-lane-list">
        ${requests.length
          ? requests.map(renderDiningRequestCard).join("")
          : `<div class="request-lane-empty">${escapeHtml(emptyMessage)}</div>`}
      </div>
    </section>
  `;
}

function renderActiveRequestBoard(requests, { includeCalls = true } = {}) {
  const orderRequests = requests.filter((request) => request.kind === "order");
  const newOrders = orderRequests.filter((request) => request.status === "new");
  const preparingOrders = orderRequests.filter((request) => request.status !== "new");
  const serviceCalls = includeCalls
    ? requests.filter((request) => request.kind === "service")
    : [];

  return `
    <div class="request-board">
      ${renderRequestLane({
        tone: "new",
        title: "New orders",
        subtitle: "Confirm to begin preparation",
        requests: newOrders,
        emptyMessage: "No new orders waiting."
      })}
      ${renderRequestLane({
        tone: "preparing",
        title: "Preparing",
        subtitle: "Mark served when the order leaves",
        requests: preparingOrders,
        emptyMessage: "Nothing is being prepared."
      })}
    </div>
    ${includeCalls && serviceCalls.length ? `
      <section class="request-service-section">
        <div class="request-section-head">
          <h4>Service calls</h4>
          <span>${escapeHtml(serviceCalls.length)} waiting</span>
        </div>
        <div class="request-lane-list">${serviceCalls.map(renderDiningRequestCard).join("")}</div>
      </section>
    ` : ""}
  `;
}

function getRequestBusinessDate(request) {
  if (request.business_date) return request.business_date;
  const party = request.party_id ? getDiningParty(request.party_id) : null;
  const qrSession = findOrderHistoryQrSession(request);
  return getBusinessDateValue(
    party?.created_at
    || qrSession?.started_at
    || request.created_at
  );
}

function getServedOrderHistoryRequests() {
  return state.diningRequests
    .filter((request) => (
      request.kind === "order"
      && ["completed", "served"].includes(request.status)
      && getRequestBusinessDate(request) === state.servedOrderHistoryDate
    ))
    .sort((left, right) => (
      new Date(right.updated_at || right.created_at || 0)
      - new Date(left.updated_at || left.created_at || 0)
    ));
}

function getCompactServedOrderItems(request) {
  const items = Array.isArray(request.items) ? request.items : [];
  if (!items.length) {
    const itemCount = Math.max(0, Number(request.item_count || 0));
    return `${itemCount} item${itemCount === 1 ? "" : "s"}`;
  }
  const visibleItems = items.slice(0, 3).map((item) => {
    const quantity = Math.max(1, Number(item.quantity || 1));
    const name = item.nameEn || item.nameKo || "Menu item";
    return `${quantity}× ${name}`;
  });
  const hiddenItemCount = items.length - visibleItems.length;
  if (hiddenItemCount > 0) visibleItems.push(`+${hiddenItemCount} more`);
  return visibleItems.join(" · ");
}

function formatServedOrderHistoryDate(value) {
  const date = new Date(`${value}T12:00:00`);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric"
  }).format(date);
}

function renderServedOrderHistory() {
  const dateInput = document.getElementById("servedOrderHistoryDate");
  const summary = document.getElementById("servedOrderHistorySummary");
  const list = document.getElementById("servedOrderHistoryList");
  if (!dateInput || !summary || !list) return;

  if (!state.servedOrderHistoryDate) {
    state.servedOrderHistoryDate = state.businessDate;
  }
  dateInput.value = state.servedOrderHistoryDate;

  const requests = getServedOrderHistoryRequests();
  const dateLabel = formatServedOrderHistoryDate(state.servedOrderHistoryDate);
  summary.textContent = `${requests.length} served order${requests.length === 1 ? "" : "s"} · ${dateLabel}`;

  if (!requests.length) {
    list.innerHTML = '<div class="order-history-empty">No served orders for this business date.</div>';
    return;
  }

  list.innerHTML = requests.map((request) => `
    <article class="served-order-history-row">
      <div class="served-order-history-location">
        <strong>Table ${escapeHtml(request.table_code || "-")}</strong>
        <span>Order #${escapeHtml(request.id)}</span>
      </div>
      <p class="served-order-history-items" title="${escapeHtml(getCompactServedOrderItems(request))}">${escapeHtml(getCompactServedOrderItems(request))}</p>
      <div class="served-order-history-meta">
        <span>${escapeHtml(formatRequestClock(request.created_at))} → ${escapeHtml(formatRequestClock(request.updated_at || request.created_at))}</span>
        <strong>${escapeHtml(formatRequestMoney(request.total))}</strong>
      </div>
    </article>
  `).join("");
}

function renderDiningRequests() {
  const queue = document.getElementById("requestQueue");
  const syncStatus = document.getElementById("requestSyncStatus");
  const navCount = document.getElementById("requestNavCount");
  const queueTitle = document.getElementById("requestQueueTitle");
  const clearQrFilterButton = document.getElementById("clearRequestQrFilter");
  if (!queue || !syncStatus || !navCount) return;

  const activeRequests = getActiveDiningRequests();
  navCount.textContent = String(activeRequests.length);
  navCount.hidden = activeRequests.length === 0;
  if (queueTitle) {
    queueTitle.textContent = state.selectedRequestQrNumber
      ? `QR ${String(state.selectedRequestQrNumber).padStart(2, "0")} History`
      : state.selectedRequestTableCode
        ? `Table ${state.selectedRequestTableCode} History`
        : "Order Board";
  }
  if (clearQrFilterButton) {
    clearQrFilterButton.hidden = !state.selectedRequestQrNumber && !state.selectedRequestTableCode;
  }
  syncUnconfirmedRequestAlert();
  renderTableMap();
  renderPastOrderHistory();
  renderServedOrderHistory();
  if (document.getElementById("tableOrderHistoryModal")?.classList.contains("is-open")) {
    renderTableOrderHistoryModal();
  }
  document.querySelectorAll("[data-request-filter]").forEach((button) => {
    button.classList.toggle(
      "is-active",
      !state.selectedRequestQrNumber
        && !state.selectedRequestTableCode
        && button.dataset.requestFilter === state.requestFilter
    );
  });

  if (state.requestActionError) {
    syncStatus.textContent = state.requestActionError;
    syncStatus.className = "request-sync-status is-error";
  } else if (state.requestLoadError) {
    syncStatus.textContent = "Could not reach the request queue. Existing items may be out of date.";
    syncStatus.className = "request-sync-status is-error";
  } else if (state.requestsLoadedAt) {
    syncStatus.textContent = `Realtime updates · 5-minute recovery sync · Updated ${formatRequestClock(state.requestsLoadedAt)}`;
    syncStatus.className = "request-sync-status";
  }

  const requests = getFilteredDiningRequests();
  const isBoardView = !state.selectedRequestQrNumber
    && !state.selectedRequestTableCode
    && ["active", "orders"].includes(state.requestFilter);
  if (isBoardView) {
    queue.innerHTML = renderActiveRequestBoard(requests, {
      includeCalls: state.requestFilter === "active"
    });
    return;
  }
  if (!requests.length) {
    const emptyMessage = state.selectedRequestQrNumber
      ? `No order history for QR ${String(state.selectedRequestQrNumber).padStart(2, "0")} yet.`
      : state.selectedRequestTableCode
        ? `No order history for Table ${state.selectedRequestTableCode} yet.`
      : state.requestFilter === "completed"
      ? "No served requests yet."
      : "The active queue is clear.";
    queue.innerHTML = `<div class="request-empty">${emptyMessage}</div>`;
    return;
  }

  queue.innerHTML = requests.map(renderDiningRequestCard).join("");
}

async function fetchDiningRequests({ ids = [], limit = 1000 } = {}) {
  const requestIds = [...new Set(ids.map(Number).filter(Number.isFinite))];
  const rows = await callQueenDiningRpc("get_dining_admin_requests", {
    p_branch: branchLabel.toLowerCase(),
    p_request_ids: requestIds.length ? requestIds : null,
    p_index_only: false,
    p_limit: Math.max(requestIds.length, limit)
  });
  return (Array.isArray(rows) ? rows : []).map(normalizeDiningRequest);
}

async function fetchQrSessions({ ids = [] } = {}) {
  const sessionIds = [...new Set(ids.map(Number).filter(Number.isFinite))];
  const rows = await callQueenDiningRpc("get_dining_admin_qr_sessions", {
    p_branch: branchLabel.toLowerCase(),
    p_session_ids: sessionIds.length ? sessionIds : null,
    p_limit: Math.max(200, sessionIds.length)
  });
  return (Array.isArray(rows) ? rows : []).map(normalizeQrSession);
}

async function fetchDiningTableLayouts({ zones = [] } = {}) {
  const { url, anonKey } = SUPABASE_CONFIG;
  if (!url || !anonKey) throw new Error("Missing Supabase configuration");
  const layoutZones = [...new Set(zones.map((zone) => String(zone || "").trim()).filter(Boolean))];
  const endpoint = new URL(`${url}/rest/v1/${DINING_TABLE_LAYOUTS_TABLE}`);
  endpoint.searchParams.set("select", "id,branch,zone,canvas_width,canvas_height,items,revision,updated_at");
  endpoint.searchParams.set("branch", `eq.${branchLabel.toLowerCase()}`);
  if (layoutZones.length) endpoint.searchParams.set("zone", `in.(${layoutZones.join(",")})`);
  endpoint.searchParams.set("order", "zone.asc");
  const response = await fetch(endpoint.toString(), {
    headers: await getStaffApiHeaders()
  });
  if (!response.ok) {
    throw new Error(`Table layouts failed (${response.status}): ${await response.text()}`);
  }
  return (await response.json()).map(normalizeDiningTableLayout);
}

async function fetchDiningAdminSnapshot() {
  const payloadArgs = { p_branch: branchLabel.toLowerCase() };
  const [payload, partyQrs] = await Promise.all([
    callQueenDiningRpc("get_dining_admin_snapshot", payloadArgs),
    callQueenDiningRpc("get_active_dining_party_qrs", payloadArgs)
  ]);
  payload.party_qrs = Array.isArray(partyQrs) ? partyQrs : [];
  payload.qr_pool_available = true;
  return normalizeDiningPartySnapshot(payload);
}

async function fetchDiningRequestIndex() {
  const rows = await callQueenDiningRpc("get_dining_admin_requests", {
    p_branch: branchLabel.toLowerCase(),
    p_request_ids: null,
    p_index_only: true,
    p_limit: 1000
  });
  return Array.isArray(rows) ? rows : [];
}

function mergeDiningRequestRows(rows, { replaceIds = [] } = {}) {
  const requestsById = new Map(state.diningRequests.map((request) => [Number(request.id), request]));
  replaceIds.map(Number).filter(Number.isFinite).forEach((id) => requestsById.delete(id));
  rows.forEach((request) => requestsById.set(Number(request.id), request));
  state.diningRequests = [...requestsById.values()]
    .sort((left, right) => new Date(right.created_at || 0) - new Date(left.created_at || 0))
    .slice(0, 1000);
  state.requestsLoadedAt = new Date().toISOString();
  state.requestLoadError = false;
}

async function refreshDiningRequestIds(requestChanges) {
  const ids = [...requestChanges.keys()].map(Number).filter(Number.isFinite);
  if (!ids.length) return;
  const rows = await fetchDiningRequests({ ids, limit: ids.length });
  mergeDiningRequestRows(rows, { replaceIds: ids });
}

async function reconcileDiningRequests() {
  const indexRows = await fetchDiningRequestIndex();
  const remoteIds = new Set(indexRows.map((row) => Number(row.id)).filter(Number.isFinite));
  const localById = new Map(state.diningRequests.map((request) => [Number(request.id), request]));
  const changedIds = indexRows
    .filter((row) => {
      const local = localById.get(Number(row.id));
      return !local || String(local.updated_at || "") !== String(row.updated_at || "");
    })
    .map((row) => Number(row.id));
  const removedIds = [...localById.keys()].filter((id) => !remoteIds.has(id));
  const changedRows = changedIds.length
    ? await fetchDiningRequests({ ids: changedIds, limit: changedIds.length })
    : [];
  mergeDiningRequestRows(changedRows, { replaceIds: [...changedIds, ...removedIds] });
}

async function refreshQrSessionIds(sessionIds) {
  const ids = [...sessionIds].map(Number).filter(Number.isFinite);
  if (!ids.length) return;
  const rows = await fetchQrSessions({ ids });
  const sessionsById = new Map(state.qrSessions.map((session) => [Number(session.id), session]));
  ids.forEach((id) => sessionsById.delete(id));
  rows.forEach((session) => sessionsById.set(Number(session.id), session));
  state.qrSessions = [...sessionsById.values()]
    .sort((left, right) => new Date(right.started_at || 0) - new Date(left.started_at || 0))
    .slice(0, 200);
  state.qrSessionLoadError = false;
}

async function refreshDiningLayoutZones(layoutZones) {
  const zones = [...layoutZones].filter(Boolean);
  if (!zones.length) return;
  const rows = await fetchDiningTableLayouts({ zones });
  zones.forEach((zone) => state.tableLayouts.delete(zone));
  rows.forEach((layout) => state.tableLayouts.set(layout.zone, layout));
  state.tableLayoutLoadError = false;
}

async function refreshDiningPartySnapshot() {
  const snapshot = await fetchDiningAdminSnapshot();
  state.partySnapshot = snapshot;
  state.partyQrPoolAvailable = snapshot.qrPoolAvailable;
  state.partyArchitectureAvailable = true;
  state.partyLoadError = false;
}

async function refreshDiningRequests({ manual = false } = {}) {
  if (state.diningRefreshInFlight) {
    state.diningRefreshPending = true;
    state.diningRefreshPendingManual ||= manual;
    return;
  }

  state.diningRefreshInFlight = true;
  const refreshButton = document.getElementById("refreshRequestsBtn");
  if (manual && refreshButton) refreshButton.disabled = true;
  try {
    const [requestResult, qrSessionResult, tableLayoutResult, partyResult] = await Promise.allSettled([
      fetchDiningRequests(),
      fetchQrSessions(),
      fetchDiningTableLayouts(),
      fetchDiningAdminSnapshot()
    ]);

    if (requestResult.status === "fulfilled") {
      state.diningRequests = requestResult.value;
      state.requestsLoadedAt = new Date().toISOString();
      state.requestLoadError = false;
      state.requestActionError = "";
    } else {
      window.ehwaReportError?.("dashboard-load", requestResult.reason);
      console.error("Dining request refresh failed", requestResult.reason);
      state.requestLoadError = true;
    }

    if (qrSessionResult.status === "fulfilled") {
      state.qrSessions = qrSessionResult.value;
      state.qrSessionLoadError = false;
      state.qrSessionActionError = "";
    } else {
      window.ehwaReportError?.("qr-refresh", qrSessionResult.reason);
      console.error("QR session refresh failed", qrSessionResult.reason);
      state.qrSessionLoadError = true;
    }

    if (tableLayoutResult.status === "fulfilled") {
      state.tableLayouts = new Map(tableLayoutResult.value.map((layout) => [layout.zone, layout]));
      state.tableLayoutLoadError = false;
    } else {
      window.ehwaReportError?.("table-load", tableLayoutResult.reason);
      console.error("Table layout refresh failed", tableLayoutResult.reason);
      state.tableLayoutLoadError = true;
    }

    if (partyResult.status === "fulfilled") {
      state.partySnapshot = partyResult.value;
      state.partyQrPoolAvailable = partyResult.value.qrPoolAvailable;
      state.partyArchitectureAvailable = true;
      state.partyLoadError = false;
    } else {
      state.partyArchitectureAvailable = false;
      state.partyQrPoolAvailable = false;
      state.partyLoadError = true;
    }

    renderDiningRequests();
    if (state.tableOrderHistoryDetailMode && state.tableOrderHistoryPartyId) {
      loadDiningPartyAudit(state.tableOrderHistoryPartyId, { force: true })
        .catch((error) => console.error("Party audit recovery refresh failed", error));
    }
  } finally {
    state.diningRefreshInFlight = false;
    if (refreshButton) refreshButton.disabled = false;
    if (state.diningRefreshPending) {
      const pendingManual = state.diningRefreshPendingManual;
      state.diningRefreshPending = false;
      state.diningRefreshPendingManual = false;
      window.setTimeout(() => refreshDiningRequests({ manual: pendingManual }), 0);
    }
  }
}

function hasPendingDiningRealtimeRefresh() {
  return state.diningRealtimePendingRequestChanges.size > 0
    || state.diningRealtimePendingQrSessionIds.size > 0
    || state.diningRealtimePendingLayoutZones.size > 0
    || state.diningRealtimeNeedsRequestReconcile
    || state.diningRealtimeNeedsSessionRefresh
    || state.diningRealtimeNeedsLayoutRefresh
    || state.diningRealtimeNeedsPartyRefresh;
}

function scheduleDiningRealtimeRefresh() {
  if (state.diningRealtimeRefreshTimer) return;
  state.diningRealtimeRefreshTimer = window.setTimeout(() => {
    state.diningRealtimeRefreshTimer = null;
    flushDiningRealtimeRefresh().catch((error) => {
      window.ehwaReportError?.("realtime", error);
      console.error("Dining Realtime refresh failed", error);
    });
  }, DINING_REALTIME_DEBOUNCE_MS);
}

async function flushDiningRealtimeRefresh() {
  if (state.diningRealtimeFlushInFlight || state.diningRefreshInFlight) {
    scheduleDiningRealtimeRefresh();
    return;
  }
  state.diningRealtimeFlushInFlight = true;
  const requestChanges = new Map(state.diningRealtimePendingRequestChanges);
  const qrSessionIds = new Set(state.diningRealtimePendingQrSessionIds);
  const layoutZones = new Set(state.diningRealtimePendingLayoutZones);
  const needsRequestReconcile = state.diningRealtimeNeedsRequestReconcile;
  const needsSessionRefresh = state.diningRealtimeNeedsSessionRefresh;
  const needsLayoutRefresh = state.diningRealtimeNeedsLayoutRefresh;
  const needsPartyRefresh = state.diningRealtimeNeedsPartyRefresh;
  state.diningRealtimePendingRequestChanges.clear();
  state.diningRealtimePendingQrSessionIds.clear();
  state.diningRealtimePendingLayoutZones.clear();
  state.diningRealtimeNeedsRequestReconcile = false;
  state.diningRealtimeNeedsSessionRefresh = false;
  state.diningRealtimeNeedsLayoutRefresh = false;
  state.diningRealtimeNeedsPartyRefresh = false;

  const refreshes = [];
  if (needsRequestReconcile || requestChanges.size) refreshes.push(refreshBusinessDay());
  if (needsRequestReconcile) refreshes.push(reconcileDiningRequests());
  else if (requestChanges.size) refreshes.push(refreshDiningRequestIds(requestChanges));
  if (needsSessionRefresh) {
    refreshes.push(fetchQrSessions().then((sessions) => {
      state.qrSessions = sessions;
      state.qrSessionLoadError = false;
    }));
  } else if (qrSessionIds.size) {
    refreshes.push(refreshQrSessionIds(qrSessionIds));
  }
  if (needsLayoutRefresh) {
    refreshes.push(fetchDiningTableLayouts().then((layouts) => {
      state.tableLayouts = new Map(layouts.map((layout) => [layout.zone, layout]));
      state.tableLayoutLoadError = false;
    }));
  } else if (layoutZones.size) {
    refreshes.push(refreshDiningLayoutZones(layoutZones));
  }
  if (needsPartyRefresh) refreshes.push(refreshDiningPartySnapshot());

  try {
    const results = await Promise.allSettled(refreshes);
    results.filter((result) => result.status === "rejected").forEach((result) => {
      console.error("Scoped dining refresh failed", result.reason);
    });
    renderDiningRequests();
    if (state.tableOrderHistoryDetailMode && state.tableOrderHistoryPartyId) {
      loadDiningPartyAudit(state.tableOrderHistoryPartyId, { force: true })
        .catch((error) => console.error("Party audit Realtime refresh failed", error));
    }
  } finally {
    state.diningRealtimeFlushInFlight = false;
    if (hasPendingDiningRealtimeRefresh()) scheduleDiningRealtimeRefresh();
  }
}

function queueDiningReconciliation() {
  state.diningRealtimeNeedsRequestReconcile = true;
  state.diningRealtimeNeedsSessionRefresh = true;
  state.diningRealtimeNeedsLayoutRefresh = true;
  state.diningRealtimeNeedsPartyRefresh = true;
  scheduleDiningRealtimeRefresh();
}

function handleDiningRealtimeChange(message = {}) {
  const change = message.payload || message;
  const branch = branchLabel.toLowerCase();
  if (String(change.branch || "").toLowerCase() !== branch) return;
  const entity = String(change.entity || "");
  const operation = String(change.operation || "UPDATE").toUpperCase();

  if (entity === DINING_REQUESTS_TABLE) {
    const requestId = Number(change.id || change.request_id);
    if (Number.isFinite(requestId)) state.diningRealtimePendingRequestChanges.set(requestId, operation);
    else state.diningRealtimeNeedsRequestReconcile = true;
  } else if (entity === DINING_QR_SESSIONS_TABLE) {
    const sessionId = Number(change.id || change.qr_session_id);
    if (Number.isFinite(sessionId)) state.diningRealtimePendingQrSessionIds.add(sessionId);
    else state.diningRealtimeNeedsSessionRefresh = true;
  } else if (entity === DINING_TABLE_LAYOUTS_TABLE) {
    const zone = String(change.zone || "").trim();
    if (zone) state.diningRealtimePendingLayoutZones.add(zone);
    else state.diningRealtimeNeedsLayoutRefresh = true;
  } else if (entity === "dining_business_days") {
    refreshBusinessDay().catch((error) => console.error("Business Day Realtime refresh failed", error));
    return;
  } else if (["dining_payments", "dining_order_item_adjustments"].includes(entity)) {
    state.diningRealtimeNeedsPartyRefresh = true;
    if (entity === "dining_order_item_adjustments") state.diningRealtimeNeedsRequestReconcile = true;
    const partyId = Number(change.party_id);
    refreshBusinessDay().catch((error) => console.error("Ledger total refresh failed", error));
    if (Number.isFinite(partyId) && partyId === state.tableOrderHistoryPartyId) {
      loadTableOrderBalance(partyId).catch((error) => console.error("Ledger Realtime refresh failed", error));
    }
    const openGuestCode = state.guestLookupBill?.guest?.display_code;
    if (
      openGuestCode
      && document.getElementById("guestLookupModal")?.classList.contains("is-open")
    ) {
      lookupDiningGuestBill(openGuestCode).catch((error) => console.error("Guest ledger refresh failed", error));
    }
  } else if ([
    "dining_parties",
    "dining_tables",
    "dining_party_qrs",
    "dining_party_tables",
    "dining_guests"
  ].includes(entity)) {
    state.diningRealtimeNeedsPartyRefresh = true;
  } else {
    return;
  }
  scheduleDiningRealtimeRefresh();
}

async function startDiningRealtime() {
  if (state.diningRealtimeChannel) return;
  if (!window.supabase?.createClient) {
    console.error("Supabase Realtime client did not load; using 5-minute recovery sync.");
    return;
  }

  try {
    const branch = branchLabel.toLowerCase();
    const session = await requireStaffSession();
    state.diningRealtimeClient = getStaffSupabaseClient();
    await state.diningRealtimeClient.realtime.setAuth(session.access_token);
    state.diningRealtimeChannel = state.diningRealtimeClient
      .channel(`dining:${branch}`, {
        config: {
          broadcast: { self: false },
          private: true
        }
      })
      .on(
        "broadcast",
        { event: "dining_changed" },
        handleDiningRealtimeChange
      )
      .subscribe((status, error) => {
        const previousStatus = state.diningRealtimeStatus;
        state.diningRealtimeStatus = status;
        if (status === "SUBSCRIBED") {
          // Initial subscription and every reconnect reconcile against DB state.
          if (previousStatus !== "SUBSCRIBED") queueDiningReconciliation();
          return;
        }
        if (error) console.error("Dining Realtime subscription failed", error);
      });
  } catch (error) {
    window.ehwaReportError?.("realtime", error);
    console.error("Dining Realtime setup failed; using 5-minute recovery sync.", error);
  }
}

function startDiningSafetyRefresh() {
  if (state.diningSafetyRefreshHandle) return;
  state.diningSafetyRefreshHandle = window.setInterval(() => {
    if (document.hidden) return;
    queueDiningReconciliation();
  }, DINING_SAFETY_REFRESH_MS);
}

function stopDiningRealtime() {
  window.clearInterval(state.diningSafetyRefreshHandle);
  window.clearTimeout(state.diningRealtimeRefreshTimer);
  state.diningSafetyRefreshHandle = null;
  state.diningRealtimeRefreshTimer = null;
  if (state.diningRealtimeClient && state.diningRealtimeChannel) {
    state.diningRealtimeClient.removeChannel(state.diningRealtimeChannel);
  }
  state.diningRealtimeChannel = null;
  state.diningRealtimeClient = null;
  state.diningRealtimeStatus = "DISCONNECTED";
}

async function updateDiningRequestStatus(requestId, nextStatus) {
  const numericId = Number(requestId);
  if (
    !Number.isFinite(numericId)
    || state.requestUpdatingIds.has(numericId)
    || state.requestTransitionCooldownIds.has(numericId)
  ) return;
  state.requestUpdatingIds.add(numericId);
  state.requestActionError = "";
  renderDiningRequests();
  let didUpdate = false;

  try {
    await callQueenDiningRpc("update_dining_request_status", {
      p_branch: branchLabel.toLowerCase(),
      p_request_id: numericId,
      p_status: nextStatus
    });
    const request = state.diningRequests.find((item) => item.id === numericId);
    if (request) request.status = nextStatus;
    state.tableOrderAudit = null;
    state.tableOrderAuditPartyId = null;
    didUpdate = true;
    state.requestLoadError = false;
    state.requestActionError = "";
  } catch (error) {
    window.ehwaReportError?.("order-update", error);
    console.error("Dining request status update failed", error);
    state.requestActionError = "Status was not updated. Please try again.";
  } finally {
    state.requestUpdatingIds.delete(numericId);
    if (didUpdate) {
      state.requestTransitionCooldownIds.add(numericId);
      window.setTimeout(() => {
        state.requestTransitionCooldownIds.delete(numericId);
        renderDiningRequests();
      }, 1100);
    }
    renderDiningRequests();
  }
}

function getTableGroupKey(option = "") {
  const normalized = String(option || "").trim().toUpperCase();
  const match = normalized.match(/^(\d*[A-Z]+)/);
  return match ? match[1] : normalized;
}

function toSafeDate(dateString = "") {
  const normalized = String(dateString).trim();
  if (!normalized) return null;
  const match = normalized.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (match) {
    const [, year, month, day] = match;
    return new Date(Number(year), Number(month) - 1, Number(day));
  }
  const date = new Date(normalized);
  return Number.isNaN(date.getTime()) ? null : date;
}

function parseGuestCount(value = "") {
  const count = Number.parseInt(String(value).replace(/\D/g, ""), 10);
  return Number.isFinite(count) ? count : 0;
}

function parseTimeForSort(value = "") {
  const match = String(value).trim().match(/^(\d{1,2}):(\d{2})\s*(AM|PM)$/i);
  if (!match) return Number.MAX_SAFE_INTEGER;
  let hour = Number(match[1]);
  const minute = Number(match[2]);
  const meridiem = match[3].toUpperCase();
  if (meridiem === "PM" && hour !== 12) hour += 12;
  if (meridiem === "AM" && hour === 12) hour = 0;
  return hour * 60 + minute;
}

function isNextDayReservationTime(value = "") {
  return ["12:00 AM", "12:30 AM", "1:00 AM"].includes(String(value).trim().toUpperCase());
}

function getEffectiveReservationDate(value = "", timeValue = "") {
  const normalizedDate = String(value || "").trim();
  if (!normalizedDate) return "";
  if (!isNextDayReservationTime(timeValue)) return normalizedDate;
  const baseDate = new Date(`${normalizedDate}T00:00:00`);
  if (Number.isNaN(baseDate.getTime())) return normalizedDate;
  baseDate.setDate(baseDate.getDate() + 1);
  return formatInputDate(baseDate);
}

function getReservationEditorDateValue(item) {
  return getReservationServiceDateValue(item) || formatInputDate(new Date());
}

function getReservationServiceDateValue(item) {
  const date = toSafeDate(item?.date);
  if (!date) return "";
  if (!isNextDayReservationTime(item?.time)) return formatInputDate(date);
  const serviceDate = new Date(date);
  serviceDate.setDate(serviceDate.getDate() - 1);
  return formatInputDate(serviceDate);
}

function getReservationIdentity(item) {
  return item.id;
}

function getAlertQueueKey(item) {
  return item.id;
}

function isPendingAlert(item) {
  return item?.alertStatus === "pending";
}

function getAlertTitle(item) {
  switch (item?.alertType) {
    case "new":
      return "New Reservation";
    case "updated":
      return "Reservation Updated";
    case "canceled":
      return "Reservation Canceled";
    default:
      return item?.status === "removed" ? "Reservation Canceled" : "Reservation Needs Confirmation";
  }
}

function createPendingFeedbackItem(item) {
  return {
    title: getAlertTitle(item),
    message: "",
    details: item,
    persistent: true,
    requiresConfirmation: true,
    key: getAlertQueueKey(item)
  };
}

function getReservationSnapshot(item) {
  return JSON.stringify({
    date: item.date || "",
    time: item.time || "",
    people: item.people || "",
    name: item.name || "",
    phone: item.phone || "",
    notes: item.notes || "",
    status: item.status || "active",
    alertStatus: item.alertStatus || "confirmed",
    alertType: item.alertType || ""
  });
}

function getActiveReservationKeys(reservations = []) {
  return new Set(
    reservations
      .filter((item) => !item.reviewReason && item.status !== "removed")
      .map((item) => item.id)
  );
}

function getReservationSnapshots(reservations = []) {
  return new Map(
    reservations.filter(item => !item.reviewReason).map((item) => [getReservationIdentity(item), getReservationSnapshot(item)])
  );
}

function getSnapshotStatus(snapshot) {
  if (!snapshot) return "";
  try {
    return JSON.parse(snapshot).status || "";
  } catch {
    return "";
  }
}

function syncReservations(reservations, { detectNew = false } = {}) {
  const shouldDetectNew = detectNew && state.reservationsLoaded;
  state.reservationsLoaded = true;
  const newReservations = shouldDetectNew
    ? reservations.filter((item) => !item.reviewReason && item.status !== "removed" && item.alertStatus !== "pending" && !state.knownReservationKeys.has(item.id))
    : [];
  const canceledReservations = shouldDetectNew
    ? reservations.filter((item) => {
        if (item.alertStatus === "pending") return false;
        if (item.status !== "removed") return false;
        const identity = getReservationIdentity(item);
        const previousSnapshot = state.knownReservationSnapshots.get(identity);
        return previousSnapshot && getSnapshotStatus(previousSnapshot) !== "removed";
      })
    : [];
  const updatedReservations = shouldDetectNew
    ? reservations.filter((item) => {
        if (item.alertStatus === "pending") return false;
        if (item.reviewReason || item.status === "removed") return false;
        const identity = getReservationIdentity(item);
        const previousSnapshot = state.knownReservationSnapshots.get(identity);
        if (!previousSnapshot) return false;
        return previousSnapshot !== getReservationSnapshot(item);
      })
    : [];

  state.reservations = reservations;
  renderReservations();
  state.knownReservationKeys = getActiveReservationKeys(reservations);
  state.knownReservationSnapshots = getReservationSnapshots(reservations);

  if (canceledReservations.length) {
    canceledReservations.forEach((item) => {
      openFeedback("Reservation Canceled", "", item);
    });
    return;
  }

  if (newReservations.length) {
    newReservations.forEach((item) => {
      openFeedback("New Reservation", "", item);
    });
    return;
  }

  if (!updatedReservations.length) return;

  updatedReservations.forEach((item) => {
    openFeedback("Reservation Updated", "", item);
  });
}

function syncPendingFeedbackQueue(reservations = []) {
  const pendingByKey = new Map(
    reservations
      .filter((item) => isPendingAlert(item))
      .map((item) => [getAlertQueueKey(item), item])
  );
  const nextQueue = [];
  const seenKeys = new Set();

  state.feedbackQueue.forEach((entry) => {
    if (!entry.persistent) {
      nextQueue.push(entry);
      return;
    }
    const pendingItem = pendingByKey.get(entry.key);
    if (!pendingItem) return;
    nextQueue.push({
      ...entry,
      title: getAlertTitle(pendingItem),
      details: pendingItem
    });
    seenKeys.add(entry.key);
  });

  pendingByKey.forEach((item, key) => {
    if (seenKeys.has(key)) return;
    nextQueue.push(createPendingFeedbackItem(item));
  });

  state.feedbackQueue = nextQueue;
  renderFeedbackQueue();
  syncUnconfirmedRequestAlert();
}

function formatDateLabel(value = "") {
  const date = toSafeDate(value);
  if (!date) return value || "No date";
  return new Intl.DateTimeFormat("en-US", {
    weekday: "short",
    month: "long",
    day: "numeric",
    year: "numeric"
  }).format(date);
}

function getFilterDates() {
  const dates = [];
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  for (let i = 0; i < 7; i += 1) {
    const optionDate = new Date(start);
    optionDate.setDate(start.getDate() + i);
    dates.push(formatInputDate(optionDate));
  }
  return dates;
}

function filterReservations() {
  const filtered = state.reservations.filter((item) => {
    if (item.reviewReason) return false;
    if (state.trashMode) return item.status === "removed";
    if (item.status === "removed") return false;
    if (!state.selectedDate) return true;
    return getReservationServiceDateValue(item) === state.selectedDate;
  });
  return state.trashMode ? filtered.slice().reverse() : filtered;
}

function buildReservationSmsMessage(item = {}) {
  const branch = branchLabel || "EHWA";
  const name = String(item.name || "").trim();
  const greeting = name ? `Hi ${name},` : "Hi,";
  const date = item.date ? formatDateLabel(item.date) : "";
  const time = item.time || "";
  const reservationParts = [date, time].filter(Boolean).join(" at ");
  return reservationParts
    ? `${greeting} this is EHWA ${branch}. We are contacting you about your reservation on ${reservationParts}.`
    : `${greeting} this is EHWA ${branch}. We are contacting you about your reservation.`;
}

function renderDateFilters() {
  const chipRow = document.getElementById("dateFilterChips");
  const dates = getFilterDates();
  const allButton = `<button class="chip-btn ${!state.selectedDate ? "is-active" : ""}" data-date="" type="button">All</button>`;
  chipRow.innerHTML = allButton + dates.map((value) => {
    const date = toSafeDate(value);
    const isActive = state.selectedDate === value;
    const weekdayLabel = value === dates[0] ? "Today" : new Intl.DateTimeFormat("en-US", { weekday: "short" }).format(date);
    return `
      <button class="chip-btn day-chip ${isActive ? "is-active" : ""}" data-date="${value}" type="button">
        <strong>${weekdayLabel}</strong>
        <span>${new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" }).format(date)}</span>
      </button>
    `;
  }).join("");
}

function renderMetrics(reservations) {
  const largeParties = reservations.filter((item) => parseGuestCount(item.people) >= 8 && item.status !== "removed").length;
  const upcoming = reservations
    .filter((item) => item.status !== "removed")
    .map((item) => {
      const date = toSafeDate(item.date);
      const minutes = parseTimeForSort(item.time);
      if (!date || !Number.isFinite(minutes)) return null;
      const withTime = new Date(date);
      withTime.setHours(Math.floor(minutes / 60), minutes % 60, 0, 0);
      return { ...item, sortDate: withTime };
    })
    .filter(Boolean)
    .filter((item) => item.sortDate >= new Date())
    .sort((a, b) => a.sortDate - b.sortDate)[0];

  document.getElementById("metricReservations").textContent = String(reservations.length);
  document.getElementById("metricLargeParties").textContent = String(largeParties);
  document.getElementById("metricNextName").textContent = upcoming?.name || "-";
  document.getElementById("metricNextMeta").textContent = upcoming
    ? `${upcoming.time || "-"} · ${upcoming.people || "-"}`
    : "No upcoming reservation";
}

function renderReservations() {
  const filtered = filterReservations();
  const reservationList = document.getElementById("reservationList");
  const reservationDateLabel = document.getElementById("reservationDateLabel");
  const trashToggle = document.getElementById("trashToggle");
  reservationDateLabel.textContent = state.trashMode
    ? "Removed Reservations"
    : (state.selectedDate ? formatDateLabel(state.selectedDate) : "All Active Reservations");
  trashToggle.classList.toggle("is-active", state.trashMode);
  renderDateFilters();
  if (!state.reservationsLoaded || (state.trashMode && !queenReservations.hasHistory())) {
    for (const id of ["metricReservations", "metricLargeParties", "metricNextName", "metricNextMeta"]) {
      document.getElementById(id).textContent = "—";
    }
    reservationList.replaceChildren();
    if (state.trashMode) reservationList.textContent = "휴지통을 불러오는 중…";
    return;
  }
  renderMetrics(filtered);

  const review = state.trashMode ? "" : ReservationUI.renderReviewQueue(state.reservations, reservationList);
  reservationList.innerHTML = review + (filtered.length
    ? filtered.map((item) => queenReservations.render(item, buildReservationSmsMessage(item))).join("")
    : `<div class="empty-state">${state.trashMode ? "Trash is empty." : "No reservations for this date."}</div>`);
}

function formatPhoneNumber(value) {
  let digits = String(value || "").replace(/\D/g, "");
  if (digits.startsWith("1")) digits = digits.slice(1);
  digits = digits.slice(0, 10);
  if (digits.length < 4) return digits;
  if (digits.length < 7) return `(${digits.slice(0, 3)}) ${digits.slice(3)}`;
  return `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}`;
}

function setupReservationForm(container, prefix) {
  container.innerHTML = `
    <div class="field full">
      <label for="${prefix}Date">Date</label>
      <div class="date-grid" id="${prefix}DateGrid"></div>
      <input id="${prefix}Date" name="date" type="hidden" required />
    </div>
    <div class="field">
      <label for="${prefix}TimeDisplay">Time</label>
      <button class="picker-trigger" id="${prefix}TimeDisplay" type="button" data-picker="time" data-prefix="${prefix}">6:00 PM</button>
      <input id="${prefix}Time" name="time" type="hidden" value="6:00 PM" />
    </div>
    <div class="field">
      <label for="${prefix}PeopleDisplay">Guests</label>
      <button class="picker-trigger" id="${prefix}PeopleDisplay" type="button" data-picker="people" data-prefix="${prefix}">4 guests</button>
      <input id="${prefix}PeopleCustom" class="guest-custom-input" type="number" inputmode="numeric" min="2" placeholder="Number of guests" />
      <input id="${prefix}People" name="people" type="hidden" value="4 guests" required />
    </div>
    <div class="field">
      <label for="${prefix}Name">Name</label>
      <input id="${prefix}Name" name="name" type="text" placeholder="Your name" required />
    </div>
    <div class="field">
      <label for="${prefix}Phone">Phone</label>
      <input id="${prefix}Phone" name="phone" type="tel" inputmode="numeric" autocomplete="tel" placeholder="Phone number" required />
    </div>
    <div class="field full">
      <label for="${prefix}Notes">Notes</label>
      <textarea id="${prefix}Notes" name="notes" placeholder="Add any request or occasion."></textarea>
    </div>
  `;

  const dateInput = document.getElementById(`${prefix}Date`);
  const dateGrid = document.getElementById(`${prefix}DateGrid`);
  const timeInput = document.getElementById(`${prefix}Time`);
  const peopleInput = document.getElementById(`${prefix}People`);
  const timeDisplay = document.getElementById(`${prefix}TimeDisplay`);
  const peopleDisplay = document.getElementById(`${prefix}PeopleDisplay`);
  const peopleCustomInput = document.getElementById(`${prefix}PeopleCustom`);
  const nameInput = document.getElementById(`${prefix}Name`);
  const phoneInput = document.getElementById(`${prefix}Phone`);
  const notesInput = document.getElementById(`${prefix}Notes`);

  const dateOptions = [];
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  for (let i = 0; i < 10; i += 1) {
    const optionDate = new Date(start);
    optionDate.setDate(start.getDate() + i);
    dateOptions.push(formatInputDate(optionDate));
  }

  function renderSummary() {
    return;
  }

  function renderDateGrid() {
    dateGrid.innerHTML = "";
    const visibleDates = dateOptions.slice(0, 5);

    visibleDates.forEach((value) => {
      const date = new Date(value + "T00:00:00");
      const button = document.createElement("button");
      button.type = "button";
      button.className = "date-chip";
      if (dateInput.value === value) button.classList.add("is-active");
      const weekdayLabel = value === visibleDates[0] ? "Today" : new Intl.DateTimeFormat("en-US", { weekday: "short" }).format(date);
      button.innerHTML = `<strong>${weekdayLabel}</strong><span>${new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" }).format(date)}</span>`;
      button.addEventListener("click", () => {
        dateInput.value = value;
        renderDateGrid();
        renderSummary();
      });
      dateGrid.appendChild(button);
    });

    const moreButton = document.createElement("button");
    moreButton.type = "button";
    moreButton.className = "date-chip more-chip";
    const selectedIsCustom = dateInput.value && !visibleDates.includes(dateInput.value);
    moreButton.innerHTML = selectedIsCustom
      ? `<span>Chosen</span><strong>${formatDisplayDate(dateInput.value)}</strong>`
      : "<span>More</span><strong>Choose</strong>";
    if (selectedIsCustom) moreButton.classList.add("is-active");
    moreButton.addEventListener("click", () => {
      state.activeForm = prefix;
      state.calendarCursor = new Date((dateInput.value || dateOptions[0]) + "T00:00:00");
      openSheet("date");
    });
    dateGrid.appendChild(moreButton);
  }

  phoneInput.addEventListener("input", () => {
    phoneInput.value = formatPhoneNumber(phoneInput.value);
    renderSummary();
  });

  peopleCustomInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      const count = Number.parseInt(peopleCustomInput.value, 10);
      if (!Number.isFinite(count) || count < 2) return;
      const value = `${count} guests`;
      peopleInput.value = value;
      peopleDisplay.textContent = value;
      peopleCustomInput.classList.remove("is-open");
      peopleDisplay.style.display = "";
      renderSummary();
    }
  });

  peopleCustomInput.addEventListener("blur", () => {
    if (!peopleCustomInput.value.trim()) {
      peopleCustomInput.classList.remove("is-open");
      peopleDisplay.style.display = "";
      return;
    }
    const count = Number.parseInt(peopleCustomInput.value, 10);
    if (!Number.isFinite(count) || count < 2) return;
    const value = `${count} guests`;
    peopleInput.value = value;
    peopleDisplay.textContent = value;
    peopleCustomInput.classList.remove("is-open");
    peopleDisplay.style.display = "";
    renderSummary();
  });

  timeDisplay.addEventListener("click", () => {
    state.activeForm = prefix;
    openSheet("time");
  });

  peopleDisplay.addEventListener("click", () => {
    if (peopleCustomInput.classList.contains("is-open")) {
      peopleCustomInput.classList.remove("is-open");
      peopleDisplay.style.display = "";
    }
    state.activeForm = prefix;
    openSheet("people");
  });

  nameInput.addEventListener("input", renderSummary);
  notesInput.addEventListener("input", renderSummary);

  dateInput.value = dateOptions[0];
  renderDateGrid();
  renderSummary();

  return {
    prefix,
    dateInput,
    timeInput,
    peopleInput,
    timeDisplay,
    peopleDisplay,
    peopleCustomInput,
    nameInput,
    phoneInput,
    notesInput,
    renderDateGrid,
    renderSummary
  };
}

function formatInputDate(date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function formatDisplayDate(value = "") {
  const date = toSafeDate(value);
  if (!date) return "Not selected";
  return new Intl.DateTimeFormat("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric"
  }).format(date);
}

const quickFormFields = setupReservationForm(document.getElementById("quickAddFields"), "quick");

const feedbackModal = document.getElementById("feedbackModal");
const feedbackTitle = document.getElementById("feedbackTitle");
const feedbackQueueNote = document.getElementById("feedbackQueueNote");
const feedbackMessage = document.getElementById("feedbackMessage");
const feedbackDetails = document.getElementById("feedbackDetails");
const feedbackStack = document.getElementById("feedbackStack");
const closeFeedbackModal = document.getElementById("closeFeedbackModal");
const tableAssignmentModal = document.getElementById("tableAssignmentModal");
const tableAssignmentMeta = document.getElementById("tableAssignmentMeta");
const tableSelectionSummary = document.getElementById("tableSelectionSummary");
const tableOptionGrid = document.getElementById("tableOptionGrid");
const tableOptionEmpty = document.getElementById("tableOptionEmpty");
const closeTableAssignmentModal = document.getElementById("closeTableAssignmentModal");
const cancelTableAssignment = document.getElementById("cancelTableAssignment");
const clearTableAssignment = document.getElementById("clearTableAssignment");
const saveTableAssignment = document.getElementById("saveTableAssignment");
const removeConfirmModal = document.getElementById("removeConfirmModal");
const removeConfirmDetails = document.getElementById("removeConfirmDetails");
const confirmRemoveReservation = document.getElementById("confirmRemoveReservation");
const dismissRemoveReservation = document.getElementById("dismissRemoveReservation");

const sheet = document.getElementById("pickerSheet");
const sheetTitle = document.getElementById("pickerTitle");
const sheetOptions = document.getElementById("pickerOptions");
const sheetClose = document.getElementById("pickerClose");
const calendarShell = document.getElementById("calendarShell");
const calendarGrid = document.getElementById("calendarGrid");
const calendarLabel = document.getElementById("calendarLabel");
const calendarPrev = document.getElementById("calendarPrev");
const calendarNext = document.getElementById("calendarNext");

function getFormRefs(prefix) {
  return quickFormFields;
}

function closeSheet() {
  sheet.classList.remove("is-open");
  sheet.setAttribute("aria-hidden", "true");
  sheetOptions.innerHTML = "";
  calendarShell.hidden = true;
}

function openSheet(type) {
  sheetOptions.innerHTML = "";
  calendarShell.hidden = true;
  const refs = getFormRefs(state.activeForm);

  if (type === "date") {
    sheetTitle.textContent = "Choose date";
    state.calendarCursor = new Date((refs.dateInput.value || formatInputDate(new Date())) + "T00:00:00");
    state.calendarCursor = new Date(state.calendarCursor.getFullYear(), state.calendarCursor.getMonth(), 1);
    calendarShell.hidden = false;
    renderCalendar();
    sheet.classList.add("is-open");
    sheet.setAttribute("aria-hidden", "false");
    return;
  }

  sheetTitle.textContent = type === "time" ? "Select time" : "Select guests";
  const options = type === "time"
    ? ["6:00 PM","6:30 PM","7:00 PM","7:30 PM","8:00 PM","8:30 PM","9:00 PM","9:30 PM","10:00 PM","10:30 PM","11:00 PM","11:30 PM","12:00 AM","12:30 AM","1:00 AM"]
    : ["2 guests","3 guests","4 guests","5 guests","6 guests","7 guests","8 guests","Enter manually"];

  options.forEach((option) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "sheet-option";
    if (type === "people" && option === "Enter manually") button.classList.add("is-custom");
    button.textContent = option;
    const currentValue = type === "time" ? refs.timeInput.value : refs.peopleInput.value;
    if (currentValue === option) button.classList.add("is-active");
    button.addEventListener("click", () => {
      if (type === "people" && option === "Enter manually") {
        closeSheet();
        refs.peopleDisplay.style.display = "none";
        refs.peopleCustomInput.classList.add("is-open");
        refs.peopleCustomInput.value = "";
        window.setTimeout(() => refs.peopleCustomInput.focus(), 30);
        return;
      }

      if (type === "time") {
        refs.timeInput.value = option;
        refs.timeDisplay.textContent = option;
      } else {
        refs.peopleInput.value = option;
        refs.peopleDisplay.textContent = option;
      }
      refs.renderSummary();
      closeSheet();
    });
    sheetOptions.appendChild(button);
  });

  sheet.classList.add("is-open");
  sheet.setAttribute("aria-hidden", "false");
}

function renderCalendar() {
  const refs = getFormRefs(state.activeForm);
  calendarGrid.innerHTML = "";
  calendarLabel.textContent = new Intl.DateTimeFormat("en-US", {
    month: "long",
    year: "numeric"
  }).format(state.calendarCursor);

  const monthStart = new Date(state.calendarCursor.getFullYear(), state.calendarCursor.getMonth(), 1);
  const monthEnd = new Date(state.calendarCursor.getFullYear(), state.calendarCursor.getMonth() + 1, 0);
  const firstWeekday = monthStart.getDay();
  const todayFloor = new Date();
  todayFloor.setHours(0, 0, 0, 0);

  for (let i = 0; i < firstWeekday; i += 1) {
    const empty = document.createElement("div");
    empty.className = "calendar-day is-empty";
    calendarGrid.appendChild(empty);
  }

  for (let day = 1; day <= monthEnd.getDate(); day += 1) {
    const date = new Date(state.calendarCursor.getFullYear(), state.calendarCursor.getMonth(), day);
    const value = formatInputDate(date);
    const button = document.createElement("button");
    button.type = "button";
    button.className = "calendar-day";
    button.textContent = String(day);
    if (date < todayFloor) {
      button.classList.add("is-disabled");
      button.disabled = true;
    } else {
      button.addEventListener("click", () => {
        refs.dateInput.value = value;
        refs.renderDateGrid();
        refs.renderSummary();
        closeSheet();
      });
    }
    if (refs.dateInput.value === value) button.classList.add("is-selected");
    calendarGrid.appendChild(button);
  }
}

function renderTableAssignmentOptions() {
  const selected = new Set(state.selectedTableAssignments);
  const selectedLabel = formatTableAssignments(state.selectedTableAssignments);
  tableSelectionSummary.textContent = selectedLabel || "No tables selected";
  tableOptionGrid.innerHTML = "";
  tableOptionEmpty.hidden = state.tableOptions.length > 0;
  const groupedOptions = new Map();

  state.tableOptions.forEach((option) => {
    const key = getTableGroupKey(option);
    if (!groupedOptions.has(key)) groupedOptions.set(key, []);
    groupedOptions.get(key).push(option);
  });

  groupedOptions.forEach((options) => {
    const row = document.createElement("div");
    row.className = "table-option-row";

    options.forEach((option) => {
      const button = document.createElement("button");
      button.type = "button";
      button.className = `table-option-btn ${selected.has(option) ? "is-selected" : ""}`;
      button.textContent = option;
      button.addEventListener("click", () => {
        if (selected.has(option)) {
          state.selectedTableAssignments = state.selectedTableAssignments.filter((item) => item !== option);
        } else {
          state.selectedTableAssignments = [...state.selectedTableAssignments, option];
        }
        renderTableAssignmentOptions();
      });
      row.appendChild(button);
    });

    tableOptionGrid.appendChild(row);
  });
}

function openTableAssignmentModal(item) {
  state.activeTableReservation = item;
  state.selectedTableAssignments = parseTableAssignments(item.tableAssignment);
  tableAssignmentMeta.textContent = `${item.name || "Guest"} · ${item.time || "-"} · ${formatDateLabel(getReservationServiceDateValue(item) || item.date)}`;
  renderTableAssignmentOptions();
  tableAssignmentModal.classList.add("is-open");
  tableAssignmentModal.setAttribute("aria-hidden", "false");
}

function closeTableAssignmentPicker() {
  tableAssignmentModal.classList.remove("is-open");
  tableAssignmentModal.setAttribute("aria-hidden", "true");
  state.activeTableReservation = null;
  state.selectedTableAssignments = [];
}

async function saveTableAssignmentSelection() {
  if (!queenReservations.requireAccess()) return;
  const reservation = state.activeTableReservation;
  if (!reservation) {
    closeTableAssignmentPicker();
    return;
  }
  const tableAssignment = state.selectedTableAssignments.join(", ");
  if (await queenReservations.commit("tables", reservation, { tableAssignment })) closeTableAssignmentPicker();
}

function openRemoveConfirm(item) {
  state.pendingRemoveReservation = item;
  removeConfirmDetails.hidden = false;
  removeConfirmDetails.innerHTML = `
    <div class="booking-summary">
      <div class="booking-summary-head">
        <strong>Reservation Details</strong>
        <span>${branchLabel}</span>
      </div>
      <div class="booking-summary-grid">
        <div class="booking-summary-box">
          <span>Date</span>
          <strong>${ReservationUI.escapeHtml(item.date ? formatDisplayDate(item.date) : "-")}</strong>
        </div>
        <div class="booking-summary-box">
          <span>Time</span>
          <strong>${ReservationUI.escapeHtml(item.time || "-")}</strong>
        </div>
        <div class="booking-summary-box">
          <span>Guests</span>
          <strong>${ReservationUI.escapeHtml(item.people || "-")}</strong>
        </div>
        <div class="booking-summary-box">
          <span>Name</span>
          <strong>${ReservationUI.escapeHtml(item.name || "Guest")}</strong>
        </div>
      </div>
    </div>
  `;
  removeConfirmModal.classList.add("is-open");
  removeConfirmModal.setAttribute("aria-hidden", "false");
}

function closeRemoveConfirm() {
  state.pendingRemoveReservation = null;
  removeConfirmDetails.hidden = true;
  removeConfirmDetails.innerHTML = "";
  removeConfirmModal.classList.remove("is-open");
  removeConfirmModal.setAttribute("aria-hidden", "true");
}

async function submitReservationRemoval() {
  const reservation = state.pendingRemoveReservation;
  if (!reservation) {
    closeRemoveConfirm();
    return;
  }
  if (!await queenReservations.commit("remove", reservation)) return;
  closeRemoveConfirm();
  openFeedback("Reservation Removed", "This booking has been moved out of the active list.", {
    ...reservation,
    status: "removed"
  });
}

function renderFeedbackDetails(data) {
  if (!data) {
    feedbackDetails.hidden = true;
    feedbackDetails.innerHTML = "";
    return;
  }

  feedbackDetails.hidden = false;
  feedbackDetails.innerHTML = `
    <div class="booking-summary">
      <div class="booking-summary-head">
        <strong>Reservation Details</strong>
        <span>${branchLabel}</span>
      </div>
      <div class="booking-summary-grid">
        <div class="booking-summary-box">
          <span>Date</span>
          <strong>${ReservationUI.escapeHtml(data.date ? formatDisplayDate(data.date) : "-")}</strong>
        </div>
        <div class="booking-summary-box">
          <span>Time</span>
          <strong>${ReservationUI.escapeHtml(data.time || "-")}</strong>
        </div>
        <div class="booking-summary-box">
          <span>Guests</span>
          <strong>${ReservationUI.escapeHtml(data.people || "-")}</strong>
        </div>
        <div class="booking-summary-box">
          <span>Name</span>
          <strong>${ReservationUI.escapeHtml((data.name || "").trim() || "Guest")}</strong>
        </div>
        <div class="booking-summary-box">
          <span>Phone</span>
          <strong>${ReservationUI.escapeHtml((data.phone || "").trim() || "-")}</strong>
        </div>
        <div class="booking-summary-box">
          <span>Status</span>
          <strong>${data.status === "removed" ? "Removed" : (data.status === "pending" ? "Pending" : "Active")}</strong>
        </div>
      </div>
      <div class="booking-summary-note">${ReservationUI.escapeHtml((data.notes || "").trim() || "No notes.")}</div>
      ${ReservationUI.changeSummary(data)}
      ${data.alertStatus === "pending" ? ReservationUI.messageLink(data) : ""}
    </div>
  `;
}

function getFeedbackMeta(details = null) {
  if (!details) return "";
  const parts = [details.branch || branchLabel, details.time || "", details.name || ""].filter(Boolean);
  return parts.join(" / ");
}

function renderFeedbackQueue() {
  const current = state.feedbackQueue[0];
  if (!current) {
    feedbackStack.innerHTML = "";
    feedbackModal.classList.remove("is-open");
    feedbackModal.setAttribute("aria-hidden", "true");
    feedbackTitle.textContent = "Updated";
    feedbackQueueNote.hidden = true;
    feedbackQueueNote.textContent = "";
    feedbackMessage.hidden = true;
    feedbackMessage.textContent = "";
    renderFeedbackDetails(null);
    closeFeedbackModal.textContent = "Confirm";
    return;
  }

  feedbackTitle.textContent = current.title;
  const remainingCount = state.feedbackQueue.length - 1;
  if (remainingCount > 0) {
    feedbackQueueNote.hidden = false;
    feedbackQueueNote.textContent = `${remainingCount} more waiting`;
  } else {
    feedbackQueueNote.hidden = true;
    feedbackQueueNote.textContent = "";
  }
  if (current.message) {
    feedbackMessage.hidden = false;
    feedbackMessage.textContent = current.message;
  } else {
    feedbackMessage.hidden = true;
    feedbackMessage.textContent = "";
  }
  renderFeedbackDetails(current.details);
  closeFeedbackModal.textContent = remainingCount > 0 ? `Next · ${remainingCount} More` : "Done";
  feedbackStack.innerHTML = state.feedbackQueue
    .slice(1, 3)
    .map((item, index) => {
      const offset = 12 + index * 10;
      const scale = 1 - (index + 1) * 0.035;
      return `
        <div class="feedback-stack-card" style="transform: translateY(${offset}px) scale(${scale}); opacity: ${0.86 - index * 0.18};">
          <div>
            <strong>${ReservationUI.escapeHtml(item.title)}</strong>
            <span>${ReservationUI.escapeHtml(getFeedbackMeta(item.details))}</span>
          </div>
        </div>
      `;
    })
    .reverse()
    .join("");
  feedbackModal.classList.add("is-open");
  feedbackModal.setAttribute("aria-hidden", "false");
}

function openFeedback(title, message = "", details = null, options = {}) {
  state.feedbackQueue.push({
    title,
    message,
    details,
    persistent: false,
    requiresConfirmation: false,
    key: "",
    ...options
  });
  renderFeedbackQueue();
}

async function closeFeedback() {
  if (state.feedbackTransitionLocked || !state.feedbackQueue.length) return;
  const current = state.feedbackQueue[0];
  if (current?.requiresConfirmation && current?.details) {
    await queenReservations.commit("confirm", current.details);
    return;
  }
  state.feedbackTransitionLocked = true;
  state.feedbackQueue.shift();
  window.setTimeout(() => {
    state.feedbackTransitionLocked = false;
    renderFeedbackQueue();
  }, 180);
}

function serializeReservationForm(form) {
  return Object.fromEntries(new FormData(form).entries());
}

function bindFormSubmission(form, extraFields = {}) {
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const payload = {
      ...serializeReservationForm(form),
      ...extraFields
    };
    payload.date = getEffectiveReservationDate(payload.date, payload.time);
    const feedbackPayload = { ...payload };
    if (!await queenReservations.commit("create", null, payload)) return;
    form.reset();
    quickFormFields.dateInput.value = formatInputDate(new Date());
    quickFormFields.timeInput.value = "6:00 PM";
    quickFormFields.timeDisplay.textContent = "6:00 PM";
    quickFormFields.peopleInput.value = "4 guests";
    quickFormFields.peopleDisplay.textContent = "4 guests";
    quickFormFields.peopleCustomInput.classList.remove("is-open");
    quickFormFields.peopleDisplay.style.display = "";
    quickFormFields.nameInput.value = "";
    quickFormFields.phoneInput.value = "";
    quickFormFields.notesInput.value = "";
    quickFormFields.renderDateGrid();
    quickFormFields.renderSummary();
    openFeedback("New Reservation", "", feedbackPayload);
  });
}

function bootstrapAdmin() {
  return Promise.all([
    fetchDiningRequests().catch((error) => {
      window.ehwaReportError?.("dashboard-load", error);
      console.error("Dining request load failed", error);
      state.requestLoadError = true;
      return [];
    }),
    fetchQrSessions().catch((error) => {
      window.ehwaReportError?.("qr-refresh", error);
      console.error("QR session load failed", error);
      state.qrSessionLoadError = true;
      return [];
    }),
    fetchDiningTableLayouts().catch((error) => {
      window.ehwaReportError?.("table-load", error);
      console.error("Table layout load failed", error);
      state.tableLayoutLoadError = true;
      return [];
    }),
    fetchDiningAdminSnapshot().catch((error) => {
      window.ehwaReportError?.("dashboard-load", error);
      console.error("Party architecture load failed", error);
      state.partyArchitectureAvailable = false;
      state.partyQrPoolAvailable = false;
      state.partyLoadError = true;
      return normalizeDiningPartySnapshot();
    })
  ])
    .then(([diningRequests, qrSessions, tableLayouts, partySnapshot]) => {
      state.diningRequests = diningRequests;
      state.qrSessions = qrSessions;
      state.tableLayouts = new Map(tableLayouts.map((layout) => [layout.zone, layout]));
      state.partySnapshot = partySnapshot;
      state.partyQrPoolAvailable = partySnapshot.qrPoolAvailable;
      if (!state.partyLoadError) state.partyArchitectureAvailable = true;
      if (!state.requestLoadError) state.requestsLoadedAt = new Date().toISOString();
      renderDiningRequests();
      const requestedGuestCode = String(
        new URLSearchParams(window.location.search).get("guest") || ""
      ).trim().toUpperCase();
      if (/^[A-Z2-9]{4,6}$/.test(requestedGuestCode)) {
        if (!matchesDiningLocation(new URLSearchParams(window.location.search))) {
          window.alert(`This bill is for another location. Check the QR and open the correct register.`);
          return;
        }
        const searchInput = document.getElementById("guestCodeSearch");
        if (searchInput) searchInput.value = requestedGuestCode;
        document.querySelector('[data-queen-tab="online"]')?.click();
        lookupDiningGuestBill(requestedGuestCode);
      }
    })
    .catch((error) => {
      console.error(error);
      window.ehwaReportError?.("dashboard-load", error);
    });
}

const reservationStatus = document.getElementById("reservationSyncStatus");
const reservationTime = document.getElementById("reservationSyncTime");
const reservationClock = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Toronto", hourCycle: "h23",
  month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit"
});
let reservationReading = false;
let reservationStaleTimer;

function showReservationStatus(message, kind = "warning") {
  clearTimeout(reservationStaleTimer);
  if (reservationStatus.textContent !== message) reservationStatus.textContent = message;
  reservationStatus.dataset.state = kind;
  document.getElementById("reservationSyncWarning").hidden = kind !== "warning";
}

function markReservationsSynced() {
  // A successful revision check also confirms that the displayed list is current.
  const checked = new Date();
  reservationTime.dateTime = checked.toISOString();
  reservationTime.textContent = reservationClock.format(checked).replace(",", "");
  showReservationStatus("연결됨", "ok");
  const staleAfter = (queenReservations.live() ? ReservationAPI.safetyCheckMs : RESERVATION_REFRESH_MS)
    + 2 * RESERVATION_REFRESH_MS;
  reservationStaleTimer = setTimeout(() => showReservationStatus("동기화 지연"), staleAfter);
}

async function performAutoRefresh() {
  if (document.hidden || staffLocked) return;
  if (!queenReservations.token()) return showReservationStatus("로그인 필요");
  if (!navigator.onLine) return showReservationStatus("오프라인");
  if (reservationReading || queenReservations.isSaving()) return;
  reservationReading = true;
  const readingTrash = state.trashMode;
  try {
    const reservations = await queenReservations.fetchRows();
    if (!queenReservations.token()) return showReservationStatus("로그인 필요");
    if (!navigator.onLine) return showReservationStatus("오프라인");
    if (queenReservations.isSaving()) return;
    // Keep a press on a message link intact when polling returns the cached rows.
    if (reservations !== state.reservations) {
      syncReservations(reservations, { detectNew: true });
      syncPendingFeedbackQueue(reservations);
    }
    markReservationsSynced();
    void queenReservations.expire();
  } catch (error) {
    if (error.denied || staffLocked) return showReservationStatus("로그인 필요");
    showReservationStatus(navigator.onLine ? "동기화 실패 · 재시도 중" : "오프라인");
    window.ehwaReportError?.("dashboard-load", error);
    console.error("Auto refresh failed", error);
  } finally {
    reservationReading = false;
    if (!readingTrash && state.trashMode && !queenReservations.hasHistory()) void performAutoRefresh();
  }
}

document.getElementById("todayHeading").textContent = new Intl.DateTimeFormat("en-CA", {
  weekday: "long",
  month: "long",
  day: "numeric",
  year: "numeric"
}).format(new Date());

const todayInput = formatInputDate(new Date());
state.selectedDate = todayInput;
quickFormFields.dateInput.value = todayInput;
quickFormFields.renderDateGrid();
quickFormFields.renderSummary();

bindFormSubmission(document.getElementById("quickAddForm"));

const quickAddPanel = document.getElementById("quickAddPanel");
const toggleQuickAdd = document.getElementById("toggleQuickAdd");
toggleQuickAdd.addEventListener("click", () => {
  const collapsed = quickAddPanel.classList.toggle("is-collapsed");
  toggleQuickAdd.querySelector("span").textContent = collapsed ? "Show Form" : "Hide Form";
  toggleQuickAdd.setAttribute("aria-expanded", String(!collapsed));
});

closeTableAssignmentModal.addEventListener("click", closeTableAssignmentPicker);
cancelTableAssignment.addEventListener("click", closeTableAssignmentPicker);
clearTableAssignment.addEventListener("click", () => {
  state.selectedTableAssignments = [];
  renderTableAssignmentOptions();
});
saveTableAssignment.addEventListener("click", saveTableAssignmentSelection);
tableAssignmentModal.addEventListener("click", (event) => {
  if (event.target === tableAssignmentModal) closeTableAssignmentPicker();
});
confirmRemoveReservation.addEventListener("click", submitReservationRemoval);
dismissRemoveReservation.addEventListener("click", closeRemoveConfirm);
removeConfirmModal.addEventListener("click", (event) => {
  if (event.target === removeConfirmModal) closeRemoveConfirm();
});
closeFeedbackModal.addEventListener("click", closeFeedback);
feedbackModal.addEventListener("click", (event) => {
  if (event.target === feedbackModal) closeFeedback();
});

document.addEventListener("click", (event) => {
  const dateButton = event.target.closest("[data-date]");
  if (dateButton) {
    state.selectedDate = dateButton.dataset.date || "";
    state.trashMode = false;
    renderReservations();
    return;
  }
});

document.getElementById("trashToggle").addEventListener("click", () => {
  state.trashMode = !state.trashMode;
  renderReservations();
  if (state.trashMode) void performAutoRefresh();
});

const queenReservations = bindQueenReservations({
  state, branch: branchLabel.toLowerCase(), refresh: performAutoRefresh,
  staffToken: () => staffLocked ? null : staffSession?.access_token,
  renewToken: renewStaffToken,
  onDenied: lockStaffDashboard,
  reset() {
    state.feedbackQueue = [];
    syncReservations([]);
    syncPendingFeedbackQueue([]);
    state.reservationsLoaded = false;
    renderReservations();
    reservationTime.removeAttribute("datetime");
    reservationTime.textContent = "—";
    showReservationStatus("로그인 필요");
    document.getElementById("reservationEditor").close();
    closeTableAssignmentPicker();
    closeRemoveConfirm();
  },
  sync(rows) {
    syncReservations(rows);
    syncPendingFeedbackQueue(rows);
    markReservationsSynced();
  },
  selectDate(item) {
    const date = getReservationServiceDateValue(item);
    state.selectedDate = getFilterDates().includes(date) ? date : "";
  },
  editTable: openTableAssignmentModal,
  remove: openRemoveConfirm,
  pending: () => syncPendingFeedbackQueue(state.reservations)
});

document.getElementById("requestFilterRow").addEventListener("click", (event) => {
  const button = event.target.closest("[data-request-filter]");
  if (!button) return;
  state.selectedRequestQrNumber = null;
  state.selectedRequestTableCode = null;
  state.requestFilter = button.dataset.requestFilter || "active";
  renderDiningRequests();
});

document.getElementById("clearRequestQrFilter").addEventListener("click", () => {
  state.selectedRequestQrNumber = null;
  state.selectedRequestTableCode = null;
  state.requestFilter = "active";
  renderDiningRequests();
});

document.getElementById("orderHistoryDate").addEventListener("change", (event) => {
  state.orderHistoryDate = event.currentTarget.value || state.businessDate;
  renderPastOrderHistory();
});

document.getElementById("servedOrderHistoryDate").addEventListener("change", (event) => {
  state.servedOrderHistoryDate = event.currentTarget.value || state.businessDate;
  renderServedOrderHistory();
});

document.getElementById("orderHistoryTable").addEventListener("change", (event) => {
  state.orderHistoryTableCode = String(event.currentTarget.value || "").trim();
  renderPastOrderHistory();
});

document.getElementById("tableMapTabs").addEventListener("click", (event) => {
  const button = event.target.closest("[data-table-map-zone]");
  if (!button) return;
  const nextZone = button.dataset.tableMapZone || "overview";
  if (!["overview", "list", ...TABLE_MAP_ZONE_ORDER].includes(nextZone)) return;
  state.activeTableMapZone = nextZone;
  state.selectedMapTableCode = null;
  renderTableMap();
});

const tableMapGridElement = document.getElementById("tableMapGrid");

tableMapGridElement.addEventListener("click", (event) => {
  const backToOverviewButton = event.target.closest("[data-map-back-overview]");
  if (backToOverviewButton) {
    state.activeTableMapZone = "overview";
    state.selectedMapTableCode = null;
    renderTableMap();
    document.querySelector('[data-table-map-zone="overview"]')?.focus();
    return;
  }
  const previewZoneButton = event.target.closest("[data-map-preview-zone]");
  if (previewZoneButton) {
    const nextZone = previewZoneButton.dataset.mapPreviewZone;
    if (TABLE_MAP_ZONE_ORDER.includes(nextZone)) {
      state.activeTableMapZone = nextZone;
      state.selectedMapTableCode = null;
      renderTableMap();
    }
    return;
  }
  const historyButton = event.target.closest("[data-table-history]");
  if (historyButton) {
    openTableOrderHistoryModal(historyButton.dataset.tableHistory, { detailMode: true });
    return;
  }

  const closePartyButton = event.target.closest("[data-close-party]");
  if (closePartyButton) {
    const partyId = Number(closePartyButton.dataset.closeParty);
    openPartyCheckout(partyId);
    return;
  }

  const endButton = event.target.closest("[data-end-qr-session]");
  if (endButton) {
    const qrNumber = Number(endButton.dataset.endQrSession);
    const tableCode = endButton.dataset.tableCode || "-";
    const shouldEnd = window.confirm(
      `Confirm payment for Table ${tableCode} and end this session? QR ${String(qrNumber).padStart(2, "0")} will turn off and any open requests will close.`
    );
    if (shouldEnd) endQrSession(qrNumber);
    return;
  }

  const mapTableButton = event.target.closest("[data-map-table-code]");
  if (!mapTableButton) return;
  const tableCode = mapTableButton.dataset.mapTableCode || null;
  if (tableCode && isTableAvailableForPartySelection(tableCode)) {
    selectTableForQrAssignment(tableCode);
    return;
  }
  const tableRecord = getDiningTableRecord(tableCode);
  const activeParty = tableRecord?.current_party_id ? getDiningParty(tableRecord.current_party_id) : null;
  const activePartyQrs = getDiningTableQrs(tableRecord || tableCode);
  const activeSession = getActiveTableSession(tableCode);
  state.selectedMapTableCode = tableCode;
  renderTableMap();
  if (activeParty || activePartyQrs.length || activeSession) {
    openTableOrderHistoryModal(tableCode);
  }
});

const runGuestCodeSearch = () => {
  const input = document.getElementById("guestCodeSearch");
  const code = String(input?.value || "").trim().toUpperCase();
  if (input) input.value = code;
  lookupDiningGuestBill(code);
};
document.getElementById("guestCodeSearchBtn")?.addEventListener("click", runGuestCodeSearch);
document.getElementById("guestCodeSearch")?.addEventListener("keydown", (event) => {
  if (event.key !== "Enter") return;
  event.preventDefault();
  runGuestCodeSearch();
});

document.getElementById("guestLookupResult").addEventListener("click", (event) => {
  const paymentButton = event.target.closest("[data-record-selected-payment]");
  if (paymentButton) {
    recordSelectedGuestPayment();
    return;
  }
  const paidButton = event.target.closest("[data-mark-guest-paid]");
  if (!paidButton) return;
  const guestCode = paidButton.dataset.markGuestPaid;
  if (window.confirm(`Complete checkout for Guest ${guestCode}? The payment ledger must already be fully allocated.`)) {
    markDiningGuestPaid(guestCode);
  }
});
document.getElementById("closeGuestLookupModal").addEventListener("click", closeGuestLookupModal);
document.getElementById("dismissGuestLookup").addEventListener("click", closeGuestLookupModal);
document.getElementById("guestLookupModal").addEventListener("click", (event) => {
  if (event.target === event.currentTarget) closeGuestLookupModal();
});

document.getElementById("cancelPartyTableSelection").addEventListener("click", () => {
  state.selectedPartyTableCodes = new Set();
  state.selectedMapTableCode = null;
  state.partyActionError = "";
  renderTableMap();
});
document.getElementById("openPartyQrAssignment").addEventListener("click", openQrAssignmentModal);

document.getElementById("qrAssignmentOptions").addEventListener("click", (event) => {
  const button = event.target.closest("[data-select-party-qr]");
  if (!button) return;
  toggleQrAssignmentNumber(Number(button.dataset.selectPartyQr));
});
document.getElementById("confirmQrAssignment").addEventListener("click", () => {
  savePartySetup(
    [...state.qrAssignmentTableCodes],
    [...state.qrAssignmentSelectedNumbers]
  );
});

document.getElementById("closeQrAssignmentModal").addEventListener("click", closeQrAssignmentModal);
document.getElementById("cancelQrAssignment").addEventListener("click", closeQrAssignmentModal);
document.getElementById("qrAssignmentModal").addEventListener("click", (event) => {
  if (event.target === event.currentTarget) closeQrAssignmentModal();
});

document.getElementById("closeTableOrderHistoryModal").addEventListener("click", closeTableOrderHistoryModal);
document.getElementById("dismissTableOrderHistory").addEventListener("click", closeTableOrderHistoryModal);
document.getElementById("endTableSessionFromHistory").addEventListener("click", endSelectedTableSession);
document.getElementById("toggleTableOrderHistoryDetails").addEventListener("click", () => {
  state.tableOrderHistoryDetailMode = !state.tableOrderHistoryDetailMode;
  renderTableOrderHistoryModal();
  if (state.tableOrderHistoryDetailMode && state.tableOrderHistoryPartyId) {
    loadDiningPartyAudit(state.tableOrderHistoryPartyId);
  }
});
document.getElementById("tableManualOrderPanel").addEventListener("input", (event) => {
  if (event.target.id === "staffManualMenuSearch") {
    state.staffMenuQuery = event.target.value;
    refreshStaffMenuSearchResults();
  } else if (event.target.id === "staffManualNote") {
    state.staffManualNote = event.target.value;
  }
});
document.getElementById("tableManualOrderPanel").addEventListener("click", (event) => {
  if (event.target.closest("[data-open-staff-order]")) {
    state.staffManualOrderOpen = true;
    renderTableOrderHistoryModal();
    window.setTimeout(() => document.getElementById("staffManualMenuSearch")?.focus(), 0);
    return;
  }
  if (event.target.closest("[data-close-staff-order]")) {
    state.staffManualOrderOpen = false;
    renderTableOrderHistoryModal();
    return;
  }
  const categoryButton = event.target.closest("[data-staff-menu-category]");
  if (categoryButton) {
    state.staffMenuCategory = categoryButton.dataset.staffMenuCategory || "All";
    renderTableOrderHistoryModal();
    return;
  }
  const incrementButton = event.target.closest("[data-staff-menu-increment]");
  const decrementButton = event.target.closest("[data-staff-menu-decrement]");
  if (incrementButton || decrementButton) {
    const menuId = String((incrementButton || decrementButton).dataset.staffMenuIncrement
      || (incrementButton || decrementButton).dataset.staffMenuDecrement || "");
    const currentQuantity = Math.max(0, Number(state.staffManualCart[menuId] || 0));
    const nextQuantity = incrementButton
      ? Math.min(50, currentQuantity + 1)
      : Math.max(0, currentQuantity - 1);
    if (nextQuantity) state.staffManualCart[menuId] = nextQuantity;
    else delete state.staffManualCart[menuId];
    renderTableOrderHistoryModal();
    return;
  }
  if (event.target.closest("[data-clear-staff-order]")) {
    state.staffManualCart = {};
    renderTableOrderHistoryModal();
    return;
  }
  if (event.target.closest("[data-submit-staff-order]")) submitDiningStaffOrder();
});
document.getElementById("tableOrderLedgerPanel").addEventListener("click", (event) => {
  const paymentButton = event.target.closest("[data-record-party-payment]");
  if (paymentButton) {
    recordSelectedPartyPayment();
    return;
  }
  const cancelButton = event.target.closest("[data-cancel-order-item]");
  if (cancelButton) {
    const itemId = cancelButton.dataset.cancelOrderItem;
    const reasonInput = document.querySelector(`[data-adjust-reason-input="${CSS.escape(itemId)}"]`);
    adjustDiningOrderItem(itemId, 0, reasonInput?.value);
    return;
  }
  const adjustButton = event.target.closest("[data-adjust-order-item]");
  if (!adjustButton) return;
  const itemId = adjustButton.dataset.adjustOrderItem;
  const input = document.querySelector(`[data-adjust-quantity-input="${CSS.escape(itemId)}"]`);
  const reasonInput = document.querySelector(`[data-adjust-reason-input="${CSS.escape(itemId)}"]`);
  adjustDiningOrderItem(itemId, input?.value, reasonInput?.value);
});
document.getElementById("tableOrderGuestSplits").addEventListener("click", (event) => {
  const paidButton = event.target.closest("[data-mark-guest-paid]");
  if (!paidButton) return;
  const guestCode = paidButton.dataset.markGuestPaid;
  if (window.confirm(`Mark Guest ${guestCode} as PAID?`)) {
    markDiningGuestPaid(guestCode);
  }
});
document.getElementById("tableOrderHistoryModal").addEventListener("click", (event) => {
  if (event.target === event.currentTarget) closeTableOrderHistoryModal();
});

document.getElementById("refreshRequestsBtn").addEventListener("click", () => {
  refreshDiningRequests({ manual: true });
});

document.getElementById("requestQueue").addEventListener("click", (event) => {
  const button = event.target.closest("[data-request-id][data-request-status]");
  if (!button) return;
  updateDiningRequestStatus(button.dataset.requestId, button.dataset.requestStatus);
});

document.getElementById("shiftStartGate").addEventListener("click", async (event) => {
  const gate = event.currentTarget;
  const message = document.getElementById("shiftStartMessage");
  gate.disabled = true;
  if (message) message.textContent = "Enabling order and reservation alerts…";

  const enabled = await enableOrderAlarm();
  if (enabled) {
    gate.hidden = true;
    gate.disabled = false;
    startOrderAlarm();
    return;
  }

  gate.disabled = false;
  if (message) {
    message.textContent = state.orderAlarmUnsupported
      ? "Sound is not supported on this device"
      : "Could not enable sound — tap to try again";
  }
});
const openRequestQueue = () => {
  state.requestFilter = "active";
  document.querySelector('[data-queen-tab="online"]')?.click();
  renderDiningRequests();
  window.setTimeout(() => {
    document.getElementById("requestQueue")?.scrollIntoView({ behavior: "smooth", block: "start" });
  }, 80);
};
const openReservationQueue = () => {
  document.querySelector('[data-queen-tab="reservation"]')?.click();
  window.setTimeout(() => {
    document.getElementById("reservationList")?.scrollIntoView({ behavior: "smooth", block: "start" });
  }, 80);
};
const openCurrentAlertDestination = () => {
  if (getPendingReservations().length) {
    openReservationQueue();
    return;
  }
  openRequestQueue();
};
document.getElementById("orderAlertReviewBtn").addEventListener("click", openCurrentAlertDestination);
document.getElementById("fullscreenOrderAlert").addEventListener("click", () => {
  const alarmReady = enableOrderAlarm();
  getUnconfirmedDiningRequests().forEach((request) => {
    state.dismissedFullscreenRequestIds.add(request.id);
  });
  getPendingReservations().forEach((reservation) => {
    state.dismissedFullscreenReservationKeys.add(getAlertQueueKey(reservation));
  });
  syncUnconfirmedRequestAlert();
  openCurrentAlertDestination();
  alarmReady.then((enabled) => {
    if (enabled) startOrderAlarm();
  });
});

window.addEventListener("beforeunload", stopOrderAlarm);

sheetClose.addEventListener("click", closeSheet);
sheet.addEventListener("click", (event) => {
  if (event.target === sheet) closeSheet();
});

calendarPrev.addEventListener("click", () => {
  state.calendarCursor = new Date(state.calendarCursor.getFullYear(), state.calendarCursor.getMonth() - 1, 1);
  renderCalendar();
});

calendarNext.addEventListener("click", () => {
  state.calendarCursor = new Date(state.calendarCursor.getFullYear(), state.calendarCursor.getMonth() + 1, 1);
  renderCalendar();
});

document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    if (document.getElementById("tableOrderHistoryModal")?.classList.contains("is-open")) {
      closeTableOrderHistoryModal();
    } else if (document.getElementById("guestLookupModal")?.classList.contains("is-open")) {
      closeGuestLookupModal();
    } else if (document.getElementById("qrAssignmentModal")?.classList.contains("is-open")) {
      closeQrAssignmentModal();
    } else if (sheet.classList.contains("is-open")) {
      closeSheet();
    } else if (removeConfirmModal.classList.contains("is-open")) {
      closeRemoveConfirm();
    } else if (feedbackModal.classList.contains("is-open")) {
      closeFeedback();
    }
  }
});

window.addEventListener("offline", () => {
  if (staffAppStarted) showReservationStatus("오프라인");
});
window.addEventListener("online", () => {
  if (!staffAppStarted) return;
  showReservationStatus("재연결 중", "checking");
  void performAutoRefresh();
});
document.addEventListener("visibilitychange", () => {
  if (document.hidden) return;
  if (!staffAppStarted) return;
  performAutoRefresh();
  queueDiningReconciliation();
});
window.addEventListener("beforeunload", () => {
  window.clearInterval(state.reservationRefreshHandle);
  stopDiningRealtime();
});

syncUnconfirmedRequestAlert();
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
    status.textContent = "";
    await startAuthorizedAdmin();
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
initializeStaffAuth();

(() => {
  const tabs = Array.from(document.querySelectorAll("[data-queen-tab]"));
  const views = Array.from(document.querySelectorAll(".app-view[data-view]"));
  const viewIds = new Set(views.map((view) => view.dataset.view));

  function setQueenView(viewId, { syncHash = true } = {}) {
    if (!viewIds.has(viewId)) return;

    tabs.forEach((tab) => {
      const isActive = tab.dataset.queenTab === viewId;
      tab.classList.toggle("is-active", isActive);
      tab.setAttribute("aria-pressed", isActive ? "true" : "false");
    });

    views.forEach((view) => {
      view.classList.toggle("is-active", view.dataset.view === viewId);
    });

    if (syncHash) {
      history.replaceState(null, "", viewId === "online" ? location.pathname : `#${viewId}`);
    }
  }

  tabs.forEach((tab) => {
    tab.addEventListener("click", () => setQueenView(tab.dataset.queenTab));
  });

  const initialView = location.hash.replace("#", "") || "online";
  setQueenView(viewIds.has(initialView) ? initialView : "online", { syncHash: false });

  window.addEventListener("hashchange", () => {
    const nextView = location.hash.replace("#", "") || "online";
    setQueenView(viewIds.has(nextView) ? nextView : "online", { syncHash: false });
  });
})();
