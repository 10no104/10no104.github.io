const branchLabel = QR_STORE_LABEL;

const DINING_REQUESTS_TABLE = "dining_requests";
const DINING_QR_SESSIONS_TABLE = "dining_qr_sessions";
const DINING_TABLE_LAYOUTS_TABLE = "dining_table_layouts";
const TABLE_MAP_ZONE_ORDER = QR_STORE === "downtown" ? ["first", "second"] : ["first"];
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
const STAFF_MENU_CHECK_MS = 60000;
const DINING_REALTIME_DEBOUNCE_MS = 350;
const DINING_RECOVERY_MS = 8000;
const DINING_SAFETY_REFRESH_MS = 5 * 60 * 1000;
const ORDER_ALARM_REPEAT_MS = 2200;
const DEFAULT_DOCUMENT_TITLE = document.title;
let orderAlarmAudioContext = null;
let resumingOrderAlarm = null;
let orderAlarmIntervalHandle = null;
let staffSupabaseClient = null;
let staffSession = null;
let staffAppStarted = false;
let staffLocked = false;

function getStaffSupabaseClient() {
  if (staffSupabaseClient) return staffSupabaseClient;
  staffSupabaseClient = createDiningStaffClient();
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
  state.staffOrderDrafts.clear();
  setOrderEditMode(false);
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

let renewingStaffSession = null;

async function renewStaffToken() {
  if (staffLocked) return null;
  // Dashboard reads and floor refreshes can resume together after the tablet sleeps.
  // Let the auth client rotate its refresh token once for all pending reads.
  if (!renewingStaffSession) {
    renewingStaffSession = getStaffSupabaseClient().auth.refreshSession()
      .finally(() => { renewingStaffSession = null; });
  }
  const { data, error } = await renewingStaffSession;
  if (staffLocked) return null;
  if (error) {
    if ([400, 401, 403].includes(error.status)) return null;
    throw error;
  }
  staffSession = data.session;
  return staffSession?.access_token;
}

// Read the persisted session before using a token from a suspended tab. A
// fresh access token still has to pass the server's staff PIN/branch checks.
async function currentStaffToken() {
  if (staffLocked) throw new Error("Session changed");
  const { data, error } = await getStaffSupabaseClient().auth.getSession();
  if (error) {
    if ([400, 401, 403].includes(error.status)) lockStaffDashboard();
    throw error;
  }
  if (staffLocked) throw new Error("Session changed");
  staffSession = data.session;
  let token = staffSession?.access_token;
  if (token && staffSession.expires_at * 1000 <= Date.now() + 30000) token = await renewStaffToken();
  if (!token || staffLocked) {
    lockStaffDashboard();
    throw new Error("Session changed");
  }
  return token;
}

async function signOutStaffSession() {
  await endDiningStaffSession(getStaffSupabaseClient());
  staffSession = null;
}

async function signInWithStaffPin(pin) {
  staffSession = await loginDiningStaff(getStaffSupabaseClient(), pin, "Queen");
  return staffSession;
}

async function requireStaffSession() {
  const token = await currentStaffToken();
  const session = staffSession;
  if (staffLocked || session?.access_token !== token) throw new Error("Session changed");
  const permitted = await verifyDiningAdmin(session);
  if (staffLocked || staffSession?.access_token !== token) throw new Error("Session changed");
  if (!permitted) {
    lockStaffDashboard();
    throw new Error("Session changed");
  }
  return session;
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
      void offerBusinessDayOpening();
      if (!queenReservations.canSkipPoll()) void performAutoRefresh();
      // The open ticket board, order editor and notes share the revision check.
      if (canRefreshDining() && (state.staffManualOrderOpen
          || queenMenuNotes.visible() || document.querySelector('[data-view="online"].is-active'))) {
        void loadDiningStaffMenu();
      }
    },
    RESERVATION_REFRESH_MS
  );
  await refreshBusinessDay();
  if (staffLocked) return;
  await bootstrapAdmin();
  if (staffLocked) return;
  floorReady = true;
  void offerBusinessDayOpening();
  // Manual orders may carry only a menu id. Use the branch menu for their colors.
  void loadDiningStaffMenu();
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
  diningRecoveryHandle: null,
  diningRetryChanges: null,
  diningRealtimeClient: null,
  diningRealtimeChannel: null,
  diningRealtimeStatus: "CONNECTING",
  orderVerifiedAt: 0,
  diningRealtimeRefreshTimer: null,
  diningRealtimeFlushInFlight: false,
  diningRealtimePendingRequestChanges: new Map(),
  diningRealtimePendingQrSessionIds: new Set(),
  diningRealtimePendingLayoutZones: new Set(),
  diningRealtimeNeedsRequestReconcile: false,
  diningRealtimeNeedsSessionRefresh: false,
  diningRealtimeNeedsLayoutRefresh: false,
  diningRealtimeNeedsPartyRefresh: false,
  diningRealtimeNeedsDayRefresh: false,
  diningRealtimeBalancePartyId: null,
  diningRefreshInFlight: false,
  diningRefreshPending: false,
  diningRefreshPendingManual: false,
  feedbackQueue: [],
  feedbackTransitionLocked: false,
  tableOptions: [],
  activeTableMapZone: QR_STORE === "uptown" ? "first" : "overview",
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
  sizeSaving: false,
  selectedPartyTableCodes: new Set(),
  guestLookupBusy: false,
  guestLookupBill: null,
  paymentSaving: false,
  businessDate: getBusinessDateValue(),
  businessDay: null,
  activeTableReservation: null,
  selectedTableAssignments: [],
  pendingRemoveReservation: null,
  diningRequests: [],
  boardIndex: null,
  boardDate: "",
  requestsLoadedAt: null,
  requestLoadError: false,
  requestActionError: "",
  orderHistoryDate: getBusinessDateValue(),
  orderHistoryTableCode: "",
  pastOrderArchive: null,
  servedOrderHistoryDate: getBusinessDateValue(),
  servedOrderArchive: null,
  completedLimit: 12,
  qrSessions: [],
  qrSessionLoadError: false,
  qrSessionActionError: "",
  qrSessionUpdatingNumbers: new Set(),
  tableOrderHistoryTableCode: null,
  tableSplit: null,
  uncheckedPaymentItems: new Set(),
  tableOrderHistoryPartyId: null,
  tableOrderHistoryPartyTableCodes: [],
  tableOrderBalance: null,
  tableOrderBalanceBusy: false,
  deferredPaymentRefreshPartyId: null,
  billChangedDuringCheck: false,
  staffMenuItems: [],
  soldOutMenuIds: new Set(),
  menuLanguage: "en",
  menuCategories: new Map(),
  staffMenuLoaded: false,
  staffMenuRevision: "",
  staffMenuCheckedAt: 0,
  staffMenuBusy: false,
  staffMenuError: "",
  staffManualOrderOpen: false,
  staffMenuQuery: "",
  staffMenuCategory: "All",
  staffManualCart: {},
  staffItemNotes: {},
  staffManualNote: "",
  staffOrderAttempt: null,
  staffOrderDrafts: new Map(),
  staffManualOrderSaving: false,
  submittedOrderId: null,
  adjustmentSavingIds: new Set(),
  partyPaymentSaving: false,
  tableView: "summary",
  tableMove: null,
  tableMoveSaving: false,
  staffCartOpen: false,
  tableSessionEnding: false,
  orderSoundEnabled: true,
  orderAlarmUnlocked: false,
  orderAlarmUnsupported: false,
  dismissedFullscreenRequestIds: new Set(),
  dismissedFullscreenReservationKeys: new Set(),
  orderEditMode: false,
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
    id: row.id,
    branch: row.branch,
    zone: row.zone,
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
      expected_guest_count: Number(party.expected_guest_count) || 1,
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

function getDiningPartyToneClass(partyId, requests) {
  const group = getDiningPartyTables(partyId, { activeOnly: true }).length > 1;
  const noOrders = requests && !requests.some(request => request.kind === "order"
    && request.status !== "canceled" && (getServiceItems(request).length || request.item_count > 0));
  return [group ? "is-group" : "is-single", noOrders ? "is-no-orders" : ""].filter(Boolean).join(" ");
}

const requestCurrency = new Intl.NumberFormat("en-CA", { style: "currency", currency: "CAD" });
function formatRequestMoney(value) {
  return requestCurrency.format(Number(value || 0));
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

function renderOrderItemCustomizations(customizations = [], note = "") {
  const options = (Array.isArray(customizations) ? customizations : [])
    .map((option) => ({
      kind: getOrderCustomizationKind(option),
      label: stripOrderEmoji(option.label || "")
    }))
    .filter((option) => option.label);
  const text = String(note || "").trim();
  const memo = text ? `<small class="order-item-note">${escapeHtml(text)}</small>` : "";
  if (!options.length) return memo;
  return `
    <div class="order-customization-list" aria-label="Menu customizations">
      ${options.map((option) => `
        <div class="order-customization-line is-${option.kind}">
          <strong>${option.kind === "removed" ? "Remove" : "Add"}</strong>
          <span>${escapeHtml(option.label)}</span>
        </div>
      `).join("")}
    </div>${memo}
  `;
}

function formatRequestClock(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "Time unavailable";
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Toronto",
    hour: "numeric",
    minute: "2-digit"
  }).format(date);
}

function findOrderHistoryQrSession(request, sessions = state.qrSessions) {
  const directSessionId = Number(request.qr_session_id) || null;
  if (directSessionId) {
    const directSession = sessions.find((session) => session.id === directSessionId);
    if (directSession) return directSession;
  }

  const requestTime = new Date(request.created_at || 0).getTime();
  if (!Number.isFinite(requestTime)) return null;
  const tableCode = String(request.table_code || "").trim().toLowerCase();
  const qrNumber = Number(request.qr_number) || null;
  return sessions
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
        const quantity = Number(item.quantity || 0);
        if (quantity <= 0 || item.status === "canceled") return;
        const name = queenMenuName(item);
        const customizations = Array.isArray(item.customizations) ? item.customizations : [];
        const customizationKey = formatOrderItemCustomizations(customizations);
        const menuType = orderItemType(item);
        const unitPrice = Number(item.unitPrice || 0);
        const rawLineTotal = Number(item.lineTotal);
        const lineTotal = Number.isFinite(rawLineTotal) ? rawLineTotal : unitPrice * quantity;
        const tableCode = request.table_code || "";
        const key = JSON.stringify([tableCode, item.menuId, item.nameEn, item.nameKo, customizationKey, menuType, unitPrice, item.note || ""]);
        const saved = lines.get(key) || { name, tableCode, customizations, note: item.note, menuType, quantity: 0, total: 0 };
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

// Fetch only missing tickets for the selected business day. Keep the archive
// separate so old requests cannot displace active orders or trigger alerts.
async function loadPastOrderArchive({ completed = false } = {}) {
  const dateKey = completed ? "servedOrderHistoryDate" : "orderHistoryDate";
  const archiveKey = completed ? "servedOrderArchive" : "pastOrderArchive";
  const render = completed ? renderServedOrderHistory : renderPastOrderHistory;
  const date = state[dateKey];
  // The live index covers today's and yesterday's Toronto business dates.
  // Past orders still needs the separate visit opening and closing times.
  if (completed && state.boardDate && [0, 86400000].includes(Date.parse(state.boardDate) - Date.parse(date))) {
    state.servedOrderArchive = null;
    return render();
  }
  const archive = state[archiveKey] = { date, loading: true, rows: [], sessions: [] };
  render();
  const outdated = () => staffLocked || archive !== state[archiveKey] || state[dateKey] !== date;
  try {
    const index = await fetchQueenBoardIndex(date);
    if (outdated()) return;
    const visits = index === null ? await callQueenDiningRpc("get_queen_past_order_index", {
      p_branch: branchLabel.toLowerCase(), p_business_date: date
    }) : index.requests.filter(visit => completed
      ? ["completed", "served"].includes(visit.status) : !visit.active);
    if (outdated()) return;
    const orders = new Map(state.diningRequests.map(request => [request.id, request]));
    const missing = [];
    for (const visit of visits) {
      const id = Number(visit.id);
      if (visit.updated_at && orders.get(id)?.updated_at !== visit.updated_at) orders.delete(id);
      if (!orders.has(id)) missing.push(id);
    }
    for (let i = 0; i < missing.length; i += 500) {
      const ids = missing.slice(i, i + 500);
      const requests = await fetchDiningRequests({ ids });
      if (outdated()) return;
      for (const request of requests) orders.set(request.id, request);
    }
    archive.rows = visits.map(visit => {
      const request = orders.get(Number(visit.id));
      if (request?.kind !== "order" || request.party_id !== (Number(visit.party_id) || null)
          || (request.business_date || visit.business_date) !== date) {
        throw new Error("Incomplete history");
      }
      return { ...request, business_date: date, qr_session_id: visit.qr_session_id ?? request.qr_session_id, visit };
    });
    archive.sessions = index?.sessions || [];
  } catch {
    archive.unavailable = true;
  }
  archive.loading = false;
  if (!outdated()) render();
}

function pastOrderRequests() {
  const archive = state.pastOrderArchive;
  if (archive?.date !== state.orderHistoryDate || !archive.rows.length) return state.diningRequests;
  const archived = new Set(archive.rows.map(request => request.id));
  return [...archive.rows, ...state.diningRequests.filter(request => !archived.has(request.id))];
}

function getPastOrderHistorySessions() {
  const groupedSessions = new Map();
  const archive = state.pastOrderArchive;
  const sessions = archive?.date === state.orderHistoryDate
    ? [...state.qrSessions, ...archive.sessions] : state.qrSessions;

  pastOrderRequests().forEach((request) => {
    if (request.kind !== "order") return;
    const partyId = Number(request.party_id) || null;
    const qrSession = partyId
      ? sessions.find(session => session.id === request.qr_session_id)
      : findOrderHistoryQrSession(request, sessions);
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
      const visit = group.requests[0]?.visit;
      const isActive = activeParty?.status === "ACTIVE"
        || ((!visit || !group.partyId) && qrSessions.some((session) => session.status === "active"));
      const openedAt = visit?.opened_at || (sessionStartTimes.length ? new Date(Math.min(...sessionStartTimes)).toISOString() : null);
      const closedAt = visit?.closed_at || (sessionEndTimes.length ? new Date(Math.max(...sessionEndTimes)).toISOString() : null);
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
      ...pastOrderRequests().map((request) => request.table_code)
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
  const archive = state.pastOrderArchive?.date === state.orderHistoryDate ? state.pastOrderArchive : null;
  summary.innerHTML = `
    <span>${sessions.length} table session${sessions.length === 1 ? "" : "s"}${state.orderHistoryTableCode ? ` · Table ${escapeHtml(state.orderHistoryTableCode)}` : ""}</span>
    ${archive?.loading ? "<span>Loading history…</span>" : archive?.unavailable
      ? '<button class="request-refresh-btn" type="button" data-retry-history>History may be incomplete · Retry</button>' : ""}
  `;

  if (!sessions.length) {
    if (archive?.loading || archive?.unavailable) {
      list.replaceChildren();
      return;
    }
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
              ${session.tableCodes.length > 1 ? renderTableOrigin(item.tableCode) : ""}
              ${renderOrderItemCustomizations(item.customizations, item.note)}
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
        ${session.partyId ? `<button type="button" data-history-receipt="${session.partyId}" aria-haspopup="dialog">
          Recall bill &amp; view payments</button>` : ""}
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

function isUnassignedCall(request) {
  return request?.kind === "service" && request.request_type === "server"
    && request.source === "qr-server-call" && !request.party_id && !request.qr_session_id;
}

function isRequestInCurrentDiningSession(request) {
  // An unassigned call stays in the branch queue until Done. Never infer its
  // table from a later assignment of the same physical QR.
  if (isUnassignedCall(request)) return true;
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

function isOpenRequest(request) {
  return !["completed", "served", "canceled"].includes(request.status);
}

// Order lines carry their own name snapshots. Never look them up in today's menu.
function queenMenuName(item, fallback = "Menu item") {
  const ko = (item?.nameKo || item?.name_ko || "").trim();
  const en = (item?.nameEn || item?.name_en || "").trim();
  return (state.menuLanguage === "ko" ? ko || en : en || ko) || fallback;
}

function orderItemType(item) {
  const id = String(item.menuId ?? item.menu_id ?? "").replace(/^menu-/, "");
  const category = item.category || state.menuCategories.get(Number(id)) || item.menuType;
  if (!category || category === "unassigned") return "unassigned";
  return /drink|beverage/i.test(category) ? "drink" : "food";
}

function getServiceItems(request) {
  return request.items.filter(item => Number(item.quantity) > 0 && item.status !== "canceled");
}

function servedCount(item) {
  return item.status === "completed" ? Number(item.quantity) : Number(item.servedQuantity || 0);
}

function countOutstanding(requests) {
  return requests.filter(isOpenRequest).reduce((count, request) => {
    if (request.kind !== "order") return count + 1;
    return count + getServiceItems(request).reduce((sum, item) => (
      sum + Math.max(0, Number(item.quantity) - servedCount(item))
    ), 0);
  }, 0);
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
  if (QR_STORE === "uptown") return "first";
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

function tableMapMinutes(opened, now) {
  return Math.max(0, Math.floor((now - opened) / 60000));
}

function renderTableMetrics(party, session, requests) {
  const opened = Date.parse(party?.created_at || session?.started_at);
  const time = Number.isFinite(opened)
    ? `<span data-table-opened="${opened}" aria-live="off">${tableMapMinutes(opened, Date.now())} min</span>`
    : "";
  // The active request feed includes served and partially paid tickets.
  // Its totals include tax and corrections, independently of payments.
  const cents = requests.reduce((sum, request) => request.kind === "order" && request.status !== "canceled"
    ? sum + DiningBill.cents(request.total ?? 0) : sum, 0);
  const amount = state.requestLoadError || !Number.isFinite(cents) ? "—" : displayCents(cents);
  return `${time}<span class="table-map-amount">${amount}</span>`;
}

let mapMinuteTimer;
function refreshMapMinutes() {
  clearTimeout(mapMinuteTimer);
  if (document.hidden) return;
  const now = Date.now();
  let next = Infinity;
  // Only update the minute labels. Rebuilding the floor interrupts taps.
  for (const label of document.querySelectorAll('.app-view.is-active #tableMapGrid [data-table-opened]')) {
    const opened = Number(label.dataset.tableOpened);
    const minutes = tableMapMinutes(opened, now);
    const text = `${minutes} min`;
    if (label.textContent !== text) label.textContent = text;
    next = Math.min(next, opened + (minutes + 1) * 60000);
  }
  if (Number.isFinite(next)) mapMinuteTimer = setTimeout(refreshMapMinutes, Math.min(60000, next - now + 50));
}
document.addEventListener("visibilitychange", refreshMapMinutes);

function renderFallbackTableCards(tableOptions) {
  if (!tableOptions.length) {
    return '<div class="table-map-empty">No tables are configured for this area.</div>';
  }
  return tableOptions.map((tableCode) => {
    const { activeParty, activeSession, occupied } = getTableMapPreviewStatus(tableCode);
    const qrs = activeParty ? getDiningPartyQrs(activeParty.id) : getDiningTableQrs(tableCode);
    const requests = getCurrentTableSessionRequests(tableCode, activeParty, activeSession);
    const waiting = countOutstanding(requests);
    const selected = state.selectedPartyTableCodes.has(getDiningTableRecord(tableCode)?.table_code || tableCode);
    const classes = [
      occupied ? "is-assigned" : "is-empty",
      occupied ? getDiningPartyToneClass(activeParty?.id, requests) : "",
      selected ? "is-party-selected" : ""
    ].filter(Boolean).join(" ");
    const qr = activeSession ? `QR ${String(activeSession.qr_number).padStart(2, "0")}` : formatDiningQrList(qrs);
    const progress = classes.includes("is-no-orders") ? "No orders"
      : waiting ? `${waiting} pending` : "Served";
    return `
      <button type="button" class="floor-table-card ${classes}" data-map-table-code="${escapeHtml(tableCode)}"
        aria-pressed="${selected}" ${state.partySetupSaving ? "disabled" : ""}>
        <span class="floor-table-top">
          <strong class="floor-table-name">${escapeHtml(tableCode)}</strong>
          <span class="floor-table-state">${selected ? "Selected" : occupied ? escapeHtml(qr) : "Empty"}</span>
        </span>
        ${occupied ? `<span class="floor-table-metrics">${renderTableMetrics(activeParty, activeSession, requests)}</span>
          <span class="floor-table-session">${progress}</span>` : ""}
      </button>
    `;
  }).join("");
}

function renderFloorTable(item, preview = false) {
  const tableRecord = getDiningTableRecord(item.tableCode);
  const { activeParty, activeSession, occupied } = getTableMapPreviewStatus(item.tableCode);
  const partyQrs = activeParty ? getDiningPartyQrs(activeParty.id) : getDiningTableQrs(tableRecord || item.tableCode);
  const requests = getCurrentTableSessionRequests(item.tableCode, activeParty, activeSession);
  const waiting = countOutstanding(requests);
  const x = Math.min(item.x, 100 - item.w);
  const height = preview ? item.h * 0.8 : item.h;
  const y = Math.min(preview ? 17 + item.y * 0.8 : item.y, 100 - height);
  const selected = state.selectedMapTableCode?.toLowerCase() === item.tableCode.toLowerCase();
  const partySelected = state.selectedPartyTableCodes.has(tableRecord?.table_code || item.tableCode);
  const partyToneClass = occupied ? getDiningPartyToneClass(activeParty?.id, requests) : "";
  const mappedQr = partyQrs[0]?.qr_number || activeSession?.qr_number || null;
  const qrStateLabel = partyQrs.length > 1
    ? `${partyQrs.length} QRs`
    : mappedQr
      ? `QR ${String(mappedQr).padStart(2, "0")}`
      : occupied
        ? "No QR"
        : "EMPTY";
  const stateClasses = [
    occupied ? "is-assigned" : "is-empty",
    partyToneClass,
    preview ? "store-map-preview-table" : "",
    selected ? "is-selected" : "",
    partySelected ? "is-party-selected" : ""
  ].filter(Boolean).join(" ");
  const style = `left:${x}%;top:${y}%;width:${item.w}%;height:${height}%;transform:rotate(${item.rotation}deg)`;
  const code = `<span class="queen-map-table-label">${escapeHtml(item.label || item.tableCode)}</span>`;
  const qr = `<span class="queen-map-table-state">${partySelected ? "SELECTED" : qrStateLabel}</span>`;
  return `
    <button
      class="queen-map-item queen-map-table is-${escapeHtml(item.shape)} ${stateClasses}"
      type="button"
      data-map-table-code="${escapeHtml(item.tableCode)}"
      style="${style}"
      ${state.partySetupSaving ? "disabled" : ""}
      aria-pressed="${partySelected || selected ? "true" : "false"}"
      aria-label="Table ${escapeHtml(item.tableCode)}, ${partySelected ? "selected for QR assignment" : occupied ? `active, ${escapeHtml(qrStateLabel)}, ${waiting} pending` : "empty"}"
      ${occupied ? `aria-describedby="map-info-${encodeURIComponent(item.tableCode)}"` : ""}
    >
      ${occupied ? `<span class="map-seat-info" id="map-info-${encodeURIComponent(item.tableCode)}">
        ${code}${qr}${renderTableMetrics(activeParty, activeSession, requests)}
      </span>` : code + qr}
      ${waiting ? `<span class="queen-map-open-count">${waiting}</span>` : ""}
    </button>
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

  const tableMarkup = tableItems.map(item => renderFloorTable(item)).join("");

  return `
    <div class="table-map-layout-shell">
      <div class="table-map-canvas-scroll">
        <div
          class="queen-floor-canvas"
          style="aspect-ratio:${layout.canvasWidth} / ${layout.canvasHeight}"
          aria-label="${QR_STORE === "uptown" ? "Uptown" : escapeHtml(state.activeTableMapZone)} table map"
        >
          ${obstacleMarkup}
          ${tableMarkup}
          ${tableItems.length ? "" : '<div class="table-map-empty">This saved floor has no tables yet.</div>'}
        </div>
      </div>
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
  if (!frame && QR_STORE === "downtown") {
    return { x: zone === "first" ? 1 : 50.5, y: 2, w: 48.5, h: 96 };
  }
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
  const obstacleItems = QR_STORE === "downtown" ? [] : layout?.items.filter((item) => item.type === "obstacle") || [];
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
  const tableMarkup = tableItems.map(item => renderFloorTable(item, true)).join("");
  const style = `left:${bounds.x}%;top:${bounds.y}%;width:${bounds.w}%;height:${bounds.h}%`;
  return `
    <div class="table-map-zone-preview" data-zone="${escapeHtml(zone)}" style="${style}">
      <button type="button" class="map-zone-expand"
        ${layout ? `data-map-preview-zone="${escapeHtml(zone)}"` : "disabled"}
        aria-label="${layout ? `Expand ${meta.label}, ${activeCount} active of ${tableItems.length} tables` : `${meta.label} has no saved map`}"
      >
        <span class="store-map-zone-heading">
          <span class="store-map-zone-heading-copy">
            <strong>${escapeHtml(meta.label)}</strong>
            <small>${layout ? "Tap to expand" : "No saved map"}</small>
          </span>
          <span class="table-map-zone-preview-stats">
            <strong>${activeCount} active</strong>
            <span>${tableItems.length} tables</span>
          </span>
        </span>
      </button>
      ${obstacleMarkup}
      ${tableMarkup}
    </div>
  `;
}

function renderSavedTableMapOverview(layouts) {
  const zoneMarkup = TABLE_MAP_ZONE_ORDER
    .map((zone) => renderSavedTableMapPreviewZone(zone, layouts.get(zone) || null))
    .join("");
  if (QR_STORE === "downtown") {
    return `<div class="table-map-overview"><div class="store-map-plan">${zoneMarkup}</div></div>`;
  }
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
  return `
    <div class="saved-map-overview-shell">
      <div class="saved-map-overview-head">
        <strong>${activeCount} active · ${tableCount} tables</strong>
        <span>Tap a table to open it or an area to expand</span>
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

// Choose a route first. Opening the count dialog never reserves a seat or QR.
const guestDialog = document.getElementById("guestCountDialog");
const guestInput = document.getElementById("guestCountInput");
const guestError = document.getElementById("guestCountError");
const guestSubmit = guestDialog.querySelector('[type="submit"]');
const seatAndOrder = document.getElementById("seatAndOrder");
let guestStep = null;
guestDialog.querySelector(".guest-presets").innerHTML = Array.from({ length: 8 }, (_, i) =>
  `<button type="button" data-guests="${i + 1}" aria-pressed="false">${i + 1}</button>`
).join("");

function renderGuestStep(startOrder = false) {
  const busy = state.partySetupSaving || state.sizeSaving;
  const count = guestInput.valueAsNumber;
  guestInput.disabled = busy;
  for (const button of guestDialog.querySelectorAll("button")) {
    button.disabled = busy;
    if (button.dataset.guests) {
      button.setAttribute("aria-pressed", String(Number(button.dataset.guests) === count));
    }
    if (button.dataset.guestStep === "-1") button.disabled ||= !(count > 1);
    if (button.dataset.guestStep === "1") button.disabled ||= count >= 100;
  }
  guestSubmit.disabled = busy || !guestInput.validity.valid || count === guestStep.original;
  seatAndOrder.hidden = Boolean(guestStep.partyId);
  seatAndOrder.disabled = seatAndOrder.hidden || guestSubmit.disabled;
  guestSubmit.textContent = guestStep.partyId ? (busy ? "Saving…" : "Save")
    : (busy && !startOrder ? "Opening…" : "Open table");
  seatAndOrder.textContent = busy && startOrder ? "Opening…" : "Open & order";
}

function updateGuestCountInput() {
  const invalid = guestInput.validity.badInput || (guestInput.value !== "" && !guestInput.validity.valid);
  guestError.hidden = !invalid;
  guestError.textContent = invalid ? "Enter a whole number from 1 to 100." : "";
  renderGuestStep();
}

function openGuestStep(step) {
  if (guestDialog.open || state.partySetupSaving || state.sizeSaving || !step.tables.length) return;
  guestStep = step;
  guestInput.value = step.original ?? "";
  guestError.hidden = true;
  const label = step.tables.length > 1 ? "Tables" : "Table";
  document.getElementById("guestCountLocation").textContent =
    `${label} ${getSelectedPartyTableLabel(step.tables)} · ${formatDiningQrList(step.qrs)}`;
  document.getElementById("guestCountTitle").textContent = step.partyId ? "Change guest count" : "How many guests?";
  renderGuestStep();
  guestDialog.showModal();
  guestDialog.scrollTop = 0;
}

function startTableSeating(qrNumber = null) {
  if (qrNumber !== null && (!Number.isInteger(qrNumber) || qrNumber < 1 || qrNumber > DINING_QR_COUNT
      || getActiveDiningPartyQr(qrNumber))) {
    renderQrAssignmentOptions();
    return;
  }
  openGuestStep({
    tables: [...state.selectedPartyTableCodes],
    qrs: qrNumber === null ? [] : [{ qr_number: qrNumber }]
  });
}

guestDialog.addEventListener("cancel", event => {
  if (state.partySetupSaving || state.sizeSaving) event.preventDefault();
});
guestDialog.addEventListener("close", () => {
  if (guestDialog.open) return;
  guestStep = null;
  if (document.getElementById("qrAssignmentModal").classList.contains("is-open")) renderQrAssignmentOptions();
});
guestInput.addEventListener("focus", () => guestInput.select());
guestInput.addEventListener("input", updateGuestCountInput);
guestDialog.addEventListener("click", event => {
  if (state.partySetupSaving || state.sizeSaving) return;
  const button = event.target.closest("button");
  if (event.target === guestDialog || button?.hasAttribute("data-dismiss")) {
    guestDialog.close();
    return;
  }
  if (!button || button.disabled) return;
  if (button.dataset.guests) guestInput.value = button.dataset.guests;
  else if (button.dataset.guestStep) {
    const next = Math.trunc(Number(guestInput.value)) + Number(button.dataset.guestStep);
    guestInput.value = Math.min(100, Math.max(1, next));
  } else return;
  updateGuestCountInput();
});

async function submitGuestStep(event) {
  event.preventDefault();
  if (!guestDialog.open || !guestStep || guestSubmit.disabled || !guestInput.validity.valid) return;
  const step = guestStep;
  const startOrder = !step.partyId && event.currentTarget === seatAndOrder;
  const count = guestInput.valueAsNumber;
  if (step.partyId) state.sizeSaving = true;
  else state.partySetupSaving = true;
  guestError.hidden = true;
  state.partyActionError = "";
  renderGuestStep(startOrder);
  let openedTable = null;
  try {
    if (step.partyId) {
      const saved = await callQueenDiningRpc("set_dining_party_size", {
        p_branch: QR_STORE, p_party_id: step.partyId, p_guest_count: count, p_previous_count: step.original
      });
      if (Number(saved?.party_id) !== step.partyId || saved.expected_guest_count !== count) {
        throw new Error("Unexpected seating response");
      }
      const party = getDiningParty(step.partyId);
      if (party) {
        party.expected_guest_count = count;
        appliedPartyRead = ++partyReadId;
      }
    } else {
      openedTable = await savePartySetup(step.tables, step.qrs.map(qr => qr.qr_number), count);
    }
    guestDialog.close();
  } catch (error) {
    let message = step.partyId ? "Unable to confirm the guest count. Check and retry."
      : /BUSINESS_DAY_NOT_OPEN/i.test(error.message) ? "Check the business day at the top of Queen before seating."
      : "Check the table map before retrying. The table or QR may already be in use.";
    if (/BUSINESS_DAY_NOT_OPEN/i.test(error.message)) void refreshBusinessDay();
    if (step.partyId && /PARTY_CHANGED/.test(error.message)) {
      try {
        await refreshDiningPartySnapshot();
        const latest = getDiningParty(step.partyId);
        if (latest) {
          step.original = latest.expected_guest_count;
          guestInput.value = step.original;
          message = "Guest count changed on another device. Review the latest count.";
        }
      } catch {
        message = "Table changed. Refresh before editing the guest count.";
      }
    }
    guestError.textContent = message;
    guestError.hidden = false;
  } finally {
    state.sizeSaving = state.partySetupSaving = false;
    if (guestDialog.open) renderGuestStep();
    if (openedTable) {
      state.selectedMapTableCode = null;
      closeQrAssignmentModal();
      if (startOrder) {
        openTableOrderHistoryModal(openedTable);
        openStaffOrder();
      }
    } else renderDiningRequests();
  }
}
// Enter still opens the table without starting an order.
seatAndOrder.addEventListener("click", submitGuestStep);
guestDialog.querySelector("form").addEventListener("submit", submitGuestStep);

function renderPartySelectionBar() {
  const bar = document.getElementById("partySelectionBar");
  const title = document.getElementById("partySelectionTitle");
  const summary = document.getElementById("partySelectionSummary");
  const assignButton = document.getElementById("openPartyQrAssignment");
  if (!bar || !title || !summary || !assignButton) return;
  const tableCodes = [...state.selectedPartyTableCodes];
  bar.hidden = tableCodes.length === 0;
  title.textContent = `${tableCodes.length} table${tableCodes.length === 1 ? "" : "s"} selected`;
  summary.textContent = getSelectedPartyTableLabel(tableCodes);
  assignButton.disabled = tableCodes.length === 0 || state.partySetupSaving;
  document.getElementById("openWithoutQr").disabled = assignButton.disabled;
  document.getElementById("cancelPartyTableSelection").disabled = state.partySetupSaving;
}

function renderActiveTableCount() {
  // Count physical tables across all floors, including parties with no orders.
  const count = state.partyArchitectureAvailable && !state.partyLoadError
    ? state.partySnapshot.tables.filter(t => t.current_party_id && getDiningParty(t.current_party_id)?.status === "ACTIVE").length
    : null;
  document.getElementById("activeTableCount").textContent = `${count ?? "—"} active table${count === 1 ? "" : "s"}`;
}

function renderTableMap() {
  renderActiveTableCount();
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
  if (QR_STORE === "downtown" && !["overview", "list"].includes(state.activeTableMapZone) && !layouts.has(state.activeTableMapZone)) {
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
  // A realtime update can arrive before the single saved floor has loaded.
  const showList = state.activeTableMapZone === "list" || !layouts.size;
  document.querySelectorAll("[data-table-map-zone]").forEach((button) => {
    const zone = button.dataset.tableMapZone;
    const unavailable = zone === "overview" ? !layouts.size : zone !== "list" && !layouts.has(zone);
    const isActive = showList ? zone === "list" : zone === state.activeTableMapZone;
    button.disabled = unavailable;
    button.title = unavailable ? "No saved map for this area yet" : "";
    button.classList.toggle("is-active", isActive);
    button.setAttribute("aria-pressed", isActive ? "true" : "false");
  });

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
    refreshMapMinutes();
    return;
  }

  const zone = state.activeTableMapZone;
  grid.classList.remove("is-overview");
  grid.classList.add("is-zone-view");
  grid.dataset.zone = zone;
  grid.innerHTML = QR_STORE === "uptown"
    ? renderSavedTableMap(layouts.get(zone))
    : renderSavedFocusedTableMap(zone, layouts.get(zone));
  refreshMapMinutes();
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
      if (!quantity || item.status === "canceled") return;
      const name = queenMenuName(item);
      const tableCode = request.table_code || "";
      const lineTotal = Number(item.lineTotal ?? (Number(item.unitPrice || 0) * quantity));
      const customizations = Array.isArray(item.customizations) ? item.customizations : [];
      const customizationKey = formatOrderItemCustomizations(customizations).toLowerCase();
      const key = JSON.stringify([item.cartKey || item.menuId, item.nameEn, item.nameKo, customizationKey, String(tableCode).toLowerCase(), item.note || ""]);
      const current = itemMap.get(key) || { name, tableCode, customizations, note: item.note, quantity: 0, total: 0 };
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
                ${renderOrderItemCustomizations(item.customizations, item.note)}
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

let tableMinuteTimer;
function showTableMinutes(openedAt) {
  clearTimeout(tableMinuteTimer);
  const label = document.getElementById("tableElapsed");
  const start = Date.parse(openedAt);
  label.textContent = "";
  if (!Number.isFinite(start)) return;
  const elapsed = Math.max(0, Date.now() - start);
  label.textContent = `Open ${Math.floor(elapsed / 60000)} min`;
  // Refresh just the clock, even if no new orders arrive.
  tableMinuteTimer = setTimeout(() => showTableMinutes(openedAt), 60000 - elapsed % 60000);
}

// Tickets keep the table where the order was placed. Once a seat has
// been released it may already belong to an entirely different party.
function renderTableOrigin(code, partyId) {
  if (!code) return "";
  if (partyId) {
    const seats = getDiningPartyTables(partyId, { activeOnly: true });
    if (!seats.length || (seats.length === 1 && seats[0].table_code.toUpperCase() === code.toUpperCase())) return "";
  }
  return `<em class="table-origin">From ${escapeHtml(code)}</em>`;
}

function billItemSources(requests) {
  const tickets = new Map(requests.map(r => [r.id, r.table_code]));
  const items = new Map();
  for (const request of requests) {
    for (const item of request.items) {
      if (item.orderItemId) items.set(Number(item.orderItemId), { item, tableCode: request.table_code });
    }
  }
  return line => {
    const source = items.get(Number(line?.order_item_id));
    return {
      item: source?.item,
      tableCode: source?.tableCode || tickets.get(Number(line?.request_id))
        || state.partySnapshot.tables.find(table => table.id === Number(line?.table_id))?.table_code || ""
    };
  };
}

function renderVoidRows(balance, requests) {
  const voids = (balance?.items || []).filter(item => Number(item.voided_quantity) > 0);
  if (!voids.length) return "";
  const sourceFor = billItemSources(requests);
  return voids.map(item => {
    const source = sourceFor(item);
    return `<div class="table-current-order-item void-row">
      <strong>${Number(item.voided_quantity)}×</strong>
      <div class="table-current-order-item-copy">
        <span><em>Void</em> ${escapeHtml(queenMenuName(item))}</span>
        ${renderTableOrigin(source.tableCode, state.tableOrderHistoryPartyId)}
        ${renderOrderItemCustomizations(source.item?.customizations, source.item?.note)}
      </div>
      <b>${formatRequestMoney(0)}</b>
    </div>`;
  }).join("");
}

function renderTableSummary(requests, balance, canAddOrder) {
  const ledger = balance?.ledger_enabled;
  const bill = ledger ? null : buildSimpleBillData(requests);
  const total = ledger ? balance.total : bill.total;
  const rows = new Map();
  // Use the ledger so older tickets outside the request feed and partial
  // payments don't make the receipt show only the remaining items.
  if (ledger) {
    const sourceFor = billItemSources(requests);
    for (const item of balance.items) {
      if (item.status === "canceled" || !Number(item.quantity)) continue;
      const { item: source, tableCode } = sourceFor(item);
      const customizations = source?.customizations || [];
      const note = source?.note || "";
      const name = queenMenuName(item);
      const paid = DiningBill.cents(item.paid);
      const remaining = DiningBill.cents(item.remaining);
      const status = paid > 0 && item.remaining != null && remaining >= 0
        ? remaining ? "partial" : "paid" : "";
      // A new order of the same dish must not inherit a previous payment.
      // Keep partial lines distinct. A paid share need not equal a whole unit.
      const key = JSON.stringify([tableCode, item.menu_id, item.name_en, item.name_ko, item.unit_price, customizations, note, status,
        status === "partial" ? item.order_item_id : null]);
      const row = rows.get(key) || { name, tableCode, customizations, note, status, paid, remaining, quantity: 0, cents: 0 };
      row.quantity += Number(item.quantity);
      row.cents += DiningBill.cents(item.total ?? item.quantity * item.unit_price);
      rows.set(key, row);
    }
  }
  const lines = ledger ? [...rows.values()] : bill.rows;
  const empty = canAddOrder
    ? `<div class="empty-table"><span>${hasStaffOrderDraft() ? "Order not submitted" : "No orders yet"}</span>
        <button type="button" data-open-staff-order>${staffOrderLabel()}</button></div>`
    : '<p class="table-option-empty">No orders yet</p>';
  const html = `<div class="table-current-order-items">${lines.map(item => `
    <div class="table-current-order-item">
      <strong>${item.quantity}×</strong>
      <div class="table-current-order-item-copy"><span>${escapeHtml(item.name)}</span>
        ${renderTableOrigin(item.tableCode, state.tableOrderHistoryPartyId)}
        ${renderOrderItemCustomizations(item.customizations, item.note)}
        ${item.status === "paid" ? '<small class="item-payment is-paid">Paid</small>'
          : item.status === "partial" ? `<small class="item-payment is-partial">Paid ${displayCents(item.paid)} · ${displayCents(item.remaining)} left</small>` : ""}
      </div>
      <b>${ledger ? displayCents(item.cents) : formatRequestMoney(item.total)}</b>
    </div>`).join("") + renderVoidRows(balance, requests) || empty}</div>`;
  return { html, total };
}

function renderTableSummaryAmounts(total, balance, activeParty) {
  if (activeParty && !balance) {
    return state.tableOrderBalanceBusy ? "<span>Checking payments…</span>"
      : '<button type="button" data-bill-retry>Payments unavailable · Retry</button>';
  }
  const original = `<div><span>Total · incl. tax</span><strong id="tableSummaryTotal">${formatRequestMoney(total)}</strong></div>`;
  if (!balance?.ledger_enabled || !(Number(balance.paid) > 0)) return original;
  const paid = DiningBill.cents(balance.paid);
  const remaining = DiningBill.cents(balance.remaining);
  const rounding = receivedRounding(balance);
  const saved = DiningBill.resume(balance);
  const toCollect = saved ? DiningBill.amounts(saved).gross : remaining;
  // Ledger credit and split rounding are separate, just as in Pay bill.
  const notes = [];
  if (rounding) notes.push(`Received ${displayCents(paid + rounding)} (+${displayCents(rounding)} rounding)`);
  if (toCollect > remaining) notes.push(`To collect ${displayCents(toCollect)} (+${displayCents(toCollect - remaining)} rounding)`);
  return `${original}
    <div><span>Paid</span><strong id="tableSummaryPaid">${displayCents(paid)}</strong></div>
    <div><span>Remaining</span><strong id="tableSummaryRemaining">${displayCents(remaining)}</strong></div>
    ${notes.length ? `<small>${notes.join(" · ")}</small>` : ""}`;
}

function renderTableDetails(requests, balance) {
  const voids = renderVoidRows(balance, requests);
  const tickets = requests.filter(r => r.kind === "order" && r.status !== "canceled").map(r => {
    const guest = state.partySnapshot.guests.find(g => g.id === r.guest_id);
    const source = r.added_by === "staff" ? "Staff" : guest?.display_code || "Guest";
    const pending = countOutstanding([r]);
    return `<article class="table-detail-order">
      <header><b>#${r.id} · ${escapeHtml(source)}</b>${renderTableOrigin(r.table_code, r.party_id)}
        <time>${escapeHtml(formatRequestClock(r.created_at))}</time>
        <span>${pending ? `${pending} pending` : "Served"}</span></header>
      ${getServiceItems(r).map(item => `<div class="table-current-order-item">
        <strong>${Number(item.quantity)}×</strong>
        <div class="table-current-order-item-copy"><span>${escapeHtml(queenMenuName(item))}</span>
          ${renderOrderItemCustomizations(item.customizations, item.note)}
          ${pending ? `<small>${servedCount(item)}/${Number(item.quantity)} served</small>` : ""}</div>
        <b>${formatRequestMoney(item.lineTotal ?? item.quantity * item.unitPrice)}</b>
      </div>`).join("")}
      ${r.note ? `<p class="request-note">${escapeHtml(r.note)}</p>` : ""}
    </article>`;
  }).join("");
  return tickets + (voids ? `<div class="table-current-order-items">${voids}</div>` : "")
    || '<p class="table-option-empty">No orders yet</p>';
}

function seatingMatches(id, links, codes) {
  const active = getDiningPartyTables(id, { activeOnly: true });
  return getDiningParty(id)?.status === "ACTIVE" && active.length === links.length
    && active.every(link => links.includes(link.id) && codes.includes(link.table_code.toUpperCase())
      && getDiningTableRecord(link.table_code)?.current_party_id === id);
}

function canChooseSeat(move, code) {
  const owner = getDiningTableRecord(code)?.current_party_id;
  if (move.from.includes(code)) return move.action === "move" && owner === state.tableOrderHistoryPartyId;
  if (move.action === "move") return isTableAvailableForPartySelection(code);
  if (move.partner) return move.partner.codes.includes(code);
  if (!owner) return move.action === "group" && isTableAvailableForPartySelection(code);
  return move.selected.size === move.from.length && owner !== state.tableOrderHistoryPartyId
    && getDiningParty(owner)?.status === "ACTIVE";
}

function canSubmitSeating(move) {
  const chosen = [...move.selected];
  if (!chosen.length || chosen.length > 30 || !seatingMatches(state.tableOrderHistoryPartyId, move.links, move.from)) return false;
  if (move.action === "move") {
    const unchanged = chosen.length === move.from.length && chosen.every(code => move.from.includes(code));
    return !unchanged && chosen.every(code => canChooseSeat(move, code));
  }
  if (chosen.length <= move.from.length || !move.from.every(code => move.selected.has(code))) return false;
  const partner = move.partner;
  if (move.action === "merge" && (!partner || !move.from.includes(move.destination))) return false;
  if (partner) {
    return chosen.length === move.from.length + partner.codes.length && partner.codes.every(code => move.selected.has(code))
      && seatingMatches(partner.id, partner.links, partner.codes);
  }
  return chosen.every(code => move.from.includes(code) || isTableAvailableForPartySelection(code));
}

function toggleTableSeat(move, code) {
  // A vacant seat may have filled on another register. Its next tap should
  // only remove the stale choice, never opt in to joining the new bill.
  if (move.action === "group" && !move.partner && !move.from.includes(code) && move.selected.delete(code)) return;
  if (!canChooseSeat(move, code)) return;
  const owner = getDiningTableRecord(code)?.current_party_id;
  if (move.action !== "move" && (move.partner || owner)) {
    if (move.partner) {
      move.partner = null;
      move.selected = new Set(move.from);
    } else {
      const links = getDiningPartyTables(owner, { activeOnly: true });
      const codes = links.map(link => link.table_code.toUpperCase());
      if (!codes.includes(code)) return;
      move.partner = { id: owner, codes, links: links.map(link => link.id) };
      move.selected = new Set([...move.from, ...codes]);
    }
  } else if (move.selected.has(code)) move.selected.delete(code);
  else if (move.selected.size < 30) move.selected.add(code);
}

function renderTableMove() {
  const panel = document.getElementById("tableMovePanel");
  const move = state.tableMove;
  panel.hidden = !move;
  if (!move) return;
  const previousTop = panel.querySelector(".move-floors")?.scrollTop || 0;
  const chosen = [...move.selected];
  const busy = state.tableMoveSaving;
  const merging = move.action === "merge";
  const grouping = move.action === "group";
  const stale = grouping && !move.partner && chosen.some(code =>
    !move.from.includes(code) && !isTableAvailableForPartySelection(code));
  const hint = stale ? "A selected table is now in use. Tap it to remove it."
    : merging ? `Select an occupied table. Only ${move.destination} stays open.`
    : grouping ? "Add empty tables or one occupied group. All seats share one bill."
    : "Select the new seats. The bill and QR codes move with the guests.";
  const summary = merging ? `${move.partner?.codes.join(" + ") || "Select table"} → ${move.destination}`
    : grouping ? chosen.join(" + ") : `${move.from.join(" + ")} → ${chosen.join(" + ") || "Select seats"}`;
  panel.innerHTML = `
    <p><b>${merging ? "Merge" : grouping ? "Group" : "Move"}</b> · ${chosen.length > 30 ? "Choose up to 30 tables in total." : escapeHtml(hint)}</p>
    <div class="move-floors">${TABLE_MAP_ZONE_ORDER.map(zone => {
      const codes = (state.tableLayouts.get(zone)?.items || [])
        .filter(item => item.type === "table" && item.tableCode).map(item => item.tableCode.toUpperCase())
        .sort((a,b) => a.localeCompare(b,"en",{numeric:true}));
      if (!codes.length) return "";
      return `<h4>${QR_STORE === "uptown" ? "Uptown" : TABLE_MAP_ZONE_META[zone].label}</h4>
        <div class="move-seats">${codes.map(code => {
          const current = move.from.includes(code);
          const occupied = getDiningTableRecord(code)?.current_party_id;
          const removable = grouping && !move.partner && !current && move.selected.has(code);
          const label = merging && move.selected.has(code) ? code === move.destination ? "Keep" : "Release"
            : current ? "Current" : occupied ? "In use"
            : !isTableAvailableForPartySelection(code) ? "Unavailable" : grouping || merging ? "Empty" : "";
          return `
          <button type="button" data-move-seat="${escapeHtml(code)}" aria-pressed="${move.selected.has(code)}"
            ${(grouping || merging) && occupied && !current ? "data-occupied" : ""}
            ${merging && code !== move.destination && move.selected.has(code) ? "data-release" : ""}
            ${busy || (!removable && !canChooseSeat(move, code)) ? "disabled" : ""}>${escapeHtml(code)}
            ${label ? `<small>${label}</small>` : ""}
          </button>`;
        }).join("")}</div>`;
    }).join("") || "<p>Floor plan unavailable. Refresh to try again.</p>"}</div>
    <div class="move-confirm">
      <span aria-live="polite"><b>${escapeHtml(summary)}</b></span>
      <button type="button" data-confirm-move ${busy || !canSubmitSeating(move) ? "disabled" : ""}>
        ${busy ? "Working…" : merging ? "Review merge" : grouping ? "Review group" : "Confirm move"}</button>
    </div>`;
  panel.querySelector(".move-floors").scrollTop = previousTop;
}

async function confirmTableMerge(move, partyId) {
  const partner = move.partner;
  const merging = move.action === "merge";
  const rpc = merging ? "consolidate_dining_parties" : "merge_dining_parties";
  const label = codes => codes.join(" + ");
  let args;
  let message;
  if (partner) {
    if (hasStaffOrderDraft() || state.staffOrderDrafts.has(partner.id)) throw new Error("MERGE_DRAFT");
    args = {
      p_branch: QR_STORE, p_party_id: partyId, p_other_party_id: partner.id,
      p_expected_links: move.links, p_other_links: partner.links, p_expected_state: null
    };
    if (merging) args.p_destination = move.destination;
    const preview = await callQueenDiningRpc(rpc, args);
    if (preview?.party_id !== partyId || preview.other_party_id !== partner.id
        || (merging && preview.destination?.toUpperCase() !== move.destination)
        || ![partyId, partner.id].includes(preview.survivor) || staffLocked || !canSubmitSeating(move)) {
      throw new Error("PARTY_CHANGED");
    }
    args.p_expected_state = preview;
    const total = DiningBill.cents(preview.total) + DiningBill.cents(preview.other_total);
    const paid = DiningBill.cents(preview.paid) + DiningBill.cents(preview.other_paid);
    message = [
      ...[[move.from, preview.total, preview.paid], [partner.codes, preview.other_total, preview.other_paid]]
        .map(([codes, amount, paid]) => `${label(codes)} · ${formatRequestMoney(amount)}${Number(paid) ? " · Paid " + formatRequestMoney(paid) : ""}`),
      `${preview.guest_count + preview.other_guest_count} guests · Total ${displayCents(total)}`,
      paid ? `Paid ${displayCents(paid)} · Remaining ${displayCents(total - paid)}` : "",
      merging ? `Orders and QR codes move to ${move.destination}.\nRelease ${label([...move.selected].filter(code => code !== move.destination))}.`
        : "All selected tables stay open on one bill.",
      "Combined bills can’t be separated."
    ].filter(Boolean).join("\n");
  } else {
    const added = [...move.selected].filter(code => !move.from.includes(code));
    message = `Add ${label(added)} to ${label(move.from)}?\nThe current order, bill, guest count and QR codes stay the same.`;
  }
  const action = merging ? `Merge into ${move.destination}` : "Group tables";
  if (!await queenMessage(action + "?", message, action)) return null;
  if (staffLocked || state.tableMove !== move || !canSubmitSeating(move)) throw new Error("PARTY_CHANGED");
  return { rpc, args };
}

async function moveDiningParty() {
  const move = state.tableMove;
  if (!move || state.tableMoveSaving || staffLocked || !canSubmitSeating(move)) return;
  const partyId = state.tableOrderHistoryPartyId;
  state.tableMoveSaving = true;
  state.partyActionError = "";
  renderTableOrderHistoryModal();
  let moved = false;
  let reload = false;
  try {
    const approval = move.action !== "move" ? await confirmTableMerge(move, partyId) : {};
    if (!approval) return;
    const result = approval.args
      ? await callQueenDiningRpc(approval.rpc, approval.args)
      : await callQueenDiningRpc("move_dining_party", {
          p_branch: QR_STORE, p_party_id: partyId, p_expected_links: move.links,
          p_table_codes: [...move.selected]
        });
    moved = true;
    const survivor = approval.args?.p_expected_state.survivor ?? partyId;
    const board = fetchQueenBoardIndex();
    await Promise.all([refreshPartyOperationData(board), move.partner && reconcileDiningRequests(board)]);
    const code = move.action === "move" ? result.table_codes[0] : move.destination;
    const expected = move.action === "merge" ? [code] : [...move.selected];
    if (Number(result.party_id) !== survivor || getDiningPartyTables(survivor, { activeOnly: true }).length !== expected.length
        || expected.some(seat => getDiningTableRecord(seat)?.current_party_id !== survivor)) {
      throw new Error("PARTY_CHANGED");
    }
    state.tableOrderHistoryPartyId = survivor;
    state.tableOrderHistoryTableCode = state.selectedMapTableCode = code;
    const nextZone = TABLE_MAP_ZONE_ORDER.find(zone => state.tableLayouts.get(zone)?.items
      .some(item => item.tableCode.toLowerCase() === code.toLowerCase()));
    if (nextZone && state.activeTableMapZone !== "list") state.activeTableMapZone = nextZone;
    state.selectedPartyTableCodes = new Set();
    state.tableView = "summary";
    state.tableMove = null;
    if (move.partner) {
      state.tableOrderBalance = null;
      await loadTableOrderBalance(survivor);
    }
  } catch (error) {
    state.partyActionError = moved ? "Saved. Refresh the floor plan."
      : /MERGE_DRAFT/.test(error.message) ? "Finish or clear unsent orders on both tables before combining bills."
      : /MERGE_PROTECTED/.test(error.message) ? "Both bills have payments or item adjustments. Keep these bills separate."
      : /MERGE_DAY/.test(error.message) ? "Both tables must be on the same open business day."
      : /MERGE_LIMIT/.test(error.message) ? "A group can have up to 30 tables and 100 guests."
      : /TABLE_OCCUPIED/.test(error.message) ? "That table is in use. Choose another seat."
      : "Check the latest tables and bills before trying again.";
    if (!moved && !/MERGE_/.test(error.message)) {
      const board = fetchQueenBoardIndex();
      await refreshPartyOperationData(board).catch(() => {});
      if (move.partner) await reconcileDiningRequests(board).catch(() => {});
    }
    if (moved || /PARTY_CHANGED/.test(error.message)) state.tableMove = null;
    reload = moved;
  } finally {
    state.tableMoveSaving = false;
    renderDiningRequests();
    if (reload) {
      queenMessage(move.action === "merge" ? "Tables merged" : move.action === "group" ? "Tables grouped" : "Table moved", "Saved. Refreshing the floor plan.");
      closeTableOrderHistoryModal();
      refreshDiningRequests({ manual: true });
    }
  }
}

function displayCents(amount) {
  return formatRequestMoney(amount / 100);
}

const paymentDialog = document.getElementById("paymentDialog");
const cashInput = document.getElementById("cashReceived");
let tender = null;

function renderTender() {
  const { method, total } = tender;
  const cash = method === "cash";
  paymentDialog.querySelectorAll("[data-tender]").forEach(button => {
    button.setAttribute("aria-pressed", String(button.dataset.tender === method));
  });
  const tip = document.getElementById("paymentTip");
  tip.hidden = cash;
  tip.textContent = method === "card"
    ? "Record only after the card terminal approves the payment."
    : "Select a payment method.";
  document.getElementById("cashPanel").hidden = !cash;
  const received = DiningBill.cashCents(cashInput.value);
  const short = received !== null && received < total;
  const invalid = received === null && cashInput.value !== "";
  const feedback = document.getElementById("cashFeedback");
  feedback.classList.toggle("is-short", invalid || short);
  feedback.querySelector("span").textContent = invalid ? "Enter a valid amount" : short ? "Short by" : "Change";
  feedback.querySelector("strong").textContent = received === null ? "—" : displayCents(Math.abs(received - total));
  cashInput.setAttribute("aria-invalid", String(invalid));
  paymentDialog.querySelector("[type=submit]").disabled = method !== "card" && !(cash && received !== null && !short);
}

function choosePayment({ label, total, rounding = 0, close = false, revision = null }) {
  if (tender || !Number.isSafeInteger(total) || total <= 0) return null;
  tender = { total, revision, method: null };
  paymentDialog.returnValue = "";
  document.getElementById("paymentLocation").textContent = label;
  document.getElementById("paymentAmount").textContent = displayCents(total);
  const detail = document.getElementById("paymentRounding");
  detail.hidden = !rounding;
  detail.textContent = rounding ? `${displayCents(total - rounding)} + ${displayCents(rounding)} split rounding` : "";
  paymentDialog.querySelector("[type=submit]").textContent = close ? "Record & close" : "Record payment";
  cashInput.value = "";
  document.getElementById("cashPresets").innerHTML = DiningBill.cashPresets(total)
    .map(cents => `<button type="button" data-cash="${cents}">${cents === total ? "Exact" : "$" + cents / 100}</button>`).join("");
  renderTender();
  return new Promise(resolve => {
    paymentDialog.addEventListener("close", () => {
      const method = paymentDialog.returnValue;
      tender = null;
      cashInput.value = "";
      resolve(!staffLocked && (method === "cash" || method === "card") ? method : null);
    }, { once: true });
    paymentDialog.showModal();
    paymentDialog.scrollTop = 0;
  });
}

paymentDialog.addEventListener("click", event => {
  if (!tender) return;
  const button = event.target.closest("button");
  if (event.target === paymentDialog || button?.hasAttribute("data-dismiss")) return paymentDialog.close();
  if (button?.dataset.tender) tender.method = button.dataset.tender;
  else if (button?.dataset.cash) cashInput.value = (Number(button.dataset.cash) / 100).toFixed(2);
  else return;
  renderTender();
});
cashInput.addEventListener("focus", () => cashInput.select());
cashInput.addEventListener("input", () => { if (tender) renderTender(); });
cashInput.addEventListener("keydown", event => {
  // Done on a phone keypad should reveal the change, not record a payment.
  if (event.key === "Enter") {
    event.preventDefault();
    cashInput.blur();
  }
});
paymentDialog.addEventListener("submit", event => {
  event.preventDefault();
  if (!tender || !paymentDialog.open) return;
  renderTender();
  if (!paymentDialog.querySelector("[type=submit]").disabled) paymentDialog.close(tender.method);
});

const shareDialog = document.getElementById("splitItemDialog");
let sharing;

function openSplitItem(plan, index) {
  const group = plan.groups[index];
  if (!group?.id || group.cents < 2 || group.owners.some(owner => owner < 0)) return;
  const item = state.tableOrderBalance.items.find(item => Number(item.order_item_id) === group.id);
  const name = queenMenuName(item);
  const position = item.quantity > 1 ? ` · ${group.index + 1} of ${item.quantity}` : "";
  document.getElementById("shareItemName").textContent = `${name}${position} · ${displayCents(group.cents)}`;
  sharing = { plan, index, group, count: Math.max(2, group.owners.length) };
  renderSharePreview();
  shareDialog.showModal();
}

function renderSharePreview() {
  const { group, count } = sharing;
  const each = Math.ceil(group.cents / count);
  const extra = each * count - group.cents;
  shareDialog.querySelector("[data-share-step='-1']").disabled = count <= 1;
  shareDialog.querySelector("[data-share-step='1']").disabled = count >= Math.min(100, group.cents);
  document.getElementById("shareCount").textContent = count === 1 ? "Whole item" : `${count} shares`;
  document.getElementById("sharePreview").innerHTML = `<strong>${count} × ${displayCents(each)} = ${displayCents(each * count)}</strong>
    ${extra ? `<span>Rounding +${displayCents(extra)}</span>` : ""}`;
  const apply = shareDialog.querySelector("[type=submit]");
  apply.disabled = count === group.owners.length;
  apply.textContent = count === 1 ? "Undo split" : `Add ${count} shares`;
}

shareDialog.addEventListener("click", event => {
  const button = event.target.closest("button");
  if (!button || button.disabled || !sharing) return;
  if ("dismiss" in button.dataset) return shareDialog.close();
  if (button.dataset.shareStep) {
    sharing.count += Number(button.dataset.shareStep);
    renderSharePreview();
  }
});
shareDialog.addEventListener("submit", async event => {
  event.preventDefault();
  if (!sharing) return;
  const { plan, index, group, count } = sharing;
  if (plan !== state.tableSplit || state.partyPaymentSaving || count === group.owners.length) return;
  if (group.owners.some(Boolean) && !await queenMessage("Change item split?",
      "This item will be removed from its current bills. Assign its new shares again.", "Change split")) return;
  if (!shareDialog.open || plan !== state.tableSplit || staffLocked) return;
  shareDialog.close();
  DiningBill.divide(group, count);
  renderTableOrderHistoryModal();
  document.querySelector(`[data-split-group="${index}"]`)?.scrollIntoView({ block: "nearest" });
});
shareDialog.addEventListener("close", () => { if (!shareDialog.open) sharing = null; });

// Bill numbers stay visible even when the palette repeats.
function billColor(number) {
  return number < 0 ? "paid" : number ? 1 + (number - 1) % 6 : "none";
}

function renderSplitItems(plan, balance, requests) {
  const items = new Map(balance.items.map(item => [Number(item.order_item_id), item]));
  const sourceFor = billItemSources(requests);
  const active = plan.active + 1;
  return `<div class="split-intro" data-bill-color="${billColor(active)}"><span>Tap to add or move to <b>Bill ${active}</b></span><small>Incl. tax</small></div>
    ${plan.groups.map((group, index) => {
      if (group.owners.every(owner => owner < 0)) return "";
      const item = items.get(group.id);
      const { item: source, tableCode } = sourceFor(item);
      const name = group.id ? escapeHtml(queenMenuName(item)) : "Entire bill";
      const position = item?.quantity > 1 ? ` <small>${group.index + 1} of ${Number(item.quantity)}</small>` : "";
      const title = `${name}${position} ${renderTableOrigin(tableCode, state.tableOrderHistoryPartyId)}${renderOrderItemCustomizations(source?.customizations, source?.note)}`;
      const count = group.owners.length;
      const amount = Math.ceil(group.cents / count);
      const extra = amount * count - group.cents;
      const splitLabel = count === 1 ? "SPLIT ITEM" : "Edit split";
      const edit = group.id && group.cents > 1 && !group.owners.some(o => o < 0)
        ? `<button type="button" data-share-unit="${index}" aria-label="${splitLabel} · ${name}">${splitLabel}</button>` : "";
      const header = count === 1 ? "" : `<div class="piece-heading">
        <span>${title}<small>${displayCents(group.cents)} ÷ ${count}${extra ? ` · Rounding +${displayCents(extra)}` : ""}</small></span>
        ${edit}</div>`;
      return `<section class="split-unit" data-split-group="${index}">
        ${header}
        ${group.owners.map((owner, piece) => {
          const selected = owner === active;
          const text = owner < 0 ? `Paid · Bill ${-owner}` : owner ? `${selected ? "✓ " : ""}Bill ${owner}` : "＋ Add";
          return `<button type="button" class="split-item" data-bill-color="${billColor(owner)}"
              data-bill-unit="${index}" data-piece="${piece}" aria-pressed="${selected}" ${owner < 0 ? "disabled" : ""}>
            <span>${count === 1 ? title : `Share ${piece + 1} / ${count}`}<small class="bill-owner">${text}</small></span>
            <strong>${displayCents(amount)}</strong>
          </button>`;
        }).join("")}
        ${count === 1 ? edit : ""}
      </section>`;
    }).join("")}`;
}

function receivedRounding(balance) {
  return (balance?.payments || []).reduce((sum, payment) => sum + Number(payment.rounding_cents || 0), 0);
}

function renderSplitControls(split, balance, disabled, waiting) {
  const bills = DiningBill.shares(split);
  const bill = bills[split.active];
  const { gross, credit, rounding, unassigned } = DiningBill.amounts(split);
  const started = bills.some(b => b.paid);
  const canReduce = !bills.at(-1).paid && bills.filter(b => !b.paid).length > 1;
  const whole = split.groups.length === 1 && !split.groups[0].id;
  const changed = split.groups.some(group => group.owners.length > 1 || group.owners.some(Boolean));
  const evenLimit = balance.items.filter(item => Number(item.remaining) > 0).length > 100 || credit < split.count;
  const close = bill.credit === credit && !waiting;
  const action = state.partyPaymentSaving ? "Recording…" : state.tableSessionEnding ? "Closing…"
    : !bill.total ? `Add items to Bill ${split.active + 1}`
    : `${close ? "Pay & close" : "Pay Bill " + (split.active + 1)} · ${displayCents(bill.total)}`;
  return `<div class="bill-options">
      <div class="split-toolbar">
        <div class="split-count">
          <button type="button" data-bill-count="-1" aria-label="Fewer bills" ${canReduce ? disabled : "disabled"}>−</button>
          <strong>${split.count} bills</strong>
          <button type="button" data-bill-count="1" aria-label="More bills" ${split.count >= 100 || (whole && !started && split.count >= credit) ? "disabled" : disabled}>+</button>
        </div>
        ${started ? "" : whole ? `<button type="button" data-reset-split ${disabled}>Reset</button>`
          : `<button type="button" data-even ${evenLimit ? "disabled" : disabled}>Split evenly</button>`}
      </div>
      <div class="split-shares" aria-label="Select a bill">
        ${bills.map((b, i) => `<button type="button" data-bill-index="${i}" data-bill-color="${billColor(b.paid ? -1 : i + 1)}" aria-pressed="${split.active === i}"
          ${b.paid ? "disabled" : disabled}>
          <span>${split.active === i ? "✓ " : ""}Bill ${i + 1}${b.paid ? " · Paid" : ""}</span><b>${displayCents(b.total)}</b></button>`).join("")}
      </div>
    </div>
    <div class="bill-checkout split-checkout">
      <div class="split-totals">
        <div>Unassigned <b>${displayCents(unassigned)}</b></div>
        <div>To collect <b>${displayCents(gross)}</b></div>
        ${rounding ? `<small>${displayCents(credit)} + ${displayCents(rounding)} rounding</small>` : ""}
        ${changed && !started && !whole ? `<button type="button" data-reset-split ${disabled}>Reset</button>` : ""}
      </div>
      <button type="button" class="bill-primary" data-record-party-payment ${!bill.total ? "disabled" : disabled}>${action}</button>
    </div>`;
}


function renderBillControls(balance, requests, waiting, hasParty, hasSession) {
  const busy = state.tableOrderBalanceBusy || state.partyPaymentSaving || state.tableSessionEnding || state.adjustmentSavingIds.size;
  const disabled = busy ? "disabled" : "";
  if (hasParty && !balance) {
    return state.tableOrderBalanceBusy ? "<p>Loading bill…</p>"
      : '<button type="button" data-bill-retry>Reload bill</button>';
  }
  const ledger = balance?.ledger_enabled;
  const total = ledger ? Number(balance.total) : buildSimpleBillData(requests).total;
  const paid = Number(balance?.paid || 0);
  const due = ledger ? DiningBill.cents(balance.remaining) : 0;
  if (state.tableSplit && due) return renderSplitControls(state.tableSplit, balance, disabled, waiting);
  const saved = due && DiningBill.resume(balance);
  const amount = saved ? DiningBill.amounts(saved).gross : due;
  const rounding = receivedRounding(balance);
  const sum = buildSimpleBillData(requests);
  const row = (label, value) => `<div class="bill-line"><span>${label}</span><b>${formatRequestMoney(value)}</b></div>`;
  const totals = `<div class="bill-breakdown">
    ${DiningBill.cents(sum.total) === DiningBill.cents(total) ? row("Subtotal", sum.subtotal) + row("Tax", sum.tax) : ""}
    ${paid || !ledger ? row("Total", total) : ""}
    ${paid ? row("Paid", paid) : ""}
    ${rounding ? row("Rounding", rounding / 100) + row("Received", paid + rounding / 100) : ""}
    ${amount > due ? row("Remaining", due / 100) + row("Rounding due", (amount - due) / 100) : ""}
    ${ledger ? `<div class="bill-due"><span>${amount > due ? "To collect" : paid ? "Remaining" : "Total"}</span><strong>${displayCents(amount)}</strong></div>` : ""}
    </div>`;
  if (!due) {
    return `<div class="bill-checkout">${totals}${hasParty || hasSession ? `<button type="button" class="bill-primary" data-close-table ${disabled}>
      ${state.tableSessionEnding ? "Closing…" : "Close table"}</button>` : ""}</div>`;
  }

  const action = state.partyPaymentSaving ? "Recording…" : state.tableSessionEnding ? "Closing…"
    : saved ? `Pay rest · ${displayCents(amount)}` : !waiting ? "Pay & close" : "Record payment";
  const options = saved
    ? `<button type="button" class="split-toggle" data-start-split ${disabled}>Resume split · ${Number(saved.count)} bills</button>`
    : `<div class="split-count">
        <button type="button" disabled aria-label="Fewer bills">−</button>
        <strong>1 bill</strong>
        <button type="button" class="split-toggle" data-start-split ${disabled}><span aria-hidden="true">+</span> Split bill</button>
      </div>`;
  return `<div class="bill-options">${options}</div>
    <div class="bill-checkout">
      ${totals}
      <button type="button" class="bill-primary" data-record-party-payment ${disabled}>${action}</button>
    </div>`;
}

function renderTableOrderHistoryModal() {
  const tableCode = state.tableOrderHistoryTableCode;
  const title = document.getElementById("tableOrderHistoryTitle");
  const meta = document.getElementById("tableOrderHistoryMeta");
  const list = document.getElementById("tableOrderHistoryList");
  const detailButton = document.getElementById("toggleTableOrderHistoryDetails");
  const addButton = document.getElementById("openStaffOrder");
  const layout = document.getElementById("tableBillLayout");
  const paymentSummary = document.getElementById("tableOrderPaymentSummary");
  const manualOrderPanel = document.getElementById("tableManualOrderPanel");
  const ledgerPanel = document.getElementById("tableOrderLedgerPanel");
  if (!tableCode) return;

  const tableRecord = getDiningTableRecord(tableCode);
  const activeParty = tableRecord?.current_party_id ? getDiningParty(tableRecord.current_party_id) : null;
  const partyId = state.tableOrderHistoryPartyId;
  if ((activeParty?.id || null) !== partyId && !state.tableSessionEnding) {
    closeTableOrderHistoryModal();
    return;
  }
  const partyTableCodes = activeParty
    ? getDiningPartyTables(activeParty.id, { activeOnly: true })
        .map((partyTable) => partyTable.table_code)
        .filter(Boolean)
    : state.tableOrderHistoryPartyTableCodes;
  const partyQrs = activeParty ? getDiningPartyQrs(activeParty.id) : [];
  const activeSession = state.partyQrPoolAvailable ? null : getActiveTableSession(tableCode);
  const currentRequests = getCurrentTableSessionRequests(tableCode, activeParty, activeSession);
  const summary = state.tableView === "summary";
  const paying = state.tableView === "payment";
  const ordering = state.staffManualOrderOpen;
  const moving = Boolean(state.tableMove);
  const balance = state.tableOrderBalance;
  state.tableOrderHistoryPartyTableCodes = partyTableCodes;
  if (paymentDialog.open && tender?.revision && balance
      && DiningBill.fingerprint(balance) !== tender.revision) {
    paymentDialog.close();
    state.partyActionError = "Bill changed. Check the balance before paying.";
  }
  if (state.tableSplit && balance && !state.partyPaymentSaving
    && state.tableSplit.fingerprint !== DiningBill.fingerprint(balance)) {
    state.tableSplit = null;
    state.partyActionError = "The balance changed. Review the remaining bill.";
  }
  const split = state.tableSplit;
  if (shareDialog.open && sharing?.plan !== split) shareDialog.close();
  const waiting = countOutstanding(currentRequests);
  const tableLabel = partyTableCodes.length > 1 ? `Tables ${partyTableCodes.join(" + ")}` : `Table ${tableCode}`;
  const tool = state.tableView === "void" ? "Void" : "";
  title.textContent = paying ? `Pay bill · ${tableLabel}` : tool ? `${tableLabel} · ${tool}` : tableLabel;
  const qrLabel = activeParty ? formatDiningQrList(partyQrs)
    : activeSession ? `QR ${String(activeSession.qr_number).padStart(2, "0")}` : "";
  showTableMinutes(activeParty?.created_at || activeSession?.started_at);
  const count = activeParty?.expected_guest_count;
  const guests = count ? `${count} guest${count === 1 ? "" : "s"}` : "";
  meta.textContent = [qrLabel, guests, !summary && waiting ? `${waiting} pending` : ""].filter(Boolean).join(" · ");
  const error = document.getElementById("tableActionError");
  error.textContent = state.partyActionError || state.requestActionError || (ordering ? state.staffMenuError : "");
  error.hidden = !error.textContent;
  const modal = document.querySelector("#tableOrderHistoryModal .table-modal");
  const view = ordering ? "ordering" : moving ? "moving" : state.tableView;
  const viewChanged = modal.dataset.view !== view || modal.classList.contains("is-splitting") !== Boolean(split);
  modal.dataset.view = view;
  modal.className = `table-modal ${getDiningPartyToneClass(partyId, currentRequests)} is-${view}`;
  modal.classList.toggle("is-splitting", Boolean(split));
  if (viewChanged) {
    modal.scrollTop = list.scrollTop = paymentSummary.scrollTop = 0;
  }
  const tableActions = document.getElementById("tableActions");
  const countButton = document.getElementById("editGuestCount");
  const busy = state.sizeSaving || state.partyPaymentSaving || state.tableSessionEnding || state.tableMoveSaving
    || state.staffManualOrderSaving || state.adjustmentSavingIds.size > 0;
  const voidButton = document.getElementById("openTableVoid");
  const backButton = document.getElementById("tableBack");
  const showTools = view === "details" && Boolean(partyId);
  document.getElementById("tableSummaryFooter").hidden = view !== "summary";
  const payButton = document.getElementById("openPayBill");
  payButton.hidden = view !== "summary" || !(activeParty || activeSession);
  layout.hidden = !["summary", "details", "payment"].includes(view);
  addButton.hidden = view !== "summary" || !activeParty;
  if (!addButton.hidden) addButton.textContent = staffOrderLabel();
  detailButton.hidden = view !== "summary";
  tableActions.hidden = countButton.hidden = voidButton.hidden = !showTools;
  document.getElementById("tableTools").hidden = view !== "summary" && !showTools;
  backButton.hidden = view === "summary";
  backButton.setAttribute("aria-label", split ? "Back to Pay bill"
    : paying || view === "details" || ordering ? "Back to table" : "Back to details");
  for (const button of [addButton, payButton, detailButton, ...tableActions.children, voidButton, countButton, backButton]) button.disabled = busy;
  if (!layout.hidden) {
    paymentSummary.hidden = !paying;
    const oldShares = paymentSummary.querySelector(".split-shares");
    const shareOffset = oldShares?.scrollLeft || 0;
    const lastActive = oldShares?.querySelector('[aria-pressed="true"]')?.dataset.billIndex;
    paymentSummary.innerHTML = !paying ? "" : renderBillControls(balance, currentRequests, waiting, activeParty, activeSession);
    const shareList = paymentSummary.querySelector(".split-shares");
    if (shareList) {
      shareList.scrollLeft = shareOffset;
      const selected = shareList.querySelector('[aria-pressed="true"]');
      if (selected && lastActive !== selected.dataset.billIndex) {
        shareList.scrollLeft += selected.getBoundingClientRect().left - shareList.getBoundingClientRect().left
          - (shareList.clientWidth - selected.offsetWidth) / 2;
      }
    }
    if (split && balance) list.innerHTML = renderSplitItems(split, balance, currentRequests);
    else if (summary || paying) {
      const receipt = renderTableSummary(currentRequests, balance, summary && activeParty && !busy);
      list.innerHTML = receipt.html;
      if (summary) {
        document.getElementById("tableSummaryAmounts").innerHTML = renderTableSummaryAmounts(receipt.total, balance, activeParty);
        payButton.textContent = balance?.ledger_enabled && Number(balance.paid) > 0 && Number(balance.remaining) === 0
          ? "View bill" : "Pay";
      }
    } else list.innerHTML = renderTableDetails(currentRequests, balance);
  }
  renderTableMove();
  // Preserve text composition, keyboard and scroll during unrelated realtime refreshes.
  if (!ordering) manualOrderPanel.replaceChildren();
  else if (viewChanged || !manualOrderPanel.querySelector(".staff-order-panel")
      || manualOrderPanel.dataset.menuRevision !== state.staffMenuRevision
      || manualOrderPanel.dataset.menuLanguage !== state.menuLanguage
      || Boolean(manualOrderPanel.dataset.saving) !== state.staffManualOrderSaving) {
    renderStaffManualOrderPanel();
  }
  ledgerPanel.innerHTML = view === "void" ? renderTableCorrections(balance, currentRequests) : "";
}

function hasStaffOrderDraft() {
  return Object.keys(state.staffManualCart).length > 0 || Boolean(state.staffManualNote.trim());
}

function staffOrderLabel() {
  return hasStaffOrderDraft() ? "Resume order" : "+ Add order";
}

function openTableOrderHistoryModal(tableCode) {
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
  // A table can be reused by new guests. Resume only this party's unsent order.
  const draft = state.staffOrderDrafts.get(state.tableOrderHistoryPartyId);
  state.staffOrderDrafts.delete(state.tableOrderHistoryPartyId);
  state.staffManualCart = draft?.cart || {};
  state.staffItemNotes = draft?.itemNotes || {};
  state.staffManualNote = draft?.note || "";
  state.staffOrderAttempt = draft?.attempt || null;
  state.tableOrderHistoryPartyTableCodes = partyTableCodes;
  state.tableOrderBalance = null;
  state.tableView = "summary";
  state.tableSplit = null;
  document.getElementById("tableOrderHistoryList").scrollTop = 0;
  document.querySelector("#tableOrderHistoryModal .table-modal").scrollTop = 0;
  renderTableOrderHistoryModal();
  const modal = document.getElementById("tableOrderHistoryModal");
  modal?.classList.add("is-open");
  modal?.setAttribute("aria-hidden", "false");
  document.getElementById("closeTableOrderHistoryModal").focus({ preventScroll: true });
  if (activeParty?.id) {
    loadTableOrderBalance(activeParty.id);
  }
}

function dismissTableOrderHistoryModal() {
  closeTableOrderHistoryModal({ keepDraft: true });
}

function closeTableOrderHistoryModal({ keepDraft = false } = {}) {
  if (state.sizeSaving || state.tableMoveSaving || state.tableSessionEnding || state.partyPaymentSaving || state.staffManualOrderSaving || state.adjustmentSavingIds.size) return;
  if (keepDraft && state.tableOrderHistoryPartyId && hasStaffOrderDraft()) {
    state.staffOrderDrafts.set(state.tableOrderHistoryPartyId, {
      cart: state.staffManualCart, itemNotes: state.staffItemNotes,
      note: state.staffManualNote, attempt: state.staffOrderAttempt
    });
  }
  if (paymentDialog.open) paymentDialog.close();
  if (guestDialog.open && guestStep?.partyId) guestDialog.close();
  if (shareDialog.open) shareDialog.close();
  if (correctionDialog.open && pendingCorrection?.action === "void") correctionDialog.close();
  state.tableOrderHistoryTableCode = null;
  state.tableSplit = null;
  state.tableOrderBalanceBusy = false;
  state.tableOrderHistoryPartyId = null;
  state.tableOrderHistoryPartyTableCodes = [];
  state.tableOrderBalance = null;
  state.staffManualOrderOpen = false;
  state.staffMenuQuery = "";
  state.staffMenuCategory = "All";
  state.staffManualCart = {};
  state.staffItemNotes = {};
  state.staffManualNote = "";
  state.staffOrderAttempt = null;
  clearTimeout(tableMinuteTimer);
  state.tableView = "summary";
  state.tableMove = null;
  state.staffCartOpen = false;
  document.getElementById("tableManualOrderPanel").replaceChildren();
  const modal = document.getElementById("tableOrderHistoryModal");
  modal?.classList.remove("is-open");
  modal?.setAttribute("aria-hidden", "true");
}

function closeQrAssignmentModal() {
  if (state.partySetupSaving) return;
  const modal = document.getElementById("qrAssignmentModal");
  state.selectedPartyTableCodes = new Set();
  modal?.classList.remove("is-open");
  modal?.setAttribute("aria-hidden", "true");
  renderTableMap();
}

function renderQrAssignmentOptions() {
  const options = document.getElementById("qrAssignmentOptions");
  const empty = document.getElementById("qrAssignmentEmpty");
  const meta = document.getElementById("qrAssignmentMeta");
  const tableCodes = [...state.selectedPartyTableCodes];
  const available = Array.from({ length: DINING_QR_COUNT }, (_, i) => i + 1)
    .filter(number => !getActiveDiningPartyQr(number));
  meta.textContent = `${tableCodes.length > 1 ? "Tables" : "Table"} ${getSelectedPartyTableLabel(tableCodes)}`;
  empty.hidden = available.length > 0;
  const buttons = available.map(number => `
    <button class="qr-assignment-option" type="button" data-select-party-qr="${number}" aria-haspopup="dialog">
      QR ${String(number).padStart(2, "0")}
    </button>`).join("");
  if (options.innerHTML !== buttons) options.innerHTML = buttons;
}

function openQrAssignmentModal() {
  const tableCodes = [...state.selectedPartyTableCodes];
  if (tableCodes.length < 1 || state.partySetupSaving) return;
  if (!state.partyQrPoolAvailable) {
    state.partyActionError = "Table assignment is unavailable. Refresh or contact your manager.";
    renderDiningRequests();
    return;
  }
  renderQrAssignmentOptions();
  const modal = document.getElementById("qrAssignmentModal");
  modal?.classList.add("is-open");
  modal?.setAttribute("aria-hidden", "false");
  modal.querySelector(".table-modal").scrollTop = 0;
  document.getElementById("closeQrAssignmentModal").focus({ preventScroll: true });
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
    signal: AbortSignal.timeout?.(25000),
    body: JSON.stringify(payload)
  });
  const responseText = await response.text();
  if (!response.ok) {
    const error = new Error(`${functionName} failed (${response.status}): ${responseText}`);
    error.status = response.status;
    try {
      const details = JSON.parse(responseText);
      error.code = details.code;
      error.rpcReason = details.message;
    } catch { /* Keep the HTTP status for non-JSON gateway errors. */ }
    throw error;
  }
  return responseText ? JSON.parse(responseText) : null;
}

const businessDayButton = document.getElementById("businessDayButton");
let businessDayRefreshId = 0;
let businessDayBusy = false;

function canPrepareClosing(day) {
  return day?.status === "OPEN" && day.can_seat === true && day.can_manage === true
    && day.can_open === false && day.business_date === day.target_date && Number.isSafeInteger(day.id) && day.id > 0;
}

function displayBusinessDay(day) {
  const status = document.getElementById("businessDayStatus");
  const action = document.getElementById("businessDayAction");
  businessDayButton.disabled = businessDayBusy;
  action.hidden = false;
  if (!day) {
    state.businessDay = null;
    businessDayButton.dataset.state = "unknown";
    status.textContent = "Business Day unavailable";
    action.textContent = "Retry";
    return;
  }
  const previous = state.businessDate;
  const previousId = state.businessDay?.id;
  state.businessDay = day;
  state.businessDate = day.business_date;
  const open = day.status === "OPEN" && day.can_seat;
  businessDayButton.dataset.state = open ? "open" : day.can_open ? "ready" : "closed";
  const label = open ? "Open" : day.can_open ? "Not open" : "Closed";
  status.textContent = `${label} · ${day.can_open ? day.target_date : day.business_date}`;
  action.hidden = !day.can_open && !canPrepareClosing(day);
  action.textContent = day.can_open ? (day.can_manage ? "Open day · 오픈" : "Details")
    : day.has_draft ? "Resume · 마감 계속" : "Close day · 마감 준비";

  if ((!open || (previousId && previousId !== day.id)) && !state.partySetupSaving) {
    if (guestDialog.open && !guestStep?.partyId) guestDialog.close();
    if (state.selectedPartyTableCodes.size) {
      state.selectedMapTableCode = null;
      closeQrAssignmentModal();
    }
  }

  // Follow a newly opened date unless staff are browsing older orders.
  if (previous !== state.businessDate) {
    // A closed store can have a last ledger date older than the live window.
    const current = day.target_date || state.businessDate;
    if (state.orderHistoryDate === previous) state.orderHistoryDate = current;
    if (state.servedOrderHistoryDate === previous) state.servedOrderHistoryDate = current;
    renderPastOrderHistory();
    renderServedOrderHistory();
  }
}

async function refreshBusinessDay({ review = false } = {}) {
  const refreshId = ++businessDayRefreshId;
  try {
    const day = await callQueenDiningRpc(review ? "review_dining_business_day" : "get_current_dining_business_day", {
      p_branch: QR_STORE
    });
    if (!day?.business_date || !["OPEN", "CLOSED"].includes(day.status)) throw new Error("Missing business day");
    if (refreshId === businessDayRefreshId) displayBusinessDay(day);
    return day;
  } catch (error) {
    if (refreshId === businessDayRefreshId) displayBusinessDay(null);
    console.error("Business Day refresh failed", error);
    return null;
  }
}

// The ledger rolls at 06:00 Toronto time. Only the reminder starts at 17:00.
// A tablet left open through the afternoon uses the existing UI timer, and
// a sleeping tablet checks again when it returns to the foreground.
let openingReviewDate = "";
let floorReady = false;

function canShowOpeningReview() {
  const gate = document.getElementById("shiftStartGate");
  return floorReady && !staffLocked && !document.hidden && navigator.onLine !== false
    && (gate.hidden || (!gate.disabled && !gate.dataset.visualOnly))
    && !document.querySelector("dialog[open], [aria-hidden='false'].is-open, input:focus, textarea:focus");
}

function offerBusinessDayOpening(now = new Date()) {
  const day = state.businessDay;
  if (businessDayBusy || !day?.can_open || !day.can_manage || day.target_date === openingReviewDate
      || !canShowOpeningReview() || day.target_date !== getBusinessDateValue(now)) return;
  const hour = Number(torontoClock.formatToParts(now).find(part => part.type === "hour").value);
  if (hour >= 6 && hour < 17) return;
  return manageBusinessDay({ automaticDate: day.target_date });
}

function businessDayPrompt(day) {
  const date = day.target_date;
  const weekday = new Intl.DateTimeFormat("en-CA", { weekday: "long", timeZone: "UTC" })
    .format(new Date(date + "T00:00:00Z"));
  const heading = `${branchLabel} · ${weekday}, ${date}`;
  if (!day.can_open) return {
    title: heading,
    message: day.can_seat ? "This business day is already open."
      : "This business day is closed. The next date starts at 6 AM Toronto time."
  };
  if (day.sold_out !== undefined && (!Array.isArray(day.sold_out) ||
      day.sold_out.some(item => !Number.isSafeInteger(item?.id) || item.id < 1))) return {
    title: heading, message: "Could not verify the sold-out menu. Refresh Queen and try again."
  };
  if (day.can_seat || (day.status === "OPEN" && day.business_date >= date)
    || !Array.isArray(day.previous_days) || day.previous_days.some(previous =>
      !Array.isArray(previous?.parties) || !/^\d{4}-\d{2}-\d{2}$/.test(previous.business_date)
      || previous.business_date >= date || !Number.isFinite(previous.total) || !Number.isFinite(previous.paid)
      || previous.parties.some(party => !Array.isArray(party?.tables) || !Number.isFinite(party.remaining)
        || !Number.isSafeInteger(party.id) || party.id < 1))) return {
    title: heading, message: "Could not verify the previous tables. Refresh Queen and try again."
  };

  const parties = day.previous_days.flatMap(previous => previous.parties);
  const tableCount = parties.reduce((sum, party) => sum + party.tables.length, 0);
  const due = parties.filter(party => party.remaining > 0);
  const cents = amount => Math.round(amount * 100);
  const mismatch = previous => previous.parties.some(party => party.remaining < 0)
    || cents(previous.total) - cents(previous.paid) !== previous.parties.reduce(
      (sum, party) => sum + cents(party.remaining), 0);
  const blocked = day.previous_days.some(mismatch);
  const review = document.createElement("section");
  review.className = "opening-review";
  const groups = day.previous_days.map(previous => {
    const rows = previous.parties.map(party => {
      const code = party.tables.join(" + ");
      const label = code ? `Table ${escapeHtml(code)}` : `Party #${party.id}`;
      const balance = party.remaining !== 0 ? `${formatRequestMoney(party.remaining)} due` : "No balance";
      const payment = party.remaining > 0 && day.can_manage && !blocked ? `
        <select data-review-payment="${party.id}" autocomplete="off" aria-label="${label} · Payment already received">
          <option value="">미선택 · Select if paid</option>
          <option value="card">카드로 받음 · Card</option>
          <option value="cash">현금으로 받음 · Cash</option>
        </select>` : "";
      return `<li><button type="button" data-review-party="${party.id}" ${code ? "" : "disabled"}
        class="${party.remaining !== 0 ? "has-balance" : ""}"><strong>${label}</strong><span>${balance}</span></button>${payment}</li>`;
    });
    const inconsistent = mismatch(previous);
    if (!rows.length && !inconsistent) return "";
    return `<div class="opening-group"><time>${escapeHtml(previous.business_date)}</time>
      <ul>${rows.join("")}</ul>${inconsistent ? '<p class="has-balance">Payments still need to be reconciled for this date.</p>' : ""}
    </div>`;
  }).join("");
  const note = !day.can_manage ? "Ask a manager to open the business day."
    : blocked ? "결제 내역을 먼저 확인해 주세요. Review outstanding bills in Tables."
    : due.length ? "이미 잔액 전부를 받은 경우에만 결제 수단을 선택하세요. 미결제나 분할 결제는 테이블을 눌러 확인하세요.\nOnly record payments already received in full. Tap a table for unpaid or split bills."
    : parties.length ? "오픈하면 아래 테이블이 모두 종료되고 QR이 해제됩니다."
    : "No open tables from previous days.";
  const handover = day.handover;
  const notes = handover && handover.business_date < date && (handover.needs || handover.notes) ? `
    <section class="opening-handover">
      <h4>인수인계 · ${escapeHtml(handover.business_date)}</h4>
      ${handover.needs ? `<strong>필요한 것 · Restock</strong><p>${escapeHtml(handover.needs)}</p>` : ""}
      ${handover.notes ? `<strong>특이사항 · Notes</strong><p>${escapeHtml(handover.notes)}</p>` : ""}
    </section>` : "";
  review.innerHTML = `<h4>Previous tables · 이전 테이블 <b>${tableCount}</b></h4>
    <p class="${blocked || due.length ? "has-balance" : ""}">${note}</p>${groups}${notes}`;
  // Viewing a bill dismisses the review. Reopening always fetches fresh balances.
  review.addEventListener("click", event => {
    const button = event.target.closest("[data-review-party]");
    if (!button || staffLocked) return;
    const party = parties.find(row => row.id === Number(button.dataset.reviewParty));
    review.closest("dialog").close();
    document.querySelector('[data-queen-tab="tables"]').click();
    const code = party?.tables[0];
    if (code && getDiningTableRecord(code)?.current_party_id === party.id) openTableOrderHistoryModal(code);
    else void refreshDiningRequests();
  });
  if (!day.can_manage) return { title: "Manager required", message: heading, review };
  if (!blocked && day.sold_out?.length) review.append(queenMenuNotes.openingReview(day.sold_out));
  return {
    title: "Open day · 영업 시작", message: heading, date, review, due, blocked,
    action: parties.length ? "Close all & open\n전날 테이블 종료 후 오픈" : "Open day · 오픈하기"
  };
}

function reviewedOpeningPayments(prompt) {
  if (prompt.blocked || !prompt.action) return null;
  const payments = {};
  for (const party of prompt.due) {
    const method = prompt.review.querySelector(`[data-review-payment="${party.id}"]`)?.value;
    if (method !== "card" && method !== "cash") return null;
    payments[party.id] = method;
  }
  return payments;
}

async function confirmOpening(prompt) {
  const { review, due } = prompt;
  while (!staffLocked) {
    const result = queenMessage(prompt.title, prompt.message, prompt.action, review);
    const dialog = review?.closest("dialog");
    dialog?.classList.add("queen-opening");
    if (dialog && prompt.action) {
      dialog.querySelector("[data-dismiss]").textContent = "Later · 나중에";
      const button = dialog.querySelector(".is-primary");
      const update = () => {
        button.disabled = !reviewedOpeningPayments(prompt);
        button.textContent = due.length && !button.disabled
          ? "결제 기록 · 모두 닫고 오픈\nRecord payments & open" : prompt.action;
      };
      update();
      dialog.addEventListener("change", update);
      // This review can be the first screen. Use an actual tap to unlock
      // sound, keeping the normal shift screen as the fallback on failure.
      if (!document.getElementById("shiftStartGate").hidden) {
        dialog.addEventListener("click", startQueenShift, { capture: true, once: true });
      }
    }
    if (!await result || staffLocked) return null;
    const payments = reviewedOpeningPayments(prompt);
    if (!payments || !due.length) return payments;
    const lines = due.map(party => {
      const table = party.tables.length ? `Table ${party.tables.join(" + ")}` : `Party #${party.id}`;
      const method = payments[party.id] === "card" ? "Card · 카드" : "Cash · 현금";
      return `${table}   ${formatRequestMoney(party.remaining)}   ${method}`;
    });
    if (await queenMessage("결제 기록 확인 · Confirm payments",
      [prompt.message, "", ...lines, "", "이미 받은 결제로 기록하고 이전 테이블을 모두 종료합니다.",
        "Record these payments as received, close all previous tables and open the day?"].join("\n"),
      "기록 후 오픈 · Confirm")) return payments;
    // Back to the review with selections intact. Nothing has been written.
  }
  return null;
}

async function manageBusinessDay({ automaticDate } = {}) {
  if (businessDayBusy || staffLocked) return;
  const closingId = canPrepareClosing(state.businessDay) ? state.businessDay.id : null;
  businessDayBusy = true;
  businessDayButton.disabled = true;
  try {
    const day = await refreshBusinessDay({ review: true });
    if (staffLocked) return;
    if (!day) return await queenMessage("Business day unavailable", "Check the connection and retry.");
    // Another device may already have opened, or staff may have started a payment.
    if (automaticDate && (!day.can_open || !day.can_manage || day.target_date !== automaticDate
        || !canShowOpeningReview())) return;
    // Tapping "Open day" cannot become a close action after another tablet opens.
    if (!automaticDate && day.id === closingId && canPrepareClosing(day)) return await QueenClosing.show(day);
    const prompt = businessDayPrompt(day);
    const review = prompt.review;
    if (review && automaticDate) openingReviewDate = automaticDate;
    const payments = await confirmOpening(prompt);
    if (!payments || staffLocked) return;
    const available = day.sold_out?.length && Object.fromEntries(Array.from(review.querySelectorAll("input:checked"),
      input => [input.name, input.value === "yes"]));
    const withPayments = prompt.due.length > 0;
    const result = await callQueenDiningRpc(withPayments ? "open_dining_day_with_payments" : "open_dining_business_day", {
      p_branch: QR_STORE, p_business_date: prompt.date, p_previous_days: day.previous_days,
      ...(withPayments ? { p_payments: payments, p_menu_available: available || {} }
        : available && { p_menu_available: available })
    });
    if (result?.business_date !== prompt.date || result.status !== "OPEN") {
      throw new Error("Unexpected business day response");
    }
    if (available) void loadDiningStaffMenu({ force: true });
    await Promise.all([refreshBusinessDay(), refreshDiningRequests()]);
    if (!staffLocked) await queenMessage(`Opened · ${prompt.date}`, `${branchLabel} is ready for seating.`);
  } catch (error) {
    await refreshBusinessDay();
    if (staffLocked) return;
    const message = /BALANCE_REMAINING/.test(error.message) ? "Settle unpaid tables, then try opening again."
      : /BUSINESS_DAY_PAYMENT_REVIEW/.test(error.message) ? "Check the payment method for each outstanding table and try again."
      : /BUSINESS_DAY_PAYMENT_SPLIT/.test(error.message) ? "A bill has over 100 items. Use Split bill in Tables, then reopen the review."
      : /BUSINESS_DAY_MENU_CHANGED/.test(error.message) ? "The sold-out menu changed. Review it and try opening again."
      : /BUSINESS_DAY_TABLES_ACTIVE/.test(error.message) ? "All tables and QR sessions must be closed before opening."
      : /BUSINESS_DATE_CHANGED|BUSINESS_DAY_ALREADY_OPEN|BUSINESS_DAY_TABLES_CHANGED/.test(error.message)
        ? "The date or tables changed. Review the current business day and try again."
      : error.status === 403 ? "A manager PIN is required for this location."
      : "Check the current business day before trying again.";
    await queenMessage("Business day not confirmed", message);
  } finally {
    businessDayBusy = false;
    businessDayButton.disabled = false;
  }
}

businessDayButton.addEventListener("click", () => manageBusinessDay());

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

function previousStaffMenuItems() {
  const available = new Map(state.staffMenuItems.map(item => [String(item.id), item]));
  const previous = new Map();
  const add = (id, quantity, status) => {
    const item = available.get(String(id).replace(/^menu-/, ""));
    if (item && Number(quantity) > 0 && status !== "canceled") previous.set(item.id, item);
  };
  const ledger = state.tableOrderBalance;
  if (ledger?.ledger_enabled) {
    for (const row of ledger.items) add(row.menu_id, row.quantity, row.status);
  } else {
    for (const r of state.diningRequests) {
      if (r.party_id !== state.tableOrderHistoryPartyId || r.kind !== "order" || r.status === "canceled") continue;
      for (const row of getServiceItems(r)) add(row.menuId ?? row.menu_id, row.quantity, row.status);
    }
  }
  return [...previous.values()].reverse().sort((a, b) => Number(orderItemType(b) === "drink") - Number(orderItemType(a) === "drink"));
}

function staffMenuRows(items) {
  return items.map(item => {
    const quantity = Number(state.staffManualCart[item.id] || 0);
    const note = state.staffItemNotes[item.id] || "";
    const name = queenMenuName(item, `Menu ${item.id}`);
    const secondary = DiningMenuSearch.secondary(item, name, state.staffMenuQuery, state.menuLanguage);
    return `
      <div class="staff-order-result" data-menu-type="${orderItemType(item)}" data-staff-menu-row="${item.id}">
        <div class="staff-order-result-copy">
          <strong>${escapeHtml(name)} <b>${formatRequestMoney(item.price)}</b></strong>
          ${item.sold_out ? '<span class="sold-out-label">품절 · Sold out</span>' : ""}
          ${secondary ? `<small>${escapeHtml(secondary)}</small>` : ""}
        </div>
        <div class="staff-order-stepper">
          <button type="button" data-staff-menu-decrement="${item.id}" aria-label="Remove one ${escapeHtml(name)}"
            ${!quantity || state.staffManualOrderSaving ? "disabled" : ""}>−</button>
          <span>${quantity}</span>
          <button type="button" data-staff-menu-increment="${item.id}" aria-label="Add one ${escapeHtml(name)}"
            ${quantity >= 50 || state.staffManualOrderSaving ? "disabled" : ""}>+</button>
        </div>
        <input class="staff-order-note" type="text" data-staff-item-note="${item.id}" maxlength="500"
          value="${escapeHtml(note)}" placeholder="Item note · 덜 맵게, 양파 빼기"
          aria-label="Item note for ${escapeHtml(name)}" enterkeyhint="done" autocomplete="off">
      </div>`;
  }).join("");
}

function refreshStaffMenuSearchResults(fromCart = null) {
  const rows = document.getElementById("staffManualMenuResults");
  if (!rows) return;
  // A query temporarily spans the full menu, including from Ordered here.
  // Clearing it restores the browsing category without resetting the cart.
  const searching = !!state.staffMenuQuery.trim();
  const category = searching ? "All" : state.staffMenuCategory;
  for (const tab of rows.parentElement?.querySelectorAll("[data-staff-menu-category]") || []) {
    tab.setAttribute("aria-pressed", String(tab.dataset.staffMenuCategory === category));
  }
  const previous = searching ? [] : previousStaffMenuItems();
  const repeat = category === "Ordered here";
  const items = DiningMenuSearch.filter(repeat ? previous : state.staffMenuItems, state.staffMenuQuery, repeat ? "All" : category);
  const quick = !repeat && !searching
    ? previous.filter(item => items.includes(item) && orderItemType(item) === "drink") : [];
  const rest = quick.length ? items.filter(item => !quick.includes(item)) : items;
  // Keep the active search and category when a cart item falls outside them.
  const extra = fromCart && !items.some(item => item.id === fromCart.id);
  rows.innerHTML = (extra ? `<h4 data-from-cart>From cart</h4>${staffMenuRows([fromCart])}` : "")
    + (quick.length ? `<h4>Drinks ordered here</h4>${staffMenuRows(quick)}` : "")
    + (rest.length ? `<h4>${escapeHtml(searching ? "All menus" : category === "All" ? "Menu" : category)} · ${rest.length}</h4>${staffMenuRows(rest)}` : "")
    + (!items.length ? '<p class="table-option-empty">No matches. Try a shorter search.</p>' : "");
  rows.scrollTop = 0;
}

function showStaffCartItem(id) {
  const item = state.staffMenuItems.find(entry => entry.id === Number(id));
  if (!item || !state.staffManualCart[id]) return;
  // Finish any IME composition before selecting a row. The final input
  // event can replace the entire list while the keyboard is closing.
  document.getElementById("staffManualMenuSearch")?.blur();
  const results = document.getElementById("staffManualMenuResults");
  const selector = `[data-staff-menu-row="${item.id}"]`;
  let row = results.querySelector(selector);
  if (!row || results.querySelector("[data-from-cart]")) {
    refreshStaffMenuSearchResults(item);
    row = results.querySelector(selector);
  }
  if (!row) return;
  results.querySelector(".is-cart-target")?.classList.remove("is-cart-target");
  row.classList.add("is-cart-target");
  row.tabIndex = -1;
  row.focus({ preventScroll: true });
  positionStaffCartTarget(row);
}

// Some mobile browsers refuse focus on non-input elements. Keep the target
// through keyboard resizes and scroll only the two lists, never the popup.
function positionStaffCartTarget(row) {
  if (!row.isConnected || !row.clientHeight) return;
  const input = row.querySelector("[data-staff-item-note]");
  const typing = document.activeElement === input;
  if (!typing && !row.classList.contains("is-cart-target")) return;
  const results = row.parentElement;
  const view = results.getBoundingClientRect();
  const target = row.offsetHeight <= view.height ? row : typing ? input : row.querySelector(".staff-order-stepper");
  const controls = target.getBoundingClientRect();
  results.scrollTop += controls.top - view.top - (view.height - controls.height) / 2;
  if (!state.staffCartOpen) revealStaffCartLine(row.dataset.staffMenuRow);
}

function staffCartItems() {
  return state.staffMenuItems.filter(item => state.staffManualCart[item.id] > 0);
}

function unavailableStaffCartIds() {
  const available = new Set(state.staffMenuItems.map(item => String(item.id)));
  return Object.keys(state.staffManualCart).filter(id => !available.has(id));
}

function staffCartPreviewRows(items) {
  return items.map(item => {
    const quantity = state.staffManualCart[item.id];
    const name = queenMenuName(item, `Menu ${item.id}`);
    return `<li data-cart-item="${item.id}"${state.staffItemNotes[item.id]?.trim() ? " data-has-note" : ""}>
      <button type="button" data-show-cart-item="${item.id}" aria-controls="staffManualMenuResults"
        aria-label="Show ${escapeHtml(name)} in menu, quantity ${quantity}">
        <b>${quantity}×</b><span>${item.sold_out ? "품절 · " : ""}${escapeHtml(name)}</span>
        <strong>${displayCents(DiningBill.cents(item.price) * quantity)}</strong>
      </button>
    </li>`;
  }).join("");
}

function revealStaffCartLine(id) {
  const lines = document.querySelector("#staffCartPreview ul");
  const line = lines.querySelector(`[data-cart-item="${CSS.escape(id)}"]`);
  if (!line) return;
  lines.querySelector(".is-changed")?.classList.remove("is-changed");
  line.classList.add("is-changed");
  if (line.offsetTop < lines.scrollTop) lines.scrollTop = line.offsetTop;
  else if (line.offsetTop + line.offsetHeight > lines.scrollTop + lines.clientHeight) {
    lines.scrollTop = line.offsetTop + line.offsetHeight - lines.clientHeight;
  }
}

function refreshStaffCart(changedId) {
  const items = staffCartItems();
  const count = items.reduce((sum, item) => sum + state.staffManualCart[item.id], 0);
  const subtotal = items.reduce((sum, item) => sum + DiningBill.cents(item.price) * state.staffManualCart[item.id], 0);
  const preview = document.getElementById("staffCartPreview");
  preview.hidden = !count;
  preview.querySelector("h4").textContent = `In cart · ${count}`;
  preview.querySelector("ul").innerHTML = staffCartPreviewRows(items);
  if (changedId && !state.staffCartOpen) revealStaffCartLine(changedId);
  const cart = document.getElementById("staffCartBar");
  const limit = count > 100 || items.length > 60;
  const unavailable = unavailableStaffCartIds();
  cart.innerHTML = `
    <button type="button" data-toggle-cart aria-expanded="${state.staffCartOpen}">
      ${state.staffCartOpen ? "Back to menu" : state.staffManualNote ? "Cart/Note ✓" : "Cart / Note"}</button>
    ${unavailable.length
      ? `<button type="button" class="party-pay-btn" data-remove-unavailable>Remove unavailable (${unavailable.length})</button>`
      : `<button type="button" class="party-pay-btn" data-submit-staff-order
          ${!count || limit || state.staffManualOrderSaving ? "disabled" : ""}>
          ${state.staffManualOrderSaving ? "Adding…" : limit ? "Max 60 lines / 100 items" : count ? `Add ${count} · ${displayCents(subtotal)}` : "Add items"}</button>`}`;
  const review = document.getElementById("staffCartRows");
  review.innerHTML = staffMenuRows(items) || '<p class="table-option-empty">Your cart is empty.</p>';
  document.querySelector("[data-clear-staff-order]").hidden = !count;
}

function renderStaffManualOrderPanel() {
  const panel = document.getElementById("tableManualOrderPanel");
  panel.dataset.saving = state.staffManualOrderSaving ? "yes" : "";
  panel.dataset.menuRevision = state.staffMenuRevision;
  panel.dataset.menuLanguage = state.menuLanguage;
  if (!state.staffMenuItems.length) {
    panel.innerHTML = `<p class="table-option-empty">${escapeHtml(state.staffMenuError
      || (state.staffMenuLoaded ? "No available menu items." : "Loading staff menu…"))}</p>`;
    return;
  }
  const menuCategories = [...new Set(state.staffMenuItems.map(item => item.category || "Uncategorized"))];
  const isDrinkCategory = category => /drink/i.test(category);
  const categories = [
    "All", ...menuCategories.filter(isDrinkCategory),
    ...(previousStaffMenuItems().length ? ["Ordered here"] : []),
    ...menuCategories.filter(category => !isDrinkCategory(category))
  ];
  if (!categories.includes(state.staffMenuCategory)) state.staffMenuCategory = "All";
  panel.innerHTML = `
    <section class="staff-order-panel" aria-label="Add order">
      <div id="staffMenuBrowse">
        <input class="staff-order-search" id="staffManualMenuSearch" type="search"
          value="${escapeHtml(state.staffMenuQuery)}" placeholder="Search all · 한글 / EN / ㅊㅋ"
          autocomplete="off" autocapitalize="off" spellcheck="false" enterkeyhint="search" aria-label="Search staff menu">
        <div class="staff-order-categories" aria-label="Menu categories">
          ${categories.map(category => `<button class="staff-order-category" type="button"
            aria-pressed="${category === state.staffMenuCategory}" data-staff-menu-category="${escapeHtml(category)}">${escapeHtml(category)}</button>`).join("")}
        </div>
        <div class="staff-order-results" id="staffManualMenuResults"></div>
        <aside id="staffCartPreview" aria-label="Items in this order" hidden>
          <h4 aria-live="polite"></h4>
          <ul></ul>
        </aside>
      </div>
      <div id="staffCartReview" hidden>
        <input class="staff-order-note" id="staffManualNote" type="text" maxlength="1000"
          value="${escapeHtml(state.staffManualNote)}" placeholder="Whole order note" aria-label="Manual order note"
          enterkeyhint="done" autocomplete="off">
        <div class="staff-order-cart-head"><h4>Review order</h4><button type="button" data-clear-staff-order>Clear cart</button></div>
        <div class="staff-order-results" id="staffCartRows"></div>
      </div>
      <div class="staff-order-cart" id="staffCartBar"></div>
    </section>`;
  refreshStaffMenuSearchResults();
  setStaffCartView(state.staffCartOpen);
  panel.inert = state.staffManualOrderSaving;
}

function setStaffCartView(review) {
  state.staffCartOpen = review;
  document.getElementById("staffMenuBrowse").hidden = review;
  document.getElementById("staffCartReview").hidden = !review;
  refreshStaffCart();
}

function renderPaymentItems(items, saving) {
  return `<div class="payment-allocation-list">
    ${items.filter(item => Number(item.remaining) > 0).map(item => `
      <label class="payment-allocation-row">
        <input type="checkbox" data-payment-item="${Number(item.order_item_id)}"
          ${state.uncheckedPaymentItems.has(Number(item.order_item_id)) ? "" : "checked"} ${saving ? "disabled" : ""} />
        <span>${Number(item.quantity)}× ${escapeHtml(queenMenuName(item, "Item"))}
          ${item.request_id ? `<small>Order #${escapeHtml(item.request_id)}</small>` : ""}</span>
        <strong>${escapeHtml(formatRequestMoney(item.remaining))}</strong>
      </label>
    `).join("")}
  </div>`;
}

function selectedPaymentItems(items) {
  const allocations = items.filter(item => Number(item.remaining) > 0
    && !state.uncheckedPaymentItems.has(Number(item.order_item_id)))
    .map(item => ({ orderItemId: Number(item.order_item_id), amount: Number(item.remaining) }));
  return allocations;
}

function renderTableCorrections(balance, requests) {
  if (!balance) return state.tableOrderBalanceBusy ? "<p>Loading items…</p>"
    : '<button type="button" class="pill-btn" data-bill-retry>Reload bill</button>';
  if (!balance.ledger_enabled) return "<p>Voids are unavailable for this bill.</p>";
  const lines = new Map((balance.items || []).map(item => [Number(item.order_item_id), item]));
  const rows = [];
  for (const request of requests.filter(r => r.kind === "order" && r.status !== "canceled")) {
    for (const item of getServiceItems(request)) {
      const line = lines.get(Number(item.orderItemId));
      const served = servedCount(item);
      if (!served || !line || line.locked || Number(line.paid) || Number(line.quantity) !== Number(item.quantity)) continue;
      rows.push(`<div class="party-ledger-item">
        <div class="party-ledger-item-copy">
          <strong>${served}× ${escapeHtml(queenMenuName(item))}</strong>
          ${renderTableOrigin(request.table_code, request.party_id)}
          ${renderOrderItemCustomizations(item.customizations, item.note)}
          <small>Order #${request.id} · ${served} of ${Number(item.quantity)} served</small>
        </div>
        ${correctionButton(request, item, "void")}
      </div>`);
    }
  }
  return `<section class="party-ledger-panel">
    <p>${rows.length ? "Void served items from the bill." : "No unpaid served items to void."}
      For unserved items, use Orders → Edit orders → Delete. Items with payments are locked.</p>
    <div class="party-ledger-items">${rows.join("")}</div>
  </section>`;
}

async function loadDiningStaffMenu({ force = false } = {}) {
  const interval = state.staffMenuError ? 15000 : STAFF_MENU_CHECK_MS;
  if (staffLocked || state.staffMenuBusy || state.staffManualOrderSaving ||
      (!force && state.staffMenuCheckedAt && Date.now() - state.staffMenuCheckedAt < interval)) return;
  state.staffMenuBusy = true;
  queenMenuNotes.setBusy(true);
  state.staffMenuCheckedAt = Date.now();
  const branch = branchLabel.toLowerCase();
  try {
    const result = await callQueenDiningRpc("get_dining_staff_menu_if_changed", {
      p_branch: branch, p_known_revision: state.staffMenuRevision || null
    });
    if (staffLocked) return;
    if (result?.branch !== branch || typeof result.revision !== "string" || !result.revision) {
      throw new Error("Invalid staff menu revision");
    }
    if (result.unchanged && state.staffMenuLoaded && result.revision === state.staffMenuRevision) {
      if (!state.staffMenuError) return;
      state.staffMenuError = "";
      return renderTableOrderHistoryModal();
    }
    if (!Array.isArray(result.items) || result.items.some(item => !Number.isSafeInteger(item?.id)
        || item.id < 1 || !Number.isFinite(item.price)) ||
        new Set(result.items.map(item => item.id)).size !== result.items.length) {
      throw new Error("Incomplete staff menu");
    }
    if (state.staffManualOrderSaving) {
      state.staffMenuCheckedAt = 0;
      return;
    }
    const previous = state.staffMenuItems;
    state.staffMenuItems = result.items.map((item) => ({
      ...item,
      id: Number(item.id),
      price: Number(item.price || 0)
    }));
    state.menuCategories = new Map(state.staffMenuItems.map(item => [item.id, item.category]));
    state.soldOutMenuIds = new Set(state.staffMenuItems.filter(item => item.sold_out).map(item => item.id));
    state.staffMenuRevision = result.revision;
    state.staffMenuLoaded = true;
    state.staffMenuError = "";
    if (state.staffManualOrderOpen && previous.some(item => state.staffManualCart[item.id]
        && state.staffMenuItems.find(next => next.id === item.id)?.price !== item.price)) {
      state.partyActionError ||= "Menu updated. Check prices and availability before adding this order.";
    }
    renderDiningRequests();
  } catch (error) {
    if (staffLocked) return;
    state.staffMenuCheckedAt = Date.now();
    window.ehwaReportError?.("menu-load", error);
    console.error("Staff menu load failed", error);
    state.staffMenuError = state.staffMenuLoaded
      ? "Menu update failed. Check prices and availability." : "Staff menu could not be loaded.";
    renderTableOrderHistoryModal();
  } finally {
    state.staffMenuBusy = false;
    queenMenuNotes.setBusy(false);
    queenMenuNotes.render();
  }
}

async function submitDiningStaffOrder() {
  if (state.staffMenuLoaded && unavailableStaffCartIds().length) return;
  const partyId = Number(state.tableOrderHistoryPartyId);
  const tableCode = String(state.tableOrderHistoryTableCode || "").trim();
  const items = Object.entries(state.staffManualCart)
    .map(([menuId, quantity]) => ({
      menuId: `menu-${Number(menuId)}`,
      ...(state.staffItemNotes[menuId]?.trim() ? { note: state.staffItemNotes[menuId].trim() } : {}),
      quantity: Math.max(1, Math.min(50, Number.parseInt(quantity, 10) || 1))
    }))
    .filter((item) => /^menu-\d+$/.test(item.menuId));
  if (!partyId || !tableCode || !items.length || items.length > 60
      || items.reduce((sum, item) => sum + item.quantity, 0) > 100 || state.staffManualOrderSaving
      || getDiningTableRecord(tableCode)?.current_party_id !== partyId) return;
  state.staffManualOrderSaving = true;
  state.partyActionError = "";
  renderTableOrderHistoryModal();
  let submitted;
  try {
    const payload = {
      p_branch: branchLabel.toLowerCase(),
      p_party_id: partyId,
      p_table_code: tableCode,
      p_note: state.staffManualNote,
      p_items: items
    };
    // A lost response can follow a committed order. Retry this draft with the same key.
    const signature = JSON.stringify(payload);
    if (state.staffOrderAttempt?.signature !== signature) {
      state.staffOrderAttempt = { signature, key: createPaymentIdempotencyKey() };
    }
    const result = await callQueenDiningRpc("submit_dining_staff_order", {
      ...payload, p_idempotency_key: state.staffOrderAttempt.key
    });
    if (!Number(result?.request?.id)) throw new Error("Missing staff order receipt");
    submitted = normalizeDiningRequest(result.request);
    state.staffOrderAttempt = null;
  } catch (error) {
    window.ehwaReportError?.("staff-order", error);
    console.error("Staff manual order failed", error);
    state.partyActionError = "Could not verify this order. Check Orders before retrying.";
  } finally {
    state.staffManualOrderSaving = false;
  }
  if (!submitted) {
    renderDiningRequests();
    return;
  }

  // The submitting device goes straight to review. Confirmation is still a staff action.
  mergeDiningRequestRows([submitted]);
  state.dismissedFullscreenRequestIds.add(submitted.id);
  state.submittedOrderId = submitted.id;
  ++balanceLoadId;
  closeTableOrderHistoryModal();
  openRequestQueue(submitted.id);
  queueDiningDayRefresh();
}

// All tablets observing the same bill revision share one payment key. The
// ledger rejects conflicting allocations and deduplicates retried requests.
async function billPaymentKey(partyId, revision) {
  const bytes = new TextEncoder().encode(`queen:${partyId}:${revision}`);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  const hex = Array.from(digest.slice(0, 16), b => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20)}`;
}

async function recordSelectedPartyPayment() {
  const partyId = state.tableOrderHistoryPartyId;
  const balance = state.tableOrderBalance;
  if (!partyId || !balance?.ledger_enabled || state.partyPaymentSaving || state.tableOrderBalanceBusy || state.tableSessionEnding) return;
  const split = state.tableSplit;
  const plan = split || DiningBill.resume(balance) || DiningBill.create(balance);
  // Pay rest retains the saved per-share rounding, including after a reload.
  if (!state.tableSplit && plan.count > 1) {
    for (const group of plan.groups) group.owners = group.owners.map(o => o < 0 ? o : plan.active + 1);
  }
  const bill = DiningBill.shares(plan)[plan.active];
  const due = DiningBill.cents(balance.remaining);
  if (bill.paid || !bill.credit || bill.credit > due || (!state.tableSplit && bill.credit !== due)) return;
  const allocations = DiningBill.payment(bill);
  if (allocations.length > 100) {
    queenMessage("Too many items", "This payment has over 100 items. Use Split bill to collect smaller groups.");
    return;
  }
  const party = getDiningParty(partyId);
  if (!party) return;
  const pending = countOutstanding(getCurrentTableSessionRequests(state.tableOrderHistoryTableCode, party, null));
  const close = bill.credit === due && !pending;
  const label = state.tableOrderHistoryPartyTableCodes.join(" + ") || state.tableOrderHistoryTableCode;
  const share = split ? `Bill ${plan.active + 1}` : plan.count > 1 ? "Remaining" : "One bill";
  const method = await choosePayment({
    label: `Table ${label} · ${share}`, total: bill.total, rounding: bill.rounding, close, revision: plan.fingerprint
  });
  if (!method || partyId !== state.tableOrderHistoryPartyId || state.partyPaymentSaving || state.tableSessionEnding) return;
  if (state.tableSplit !== split || state.tableView !== "payment" || !state.tableOrderBalance
      || DiningBill.fingerprint(state.tableOrderBalance) !== plan.fingerprint) {
    state.partyActionError = "Bill changed. Check the balance before paying.";
    renderTableOrderHistoryModal();
    return;
  }

  state.partyPaymentSaving = true;
  state.billChangedDuringCheck = false;
  state.deferredPaymentRefreshPartyId = null;
  state.partyActionError = "";
  renderTableOrderHistoryModal();
  let closePaidTable = false;
  try {
    const latest = await loadTableOrderBalance(partyId);
    if (!latest || state.billChangedDuringCheck || DiningBill.fingerprint(latest) !== plan.fingerprint) {
      state.tableSplit = null;
      state.partyActionError = "Bill changed or unavailable. Check the balance before paying.";
      return;
    }
    const idempotencyKey = await billPaymentKey(partyId, plan.fingerprint);
    if (state.billChangedDuringCheck || state.deferredPaymentRefreshPartyId === partyId) {
      state.partyActionError = "Bill changed. Check the balance before paying.";
      return;
    }
    const result = plan.count > 1 ? await callQueenDiningRpc("record_dining_split", {
      p_branch: branchLabel.toLowerCase(), p_party_id: partyId, p_plan: { ...DiningBill.payload(plan), paymentMethod: method },
      p_received_cents: bill.total, p_idempotency_key: idempotencyKey
    }) : await recordDiningPayment({ partyId, allocations, idempotencyKey, method });
    ++balanceLoadId;
    state.tableOrderBalanceBusy = false;
    const updated = result.balance;
    state.tableOrderBalance = updated;
    state.tableSplit = DiningBill.resume(updated);
    closePaidTable = close && Number(updated.remaining) === 0;
    if (result.idempotent_replay) {
      closePaidTable = false;
      state.partyActionError = "Already recorded. Check the balance.";
    }
    queueDiningDayRefresh();
  } catch (error) {
    window.ehwaReportError?.("payment", error);
    await loadTableOrderBalance(partyId);
    state.partyActionError = "Check the latest balance before retrying payment.";
  } finally {
    state.partyPaymentSaving = false;
    if (state.billChangedDuringCheck) {
      closePaidTable = false;
      state.partyActionError ||= "Bill changed. Check the latest payment and balance before closing.";
    }
    if (state.deferredPaymentRefreshPartyId === partyId) {
      state.deferredPaymentRefreshPartyId = null;
      if (!closePaidTable && !staffLocked && state.tableOrderHistoryPartyId === partyId) void loadTableOrderBalance(partyId);
    }
    renderDiningRequests();
  }
  if (closePaidTable && state.tableOrderHistoryPartyId === partyId) {
    await endSelectedTableSession({ confirmedPartyId: partyId });
  }
}

let balanceLoadId = 0;
async function loadTableOrderBalance(partyId) {
  const loadId = ++balanceLoadId;
  const numericPartyId = Number(partyId);
  if (!Number.isFinite(numericPartyId)) return null;
  state.tableOrderBalanceBusy = true;
  renderTableOrderHistoryModal();
  try {
    const balance = await callQueenDiningRpc("get_dining_party_balance", {
      p_branch: branchLabel.toLowerCase(),
      p_party_id: numericPartyId
    });
    // A superseded read must not authorize payment or closing the table.
    if (loadId !== balanceLoadId || state.tableOrderHistoryPartyId !== numericPartyId) return null;
    if (Number(balance?.party_id) !== numericPartyId || !Array.isArray(balance.items)
        || balance.remaining == null || !Number.isFinite(Number(balance.remaining))) {
      throw new Error("Invalid table balance");
    }
    state.tableOrderBalance = balance;
    return balance;
  } catch (error) {
    console.error("Party balance load failed", error);
    if (loadId === balanceLoadId && state.tableOrderHistoryPartyId === numericPartyId) state.tableOrderBalance = null;
    return null;
  } finally {
    if (loadId === balanceLoadId && state.tableOrderHistoryPartyId === numericPartyId) {
      state.tableOrderBalanceBusy = false;
      renderTableOrderHistoryModal();
    }
  }
}

async function recordDiningPayment({ partyId, payerGuestId = null, method, allocations, idempotencyKey = createPaymentIdempotencyKey() }) {
  if (method !== "cash" && method !== "card") throw new Error("Choose a payment method");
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
    p_payment_method: method,
    p_idempotency_key: idempotencyKey,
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
  if (state.businessDay?.status !== "OPEN" || state.businessDay.can_seat === false) {
    void manageBusinessDay();
    return;
  }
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
  state.selectedMapTableCode = selectedTableCodes.has(normalizedTableCode) ? normalizedTableCode : null;
  state.partyActionError = "";
  renderTableMap();
}

async function refreshPartyOperationData(board) {
  await Promise.all([
    refreshDiningPartySnapshot(),
    fetchQrSessions({ board }).then(sessions => {
      state.qrSessions = sessions;
      state.qrSessionLoadError = false;
    }).catch(() => { state.qrSessionLoadError = true; })
  ]);
}

async function savePartySetup(tableCodes, qrNumbers, count) {
  if (!tableCodes.length || qrNumbers.length > 1 || !state.partyArchitectureAvailable || !state.partyQrPoolAvailable) {
    throw new Error("Seating unavailable");
  }
  const assigned = await callQueenDiningRpc("seat_dining_party", {
    p_branch: QR_STORE, p_table_codes: tableCodes, p_qr_numbers: qrNumbers, p_guest_count: count
  });
  await refreshPartyOperationData();
  const code = assigned?.table_codes?.[0] || tableCodes[0];
  if (!assigned?.party_id || getDiningTableRecord(code)?.current_party_id !== Number(assigned.party_id)) {
    throw new Error("Table assignment changed");
  }
  return code;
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

async function endSelectedTableSession({ confirmedPartyId = null } = {}) {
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
  if ((activeParty?.id || null) !== state.tableOrderHistoryPartyId || state.partyPaymentSaving) return;

  const partyTableCodes = activeParty
    ? getDiningPartyTables(activeParty.id, { activeOnly: true })
        .map((partyTable) => partyTable.table_code)
        .filter(Boolean)
    : [tableCode];
  const pending = countOutstanding(getCurrentTableSessionRequests(tableCode, activeParty, activeSession));
  const qr = activeParty ? formatDiningQrList(partyQrs) : `QR ${activeSession.qr_number}`;
  const warning = pending ? `There are ${pending} pending items or calls.\n` : "";
  if (confirmedPartyId && (confirmedPartyId !== activeParty?.id || pending)) return;
  const message = qr === "No QR" ? "This will release the table." : `This will release the table and deactivate ${qr}.`;
  if (!confirmedPartyId && !await queenMessage(`Close Table ${partyTableCodes.join(" + ")}?`,
      warning + message, "Close table")) return;
  if (staffLocked || state.tableSessionEnding || state.partyPaymentSaving || tableCode !== state.tableOrderHistoryTableCode
      || (activeParty?.id || null) !== state.tableOrderHistoryPartyId) return;

  state.tableSessionEnding = true;
  state.billChangedDuringCheck = false;
  renderTableOrderHistoryModal();
  let succeeded = false;
  try {
    if (activeParty) {
      const balance = await loadTableOrderBalance(activeParty.id);
      if (!balance) throw new Error("BALANCE_UNAVAILABLE");
      const remaining = Number(balance.remaining || 0);
      if (remaining > 0) {
        throw new Error(`PARTY_HAS_REMAINING_BALANCE:${remaining.toFixed(2)}`);
      }
      // A new order or call may have arrived during the final balance read.
      if (state.billChangedDuringCheck || (confirmedPartyId && countOutstanding(getCurrentTableSessionRequests(tableCode, activeParty, null)))) {
        state.partyActionError = confirmedPartyId
          ? "Payment recorded. Check pending items or calls before closing."
          : "Bill changed. Check the latest balance before closing.";
      } else if (!staffLocked && getDiningTableRecord(tableCode)?.current_party_id === activeParty.id) {
        succeeded = await closeDiningParty(activeParty.id);
      }
    } else {
      succeeded = await endQrSession(activeSession.qr_number);
    }
  } catch (error) {
    window.ehwaReportError?.("payment", error);
    console.error("Checkout payment failed", error);
    const errorMessage = String(error?.message || "");
    if (confirmedPartyId) {
      state.partyActionError = "Payment recorded. Check the latest balance before closing the table.";
    } else if (/PARTY_HAS_REMAINING_BALANCE/i.test(errorMessage)) {
      state.partyActionError = "Close blocked · record the full remaining payment first.";
    } else if (/EXCEEDS_REMAINING|IDEMPOTENCY|BALANCE/i.test(errorMessage)) {
      state.partyActionError = "The balance changed. Review the current ledger and try again.";
    } else {
      state.partyActionError = "Could not close the table. Check the latest balance.";
    }
  }
  const refreshPartyId = state.deferredPaymentRefreshPartyId;
  state.deferredPaymentRefreshPartyId = null;
  state.tableSessionEnding = false;
  if (succeeded) {
    closeTableOrderHistoryModal();
  } else {
    if (refreshPartyId && refreshPartyId === state.tableOrderHistoryPartyId && !staffLocked) {
      await loadTableOrderBalance(refreshPartyId);
    }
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
  if (state.guestLookupBill?.guest?.id !== bill?.guest?.id) state.uncheckedPaymentItems.clear();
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
      ${renderPaymentItems(ledgerItems, state.paymentSaving)}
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
  const allocations = selectedPaymentItems(bill.items || []);
  if (!allocations.length) return queenMessage("No items selected", "Select at least one item.");
  const total = allocations.reduce((sum, item) => sum + DiningBill.cents(item.amount), 0);
  const method = await choosePayment({ label: `Guest ${guest.display_code}`, total });
  if (!method || state.paymentSaving || !document.getElementById("guestLookupModal").classList.contains("is-open")) return;
  if (bill !== state.guestLookupBill) return queenMessage("Bill changed", "Review the current guest bill and try again.");
  state.paymentSaving = true;
  renderGuestLookupBill(bill);
  try {
    await recordDiningPayment({
      partyId: bill.party_id,
      payerGuestId: guest.id,
      method, allocations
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
  if (staffLocked || !state.orderSoundEnabled || !state.orderAlarmUnlocked || context?.state !== "running") return;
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
  const context = orderAlarmAudioContext;
  if (staffLocked || !state.orderSoundEnabled || !state.orderAlarmUnlocked || !context) return;
  if (context.state === "suspended") {
    // Several repeat ticks can pass while a tablet is asleep.
    if (resumingOrderAlarm === context) return;
    resumingOrderAlarm = context;
    context.resume()
      .then(() => {
        if (context === orderAlarmAudioContext && hasAudibleOperationsAlerts()) playOrderAlarmPattern();
      })
      .catch((error) => console.error("Order alarm resume failed", error))
      .finally(() => {
        if (resumingOrderAlarm === context) resumingOrderAlarm = null;
      });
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

function muteOrderAlarm() {
  state.orderSoundEnabled = false;
  state.orderAlarmUnlocked = false;
  stopOrderAlarm();
  // Cancel notes already scheduled for the current chime, including on
  // devices where a pending resume may complete after the switch is off.
  const context = orderAlarmAudioContext;
  orderAlarmAudioContext = null;
  resumingOrderAlarm = null;
  if (context && context.state !== "closed") context.close().catch(() => {});
  document.getElementById("silentAlerts").hidden = false;
}

function startOrderAlarm() {
  if (staffLocked || !state.orderSoundEnabled || !state.orderAlarmUnlocked || !hasAudibleOperationsAlerts()) {
    stopOrderAlarm();
    return;
  }
  if (orderAlarmIntervalHandle) return;
  ringOrderAlarm();
  orderAlarmIntervalHandle = window.setInterval(() => {
    if (staffLocked || !state.orderSoundEnabled || !state.orderAlarmUnlocked || !hasAudibleOperationsAlerts()) {
      stopOrderAlarm();
      return;
    }
    ringOrderAlarm();
  }, ORDER_ALARM_REPEAT_MS);
}

async function enableOrderAlarm() {
  if (staffLocked || !state.orderSoundEnabled || state.orderAlarmUnsupported) return false;
  const AudioContextClass = window.AudioContext || window.webkitAudioContext;
  if (!AudioContextClass) {
    state.orderAlarmUnsupported = true;
    syncUnconfirmedRequestAlert();
    return false;
  }

  let context = orderAlarmAudioContext;
  try {
    if (!context || context.state === "closed") context = orderAlarmAudioContext = new AudioContextClass();
    if (context.state !== "running") {
      await Promise.race([
        context.resume(),
        new Promise(resolve => window.setTimeout(resolve, 3000))
      ]);
    }
    if (context !== orderAlarmAudioContext || staffLocked || !state.orderSoundEnabled) return false;
    state.orderAlarmUnlocked = context.state === "running";
    if (state.orderAlarmUnlocked) document.getElementById("silentAlerts").hidden = true;
    syncUnconfirmedRequestAlert();
    return state.orderAlarmUnlocked;
  } catch (error) {
    if (context !== orderAlarmAudioContext || staffLocked || !state.orderSoundEnabled) return false;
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
  const alertBar = document.getElementById("orderAlertBar");
  const alertTitle = document.getElementById("orderAlertTitle");
  const alertMessage = document.getElementById("orderAlertMessage");
  const alertReviewButton = document.getElementById("orderAlertReviewBtn");
  const fullscreenAlert = document.getElementById("fullscreenOrderAlert");
  const ordersTab = document.querySelector('[data-queen-tab="online"]');
  const reservationsTab = document.querySelector('[data-queen-tab="reservation"]');
  const pendingRequestIds = new Set(pendingRequests.map((request) => request.id));
  if (!pendingRequestIds.has(state.submittedOrderId)) state.submittedOrderId = null;
  const pendingReservationKeys = new Set(pendingReservations.map((reservation) => getAlertQueueKey(reservation)));
  state.dismissedFullscreenRequestIds = new Set(
    [...state.dismissedFullscreenRequestIds].filter((requestId) => pendingRequestIds.has(requestId))
  );
  state.dismissedFullscreenReservationKeys = new Set(
    [...state.dismissedFullscreenReservationKeys].filter((reservationKey) => pendingReservationKeys.has(reservationKey))
  );
  const groups = [
    { kind: "call", label: "Call server", rows: pendingRequests.filter(r => r.kind === "service") },
    { kind: "order", label: "New order", rows: pendingRequests.filter(r => r.kind === "order") },
    { kind: "reservation", label: "New reservation", rows: pendingReservations }
  ].filter(group => group.rows.length);
  function describe(kind, rows) {
    const unknown = rows.find(isUnassignedCall);
    const labels = rows.map(item => kind === "reservation" ? item.name || "Guest" : getRequestLocationLabel(item));
    if (unknown) labels.unshift(getRequestLocationLabel(unknown));
    const locations = [...new Set(labels)];
    return (unknown ? "Someone needs help! · " : "") + locations.slice(0, 3).join(", ")
      + (locations.length > 3 ? ` +${locations.length - 3}` : "");
  }
  function title(group, rows) {
    if (group.kind !== "reservation" || rows.every(row => row.alertType === "new")) return group.label;
    return rows.length === 1 ? getAlertTitle(rows[0]) : "Reservations";
  }
  const panels = groups.map(group => {
    const rows = group.rows.filter(row => {
      if (group.kind === "reservation") return !state.dismissedFullscreenReservationKeys.has(getAlertQueueKey(row));
      // Realtime can arrive before the RPC returns the new order ID. Defer only
      // this party's order panels until the submission settles.
      if (group.kind === "order" && state.staffManualOrderSaving && row.party_id === state.tableOrderHistoryPartyId) return false;
      return !state.dismissedFullscreenRequestIds.has(row.id);
    });
    if (!rows.length) return "";
    return `<button class="alert-panel" type="button" data-alert="${group.kind}">
        <strong>${escapeHtml(title(group, rows))} ×${rows.length}</strong>
        <span>${escapeHtml(describe(group.kind, rows))}</span>
        <small>Tap to review →</small>
      </button>`;
  }).join("");
  document.body.classList.toggle("has-unconfirmed-requests", pendingCount > 0);
  fullscreenAlert.hidden = !panels;
  if (fullscreenAlert.innerHTML !== panels) fullscreenAlert.innerHTML = panels;
  alertBar.hidden = !pendingCount;
  ordersTab?.classList.toggle("has-pending", pendingRequestCount > 0);
  reservationsTab?.classList.toggle("has-pending", pendingReservationCount > 0);
  if (ordersTab) ordersTab.dataset.alert = groups[0]?.kind === "call" ? "call" : "order";
  if (reservationsTab) reservationsTab.dataset.alert = "reservation";
  document.title = pendingCount > 0
    ? `🔔 ${pendingCount} NEW · ${DEFAULT_DOCUMENT_TITLE}`
    : DEFAULT_DOCUMENT_TITLE;
  if (groups.length) {
    const first = groups[0];
    alertBar.dataset.alert = first.kind;
    alertReviewButton.textContent = first.kind === "reservation" ? "Review reservations"
      : first.kind === "call" ? "View calls" : "Review orders";
    const badges = groups.map(group => `<button type="button" data-alert="${group.kind}">${escapeHtml(title(group, group.rows))} ×${group.rows.length}</button>`).join("");
    if (alertTitle.innerHTML !== badges) alertTitle.innerHTML = badges;
    const label = describe(first.kind, first.rows);
    if (alertMessage.textContent !== label) alertMessage.textContent = label;
  }

  if (pendingCount > 0 && state.orderAlarmUnlocked) {
    startOrderAlarm();
  } else {
    stopOrderAlarm();
  }
}

function getActiveDiningRequests() {
  return state.diningRequests.filter((request) => (
    isOpenRequest(request)
    && isRequestInCurrentDiningSession(request)
  ));
}

function getRequestLocationLabel(request) {
  if (isUnassignedCall(request)) return `QR ${String(request.qr_number).padStart(2, "0")} · Table unknown`;
  const partyTableCodes = request.party_id
    ? getDiningPartyTables(request.party_id, { activeOnly: true })
        .map((partyTable) => partyTable.table_code)
        .filter(Boolean)
    : [];
  return partyTableCodes.length > 1
    ? `Tables ${partyTableCodes.join(" + ")}`
    : `Table ${partyTableCodes[0] || request.table_code || "-"}`;
}

function isPreparingOrder(request) {
  return ["preparing", "acknowledged", "ready"].includes(request.status);
}

// Keep every original line. A tap serves the oldest outstanding unit, a hold
// serves this row's outstanding lines, and undo still targets one real item.
function groupBoardItems(requests) {
  const lines = new Map();
  const tickets = [];
  for (const request of requests) {
    const items = getServiceItems(request);
    if (!isPreparingOrder(request) || request.note || !items.length || items.some(item => !Number(item.orderItemId))) {
      tickets.push(request);
      continue;
    }
    const visible = [];
    for (const item of items) {
      const key = JSON.stringify([request.party_id, request.party_id ? null : request.qr_session_id,
        request.table_code, item.menuId ?? item.menu_id, item.nameEn, item.nameKo,
        orderItemType(item), item.unitPrice, item.customizations || [], item.note]);
      if (!lines.has(key)) {
        const line = { ...item, boardQuantity: 0, boardServed: 0, serveTargets: [], undoTargets: [] };
        lines.set(key, line);
        visible.push(line);
      }
      const line = lines.get(key);
      const served = servedCount(item);
      line.boardQuantity += Number(item.quantity);
      line.boardServed += served;
      if (served) line.undoTargets.push({ request, item });
      if (served < Number(item.quantity)) line.serveTargets.push({ request, item });
    }
    if (visible.length) tickets.push({ ...request, items: visible });
  }
  return tickets;
}

const correctionLabels = { delete: "Delete", void: "Void", undo: "Undo Serve", reopen: "Reopen" };

function canUndoServe(request, item) {
  return request.kind === "order" && (isPreparingOrder(request) || (request.status === "completed" && state.orderEditMode))
    && getDiningParty(request.party_id)?.status === "ACTIVE" && state.businessDay?.status !== "CLOSED"
    && Number(item?.orderItemId) > 0 && item.status !== "canceled" && Number(item.quantity) > 0 && servedCount(item) > 0;
}

function correctionButton(request, item, action, showOrder = false) {
  const busy = state.requestUpdatingIds.has(request.id) || state.requestTransitionCooldownIds.has(request.id);
  const name = item && queenMenuName(item, "");
  return `<button type="button" data-correction="${action}" data-request-id="${request.id}"
    ${item ? `data-correct-item="${Number(item.orderItemId)}"` : ""}
    aria-label="${correctionLabels[action]} ${escapeHtml(name || "")} · order ${request.id}"
    ${busy ? "disabled" : ""}>${correctionLabels[action]}${showOrder ? ` · #${request.id}` : ""}</button>`;
}

function renderOrderTicket(request) {
  const items = getServiceItems(request);
  const preparing = isPreparingOrder(request);
  const itemService = preparing && items.length && items.every(item => Number(item.orderItemId) > 0);
  const busy = state.requestUpdatingIds.has(request.id);
  const disabled = busy || state.requestTransitionCooldownIds.has(request.id);
  const editing = state.orderEditMode && Boolean(request.party_id);
  const action = !editing && !itemService && isOpenRequest(request);
  const showHeader = editing || request.status === "new";
  const origin = renderTableOrigin(request.table_code, request.party_id);
  const status = !editing && request.status === "new" && request.id === state.submittedOrderId
    ? "Just added · " + getRequestLocationLabel(request)
    : REQUEST_STATUS_LABELS[request.status] || request.status;
  return `
    <article class="request-card is-${escapeHtml(request.kind)} is-${escapeHtml(request.status)}${editing ? " is-editing" : ""}">
      ${showHeader ? `<div class="request-card-top">
        <span class="ticket-meta">${editing ? `#${request.id} · ` : ""}${escapeHtml(status)} · ${escapeHtml(formatRequestClock(request.created_at))}</span>
      </div>` : ""}
      <div class="request-items">
        ${items.map(item => {
          const quantity = item.boardQuantity ?? Number(item.quantity);
          const served = item.boardServed ?? servedCount(item);
          const done = served >= quantity || !isOpenRequest(request);
          const targets = (item.serveTargets || [{ request, item }]).map(({ request, item }) => ({
            request_id: request.id, order_item_id: Number(item.orderItemId),
            expected_served: servedCount(item), expected_quantity: Number(item.quantity)
          }));
          const target = targets[0];
          const serving = targets.some(({ request_id }) => state.requestUpdatingIds.has(request_id)
            || state.requestTransitionCooldownIds.has(request_id));
          const remaining = quantity - served;
          const hold = remaining > 1 ? `Hold for all ${remaining}` : "";
          const name = queenMenuName(item);
          const type = orderItemType(item);
          const soldOut = !done && state.soldOutMenuIds.has(Number(String(item.menuId ?? item.menu_id).replace(/^menu-/, "")));
          const sources = item.undoTargets || [{ request, item }];
          const undo = sources.map(source => canUndoServe(source.request, source.item)
            ? correctionButton(source.request, source.item, "undo", sources.length > 1) : "").join("");
          const serve = !editing && !done && itemService ? `
            <button type="button" class="serve-item-btn"
              data-request-id="${target.request_id}" data-serve-item="${target.order_item_id}" data-served="${target.expected_served}"
              ${hold ? `data-serve-all="${escapeHtml(JSON.stringify(targets))}"` : ""}
              aria-label="Serve one ${escapeHtml(name)} · order ${target.request_id}${hold ? " · " + hold : ""}" ${serving ? "disabled" : ""}>
              ${quantity > 1 ? "Serve 1" : "Serve"}
              ${hold ? `<small>${hold}</small>` : ""}
            </button>` : "";
          return `
            <div class="request-item-row ${done ? "is-served" : ""}" data-menu-type="${escapeHtml(type)}">
              <strong>${quantity}×</strong>
              <div class="request-item-row-copy">
                <span>${escapeHtml(name)}</span>
                ${soldOut ? '<span class="sold-out-label">품절 · Sold out</span>' : ""}
                ${origin}
                ${renderOrderItemCustomizations(item.customizations, item.note)}
                ${(editing || (served && !done)) ? `<small>${served}/${quantity} served · ${quantity - served} left</small>` : ""}
                ${!editing && done && undo ? "<small>✓ Served</small>" : ""}
              </div>
              ${editing ? `<div class="correction-actions">
                ${!item.orderItemId ? "Unavailable" : `
                  ${served < quantity ? correctionButton(request, item, "delete") : ""}
                  ${undo}`}
              </div>` : undo ? `<div class="serve-actions">${undo}${serve}</div>`
                : done ? '<button type="button" class="item-served" disabled>✓ Served</button>' : serve}
            </div>`;
        }).join("")}
      </div>
      ${request.note ? `<p class="request-note"><span>${escapeHtml(request.note)}</span></p>` : ""}
      ${action ? `<button class="request-action-btn" type="button" data-request-id="${request.id}"
        data-request-status="${preparing ? "completed" : "preparing"}" ${disabled ? "disabled" : ""}>
        ${busy ? "Updating…" : preparing ? "Mark served" : "Confirm order"}
      </button>` : ""}
    </article>
  `;
}

function renderServiceCall(request) {
  const label = isUnassignedCall(request) ? "Someone needs help!" : REQUEST_TYPE_LABELS[request.request_type] || request.request_type;
  const busy = state.requestUpdatingIds.has(request.id);
  return `<div class="live-call">
    <strong>${escapeHtml(getRequestLocationLabel(request))}</strong>
    <span>${escapeHtml(label)}${request.note ? ` · ${escapeHtml(request.note)}` : ""}</span>
    <button type="button" data-request-id="${request.id}" data-request-status="completed" ${busy ? "disabled" : ""}>Done</button>
  </div>`;
}

function renderTableTickets(tables) {
  return `<div class="table-tickets">
    ${Array.from(tables.values(), group => {
      const first = group[0];
      const code = getDiningPartyTables(first.party_id, { activeOnly: true })[0]?.table_code || first.table_code;
      return `<section class="table-ticket ${getDiningPartyToneClass(first.party_id)}">
        <button type="button" class="ticket-heading" data-open-table="${escapeHtml(code)}">
          <strong>${escapeHtml(getRequestLocationLabel(first))}</strong>
          <span>${countOutstanding(group)} left · ${escapeHtml(formatRequestAge(first.created_at))}</span>
          <span aria-hidden="true">›</span>
        </button>
        <div class="ticket-body">${(state.orderEditMode ? group : groupBoardItems(group)).map(renderOrderTicket).join("")}</div>
      </section>`;
    }).join("")}
  </div>`;
}

function renderActiveRequestBoard(requests) {
  const incoming = new Map();
  const preparing = new Map();
  const calls = [];
  requests.sort((a, b) => new Date(a.created_at) - new Date(b.created_at));
  for (const request of requests) {
    if (request.kind === "service") {
      calls.push(renderServiceCall(request));
      continue;
    }
    const tables = request.status === "new" ? incoming : preparing;
    const key = request.party_id ? `party-${request.party_id}` : request.table_code;
    if (!tables.has(key)) tables.set(key, []);
    tables.get(key).push(request);
  }
  return `
    ${calls.length ? `<div class="live-calls">${calls.join("")}</div>` : ""}
    ${incoming.size ? `<div class="incoming-orders">
      <div class="order-section-head"><h3>New <span>${incoming.size}</span></h3></div>
      ${renderTableTickets(incoming)}
    </div>` : ""}
    <section class="orders-in-progress" aria-labelledby="progressTitle">
      <div class="order-section-head"><h3 id="progressTitle">In progress <span>${preparing.size}</span></h3></div>
      ${preparing.size ? renderTableTickets(preparing) : '<div class="request-empty">No orders in progress</div>'}
    </section>`;
}

function getRequestBusinessDate(request) {
  if (request.business_date) return request.business_date;
  const legacyDate = state.boardIndex?.legacyDates?.get(request.id);
  if (legacyDate) return legacyDate;
  const party = request.party_id ? getDiningParty(request.party_id) : null;
  const qrSession = findOrderHistoryQrSession(request);
  return getBusinessDateValue(
    party?.created_at
    || qrSession?.started_at
    || request.created_at
  );
}

function getServedOrderHistoryRequests() {
  const archive = state.servedOrderArchive;
  let rows = state.diningRequests;
  if (archive?.date === state.servedOrderHistoryDate && archive.rows.length) {
    // A live ticket may have been reopened or served again since the history read.
    const live = new Set(rows.map(request => request.id));
    rows = rows.concat(archive.rows.filter(request => !live.has(request.id)));
  }
  return rows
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

function renderCompletedNote(request) {
  const items = getServiceItems(request);
  const time = request.updated_at || request.created_at;
  const editing = !request.visit && state.orderEditMode && request.party_id && request.status === "completed"
    && isRequestInCurrentDiningSession(request);
  return `<article class="completed-note ${getDiningPartyToneClass(request.party_id)}">
    <header>
      <strong>${escapeHtml(getRequestLocationLabel(request))}${editing ? ` · #${request.id}` : ""}
        ${renderTableOrigin(request.table_code, request.party_id)}</strong>
      <time>${escapeHtml(formatRequestClock(time))}</time>
    </header>
    <ul>
      ${items.map(item => {
        const options = formatOrderItemCustomizations(item.customizations);
        return `<li data-menu-type="${orderItemType(item)}">
          <b>${Number(item.quantity)}×</b>
          <span>${escapeHtml(queenMenuName(item))}
          ${options ? `<small>${escapeHtml(options)}</small>` : ""}
          ${renderOrderItemCustomizations([], item.note)}</span>
          ${editing && canUndoServe(request, item) ? correctionButton(request, item, "undo") : ""}
        </li>`;
      }).join("") || `<li>${Number(request.item_count || 0)} items</li>`}
    </ul>
    ${request.note ? `<p>${escapeHtml(request.note)}</p>` : ""}
    <footer><span>✓ Served</span>
      ${editing ? correctionButton(request, null, "reopen") : ""}
      <strong>${formatRequestMoney(request.total)}</strong></footer>
  </article>`;
}

function renderServedOrderHistory() {
  const dateInput = document.getElementById("servedOrderHistoryDate");
  const summary = document.getElementById("servedOrderHistorySummary");
  const list = document.getElementById("servedOrderHistoryList");
  if (!dateInput || !summary || !list) return;
  const archive = state.servedOrderArchive?.date === state.servedOrderHistoryDate ? state.servedOrderArchive : null;
  // A previously selected "yesterday" can roll out of the live window at 06:00.
  if (!archive && Date.parse(state.boardDate) - Date.parse(state.servedOrderHistoryDate) > 86400000) {
    void loadPastOrderArchive({ completed: true });
    return;
  }
  if (dateInput.value !== state.servedOrderHistoryDate) {
    dateInput.value = state.servedOrderHistoryDate;
    state.completedLimit = 12;
    list.scrollTop = 0;
  }
  const requests = getServedOrderHistoryRequests();
  summary.textContent = String(requests.length);
  const notice = archive?.loading ? '<div class="request-empty">Loading history…</div>'
    : archive?.unavailable ? '<button class="request-refresh-btn" type="button" data-retry-completed>History may be incomplete · Retry</button>' : "";
  list.innerHTML = notice + (requests.length
    ? requests.slice(0, state.completedLimit).map(renderCompletedNote).join("")
      + (requests.length > state.completedLimit ? '<button class="request-refresh-btn" type="button" data-more-completed>Show more</button>' : "")
    : notice ? "" : '<div class="request-empty">No completed orders</div>');
}

let orderStaleTimer;
function renderOrderSync() {
  const status = document.getElementById("requestSyncStatus");
  const time = document.getElementById("requestSyncTime");
  const staleAt = state.orderVerifiedAt + DINING_SAFETY_REFRESH_MS + 30000;
  const remaining = staleAt - Date.now();
  clearTimeout(orderStaleTimer);

  let label = "Live";
  let kind = "ok";
  if (!navigator.onLine) {
    label = "Offline";
    kind = "warning";
  } else if (state.requestLoadError || state.partyLoadError || state.qrSessionLoadError) {
    label = "Sync failed";
    kind = "warning";
  } else if (state.diningRealtimeStatus === "CONNECTING") {
    label = "Connecting…";
    kind = "checking";
  } else if (!diningRealtimeConnected()) {
    label = "Live updates off";
    kind = "warning";
  } else if (!state.orderVerifiedAt) {
    label = "Syncing…";
    kind = "checking";
  } else if (remaining <= 0) {
    label = "Sync delayed";
    kind = "warning";
  } else {
    orderStaleTimer = window.setTimeout(renderOrderSync, remaining);
  }
  if (status.textContent !== label) status.textContent = label;
  status.dataset.state = kind;
  time.textContent = state.requestsLoadedAt ? formatRequestClock(state.requestsLoadedAt) : "";
}

function renderDiningRequests() {
  const queue = document.getElementById("requestQueue");
  const actionError = document.getElementById("requestActionError");
  const navCount = document.getElementById("requestNavCount");
  if (!queue || !actionError || !navCount) return;

  const activeRequests = getActiveDiningRequests();
  navCount.textContent = String(countOutstanding(activeRequests));
  navCount.hidden = activeRequests.length === 0;
  syncUnconfirmedRequestAlert();
  renderTableMap();
  renderPastOrderHistory();
  renderServedOrderHistory();
  if (document.getElementById("tableOrderHistoryModal")?.classList.contains("is-open")) {
    renderTableOrderHistoryModal();
  }

  renderOrderSync();
  actionError.hidden = !state.requestActionError;
  actionError.textContent = state.requestActionError;

  queue.innerHTML = renderActiveRequestBoard(activeRequests);
}

// Cache only the server's index. Even when unchanged, compare it with the
// current screen so a failed detail fetch or a missed event is recoverable.
async function fetchQueenBoardIndex(date = null) {
  const branch = branchLabel.toLowerCase();
  const cached = !date && state.boardIndex?.branch === branch ? state.boardIndex : null;
  let result;
  try {
    result = await callQueenDiningRpc("get_queen_board_index", {
      p_branch: branch, p_history_date: date, p_known_revision: cached?.revision || null
    });
  } catch (error) {
    // Older deployments still have the previous staff RPCs.
    if (error.status === 404 && error.message.includes("PGRST202")) return null;
    throw error;
  }
  if (result?.branch !== branch || !result.business_date || !result.revision) {
    throw new Error("Invalid board response");
  }
  if (result.unchanged) {
    if (cached?.revision !== result.revision) throw new Error("Missing board index");
    return { ...cached, business_date: result.business_date };
  }
  if (!Array.isArray(result.requests) || !Array.isArray(result.sessions)
      || result.requests.some(row => !Number.isSafeInteger(row?.id) || !row.updated_at)
      || new Set(result.requests.map(row => row.id)).size !== result.requests.length
      || result.sessions.some(row => row?.branch !== branch || !Number.isSafeInteger(row.id))) {
    throw new Error("Incomplete board response");
  }
  result.sessions = result.sessions.map(normalizeQrSession);
  if (!date) {
    result.legacyDates = new Map(result.requests.filter(row => row.business_date)
      .map(row => [row.id, row.business_date]));
    state.boardIndex = result;
  }
  return result;
}

async function fetchDiningRequests({ ids, board } = {}) {
  const index = board && await board;
  const branch = branchLabel.toLowerCase();
  const requestIds = index ? index.requests.map(row => row.id)
    : ids && [...new Set(ids.map(Number).filter(Number.isFinite))];
  const results = [];
  // A valid empty board must never become a query for all historical orders.
  for (let offset = 0; offset < (requestIds?.length ?? 1); offset += 500) {
    const batch = requestIds?.slice(offset, offset + 500) ?? null;
    const rows = await callQueenDiningRpc("get_dining_admin_requests", {
      p_branch: branch, p_request_ids: batch, p_index_only: false, p_limit: batch?.length ?? 1000
    });
    const expected = batch && new Set(batch);
    if (!Array.isArray(rows) || rows.some(row => row?.branch !== branch || (expected && !expected.delete(row.id)))
        || (index && expected.size)) throw new Error("Incomplete dining orders");
    results.push(...rows.map(normalizeDiningRequest));
  }
  if (board) state.boardDate = index?.business_date || "";
  return results;
}

async function fetchQrSessions({ ids = [], board } = {}) {
  const sessionIds = [...new Set(ids.map(Number).filter(Number.isFinite))];
  if (!sessionIds.length) {
    const index = await (board || fetchQueenBoardIndex());
    if (index) return index.sessions;
  }
  const rows = await callQueenDiningRpc("get_dining_admin_qr_sessions", {
    p_branch: branchLabel.toLowerCase(),
    p_session_ids: sessionIds.length ? sessionIds : null,
    p_limit: Math.max(200, sessionIds.length)
  });
  return (Array.isArray(rows) ? rows : []).map(normalizeQrSession);
}

async function fetchDiningTableLayouts({ zones = [], revisionsOnly = false } = {}) {
  const { url, anonKey } = SUPABASE_CONFIG;
  if (!url || !anonKey) throw new Error("Missing Supabase configuration");
  const layoutZones = [...new Set(zones.map((zone) => String(zone || "").trim()).filter(Boolean))];
  const endpoint = new URL(`${url}/rest/v1/${DINING_TABLE_LAYOUTS_TABLE}`);
  endpoint.searchParams.set("select", revisionsOnly
    ? "id,branch,zone,revision,updated_at"
    : "id,branch,zone,canvas_width,canvas_height,items,revision,updated_at");
  endpoint.searchParams.set("branch", `eq.${branchLabel.toLowerCase()}`);
  if (layoutZones.length) endpoint.searchParams.set("zone", `in.(${layoutZones.join(",")})`);
  endpoint.searchParams.set("order", "zone.asc");
  const response = await fetch(endpoint.toString(), {
    cache: "no-store",
    signal: AbortSignal.timeout?.(20000),
    headers: await getStaffApiHeaders()
  });
  if (!response.ok) {
    throw new Error(`Table layouts failed (${response.status}): ${await response.text()}`);
  }
  const rows = await response.json();
  if (!Array.isArray(rows) || rows.some(row => row.branch !== branchLabel.toLowerCase()
      || !["overview", "first", "second", "patio"].includes(row.zone)
      || (layoutZones.length && !layoutZones.includes(row.zone)))
      || new Set(rows.map(row => row.zone)).size !== rows.length) {
    throw new Error("Invalid floor plan response");
  }
  return revisionsOnly ? rows : rows.map(normalizeDiningTableLayout);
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

async function fetchDiningRequestIndex(board) {
  const index = board && await board;
  if (index) return index.requests;
  const rows = await callQueenDiningRpc("get_dining_admin_requests", {
    p_branch: branchLabel.toLowerCase(),
    p_request_ids: null,
    p_index_only: true,
    p_limit: 1000
  });
  if (!Array.isArray(rows)) throw new Error("Incomplete order index");
  return rows;
}

function mergeDiningRequestRows(rows, { replaceIds = [] } = {}) {
  const requestsById = new Map(state.diningRequests.map((request) => [Number(request.id), request]));
  const received = new Set(rows.map(row => row.id));
  replaceIds.forEach(id => { if (!received.has(id)) requestsById.delete(id); });
  rows.forEach(request => {
    const previous = requestsById.get(request.id);
    if (Date.parse(previous?.updated_at) > Date.parse(request.updated_at)) return;
    requestsById.set(request.id, request);
  });
  state.diningRequests = [...requestsById.values()]
    .sort((left, right) => new Date(right.created_at || 0) - new Date(left.created_at || 0));
  state.requestsLoadedAt = new Date().toISOString();
}

async function refreshDiningRequestIds(requestChanges) {
  const ids = [...requestChanges.keys()].map(Number).filter(Number.isFinite);
  if (!ids.length) return;
  const rows = await fetchDiningRequests({ ids });
  mergeDiningRequestRows(rows, { replaceIds: ids });
}

async function reconcileDiningRequests(board, signaled = new Map()) {
  // A read started before submission must not remove the ticket awaiting confirmation.
  const localById = new Map(state.diningRequests.map((request) => [Number(request.id), request]));
  const indexRows = await fetchDiningRequestIndex(board);
  const remoteIds = new Set(indexRows.map((row) => Number(row.id)).filter(Number.isFinite));
  const changedIds = indexRows
    .filter((row) => {
      const local = localById.get(Number(row.id));
      return !local || signaled.has(Number(row.id)) || local.updated_at !== row.updated_at
        || ("party_id" in row && local.party_id !== row.party_id)
        || (row.status && (local.original_status || local.status) !== row.status);
    })
    .map((row) => Number(row.id));
  const removedIds = [...localById.keys()].filter((id) => !remoteIds.has(id));
  const changedRows = changedIds.length
    ? await fetchDiningRequests({ ids: changedIds })
    : [];
  if (changedRows.length !== changedIds.length) throw new Error("Incomplete changed orders");
  mergeDiningRequestRows(changedRows, { replaceIds: removedIds });
  if (board) state.boardDate = (await board)?.business_date || "";
  state.orderVerifiedAt = Date.now();
  state.requestLoadError = false;
}

async function refreshQrSessionIds(sessionIds) {
  const ids = [...sessionIds].map(Number).filter(Number.isFinite);
  if (!ids.length) return;
  const rows = await fetchQrSessions({ ids });
  const sessionsById = new Map(state.qrSessions.map((session) => [Number(session.id), session]));
  ids.forEach((id) => sessionsById.delete(id));
  rows.forEach((session) => sessionsById.set(Number(session.id), session));
  state.qrSessions = [...sessionsById.values()]
    .sort((left, right) => new Date(right.started_at || 0) - new Date(left.started_at || 0));
  state.qrSessionLoadError = false;
}

async function refreshDiningLayouts({ zones = [], checkRevisions = false } = {}) {
  const previous = state.tableLayouts;
  // The editor increments revision on save. Compare the complete zone list
  // and row identities too, since a map can be deleted and recreated.
  if (checkRevisions && !zones.length && previous.size && !state.tableLayoutLoadError) {
    try {
      const index = await fetchDiningTableLayouts({ revisionsOnly: true });
      if (index.length === previous.size && index.every(row => {
        const saved = previous.get(row.zone);
        return saved && row.id != null && row.id === saved.id && row.branch === saved.branch
          && Number.isInteger(row.revision) && row.revision === saved.revision
          && row.updated_at && row.updated_at === saved.updatedAt;
      })) return;
    } catch {
      // A failed or ambiguous check must never count as an unchanged map.
    }
  }
  const rows = await fetchDiningTableLayouts({ zones });
  if (state.tableLayouts !== previous) return; // A newer manual refresh won.
  const layouts = zones.length ? new Map(previous) : new Map();
  zones.forEach((zone) => layouts.delete(zone));
  rows.forEach((layout) => layouts.set(layout.zone, layout));
  state.tableLayouts = layouts;
  state.tableLayoutLoadError = false;
}

// A slow background read must not undo a newer seating, move or guest count.
let partyReadId = 0;
let appliedPartyRead = 0;
async function refreshDiningPartySnapshot() {
  const read = ++partyReadId;
  let snapshot;
  try {
    snapshot = await fetchDiningAdminSnapshot();
  } catch (error) {
    if (read < appliedPartyRead) return;
    throw error;
  }
  if (read < appliedPartyRead) return;
  appliedPartyRead = read;
  state.partySnapshot = snapshot;
  for (const partyId of state.staffOrderDrafts.keys()) {
    if (getDiningParty(partyId)?.status !== "ACTIVE") state.staffOrderDrafts.delete(partyId);
  }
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
  const previousIds = state.diningRequests.map(request => request.id);
  const refreshButton = document.getElementById("refreshRequestsBtn");
  if (manual && refreshButton) refreshButton.disabled = true;
  if (manual) void loadDiningStaffMenu({ force: true });
  try {
    const board = fetchQueenBoardIndex();
    const [requestResult, qrSessionResult, tableLayoutResult, partyResult] = await Promise.allSettled([
      fetchDiningRequests({ board }),
      fetchQrSessions({ board }),
      fetchDiningTableLayouts(),
      refreshDiningPartySnapshot()
    ]);

    if (requestResult.status === "fulfilled") {
      mergeDiningRequestRows(requestResult.value, { replaceIds: previousIds });
      state.orderVerifiedAt = Date.now();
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

    if (partyResult.status === "rejected") {
      state.partyArchitectureAvailable = false;
      state.partyQrPoolAvailable = false;
      state.partyLoadError = true;
    }

    if (state.tableOrderHistoryPartyId && !state.tableSessionEnding && !state.partyPaymentSaving) {
      loadTableOrderBalance(state.tableOrderHistoryPartyId);
    }
    renderDiningRequests();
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
    || state.diningRealtimeNeedsDayRefresh
    || state.diningRealtimeBalancePartyId
    || state.diningRealtimeNeedsPartyRefresh;
}

function diningRealtimeConnected() {
  return state.diningRealtimeStatus === "SUBSCRIBED"
    && state.diningRealtimeClient?.realtime?.isConnected?.() !== false;
}

function canRefreshDining() {
  return !staffLocked && !document.hidden && navigator.onLine;
}

function queueDiningDayRefresh() {
  state.diningRealtimeNeedsDayRefresh = true;
  scheduleDiningRealtimeRefresh();
}

function scheduleDiningRealtimeRefresh() {
  if (state.diningRealtimeRefreshTimer || !canRefreshDining()) return;
  state.diningRealtimeRefreshTimer = window.setTimeout(() => {
    state.diningRealtimeRefreshTimer = null;
    flushDiningRealtimeRefresh().catch((error) => {
      window.ehwaReportError?.("realtime", error);
      console.error("Dining Realtime refresh failed", error);
    });
  }, DINING_REALTIME_DEBOUNCE_MS);
}

async function flushDiningRealtimeRefresh() {
  if (!canRefreshDining()) return;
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
  const refreshDay = state.diningRealtimeNeedsDayRefresh;
  let balancePartyId = state.diningRealtimeBalancePartyId;
  const previous = new Map(state.diningRequests
    .filter(row => requestChanges.has(row.id)).map(row => [row.id, row]));
  state.diningRealtimePendingRequestChanges.clear();
  state.diningRealtimePendingQrSessionIds.clear();
  state.diningRealtimePendingLayoutZones.clear();
  state.diningRealtimeNeedsRequestReconcile = false;
  state.diningRealtimeNeedsSessionRefresh = false;
  state.diningRealtimeNeedsLayoutRefresh = false;
  state.diningRealtimeNeedsPartyRefresh = false;
  state.diningRealtimeNeedsDayRefresh = false;
  state.diningRealtimeBalancePartyId = null;

  const refreshes = [];
  const fullOrders = needsRequestReconcile || (requestChanges.size && state.requestLoadError);
  const board = fullOrders || needsSessionRefresh ? fetchQueenBoardIndex() : null;
  if (refreshDay) refreshes.push(refreshBusinessDay());
  if (needsRequestReconcile || requestChanges.size) {
    refreshes.push(fullOrders
      ? reconcileDiningRequests(board, requestChanges) : refreshDiningRequestIds(requestChanges));
  }
  if (needsSessionRefresh) {
    refreshes.push(fetchQrSessions({ board }).then((sessions) => {
      state.qrSessions = sessions;
      state.qrSessionLoadError = false;
    }));
  } else if (qrSessionIds.size) {
    refreshes.push(refreshQrSessionIds(qrSessionIds));
  }
  if (needsLayoutRefresh) {
    refreshes.push(refreshDiningLayouts({ checkRevisions: !layoutZones.size }));
  } else if (layoutZones.size) {
    refreshes.push(refreshDiningLayouts({ zones: [...layoutZones] }));
  }
  if (needsPartyRefresh) refreshes.push(refreshDiningPartySnapshot());
  try {
    const results = await Promise.allSettled(refreshes);
    for (const result of results) {
      if (result.status !== "rejected") continue;
      state.requestLoadError = true;
      // Preserve signal IDs even if a recovery index has the same timestamps.
      // Retry from the watchdog, not on every debounce tick.
      state.diningRetryChanges = new Map([...(state.diningRetryChanges || []), ...requestChanges]);
      console.error("Scoped dining refresh failed", result.reason);
    }
    // Broadcast rows don't include kind or amounts. Check the refreshed tickets
    // so calls and regular Serve taps don't re-total the entire business day.
    let changedSales = false;
    if (requestChanges.size) {
      const current = new Map(state.diningRequests
        .filter(row => requestChanges.has(row.id)).map(row => [row.id, row]));
      for (const [id, operation] of requestChanges) {
        const before = previous.get(id);
        const after = current.get(id);
        if (before?.kind !== "order" && after?.kind !== "order") continue;
        const moved = before?.party_id !== after?.party_id;
        const changed = operation === "INSERT" || before?.total !== after?.total
          || (before?.status === "canceled") !== (after?.status === "canceled");
        if (changed) changedSales = true;
        const selected = state.tableOrderHistoryPartyId;
        if ((changed || moved) && selected && (before?.party_id === selected || after?.party_id === selected)) {
          balancePartyId = selected;
        }
      }
    }
    if (canRefreshDining()) {
      if (changedSales && !refreshDay) void refreshBusinessDay();
      if (balancePartyId && balancePartyId === state.tableOrderHistoryPartyId
          && !state.partyPaymentSaving && !state.tableSessionEnding) {
        void loadTableOrderBalance(balancePartyId);
      }
    }
    renderDiningRequests();
  } finally {
    state.diningRealtimeFlushInFlight = false;
    if (hasPendingDiningRealtimeRefresh()) scheduleDiningRealtimeRefresh();
  }
}

function queueDiningReconciliation({ polling = false } = {}) {
  for (const [id, operation] of state.diningRetryChanges || []) {
    if (!state.diningRealtimePendingRequestChanges.has(id)) state.diningRealtimePendingRequestChanges.set(id, operation);
  }
  state.diningRetryChanges = null;
  state.diningRealtimeNeedsRequestReconcile = true;
  state.diningRealtimeNeedsSessionRefresh = true;
  if (!polling) {
    state.diningRealtimeNeedsLayoutRefresh = true;
    state.diningRealtimeNeedsDayRefresh = true;
  }
  if (!polling || !state.tableOrderBalanceBusy) state.diningRealtimeBalancePartyId = state.tableOrderHistoryPartyId;
  state.diningRealtimeNeedsPartyRefresh = true;
  scheduleDiningRealtimeRefresh();
}

function handleDiningRealtimeChange(message = {}) {
  if (staffLocked) return;
  const change = message.payload || message;
  const branch = branchLabel.toLowerCase();
  if (String(change.branch || "").toLowerCase() !== branch) return;
  const entity = String(change.entity || "");
  const operation = String(change.operation || "UPDATE").toUpperCase();
  const partyId = Number(change.party_id);
  const ledger = entity === "dining_payments" || entity === "dining_order_item_adjustments";
  if (partyId && partyId === state.tableOrderHistoryPartyId
      && (ledger || (entity === DINING_REQUESTS_TABLE && operation === "INSERT"))) {
    if (state.partyPaymentSaving || state.tableSessionEnding) {
      // The final balance read owns checkout. A new item or adjustment still
      // blocks closure. Our own payment notification must not supersede it.
      state.deferredPaymentRefreshPartyId = partyId;
      if (entity !== "dining_payments") state.billChangedDuringCheck = true;
    } else if (ledger) {
      state.diningRealtimeBalancePartyId = partyId;
    }
  }

  if (entity === DINING_REQUESTS_TABLE) {
    const requestId = Number(change.id || change.request_id);
    if (Number.isFinite(requestId)) {
      if (state.diningRealtimePendingRequestChanges.get(requestId) !== "INSERT") {
        state.diningRealtimePendingRequestChanges.set(requestId, operation);
      }
    } else {
      state.diningRealtimeNeedsRequestReconcile = true;
      state.diningRealtimeNeedsDayRefresh = true;
      state.diningRealtimeBalancePartyId = state.tableOrderHistoryPartyId;
    }
  } else if (entity === DINING_QR_SESSIONS_TABLE) {
    const sessionId = Number(change.id || change.qr_session_id);
    if (Number.isFinite(sessionId)) state.diningRealtimePendingQrSessionIds.add(sessionId);
    else state.diningRealtimeNeedsSessionRefresh = true;
  } else if (entity === DINING_TABLE_LAYOUTS_TABLE) {
    const zone = String(change.zone || "").trim();
    if (zone) state.diningRealtimePendingLayoutZones.add(zone);
    else state.diningRealtimeNeedsLayoutRefresh = true;
  } else if (entity === "dining_business_days") {
    queueDiningReconciliation();
    return;
  } else if (ledger) {
    state.diningRealtimeNeedsPartyRefresh = true;
    state.diningRealtimeNeedsDayRefresh = true;
    if (entity === "dining_order_item_adjustments") state.diningRealtimeNeedsRequestReconcile = true;
    const openGuestCode = state.guestLookupBill?.guest?.display_code;
    if (
      openGuestCode && canRefreshDining()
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
  if (state.diningRealtimeChannel || staffLocked) return;
  if (!window.supabase?.createClient) {
    state.diningRealtimeStatus = "DISCONNECTED";
    renderOrderSync();
    console.error("Supabase Realtime client did not load; polling for orders.");
    return;
  }

  try {
    state.diningRealtimeStatus = "CONNECTING";
    const branch = branchLabel.toLowerCase();
    const session = await requireStaffSession();
    if (staffLocked) return;
    state.diningRealtimeClient = getStaffSupabaseClient();
    await state.diningRealtimeClient.realtime.setAuth(session.access_token);
    if (staffLocked) return;
    const channel = state.diningRealtimeClient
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
      );
    state.diningRealtimeChannel = channel;
    channel.subscribe((status, error) => {
      if (state.diningRealtimeChannel !== channel) return;
      const previousStatus = state.diningRealtimeStatus;
      state.diningRealtimeStatus = status;
      if (status === "CLOSED") state.diningRealtimeChannel = null;
      if (status === "SUBSCRIBED" && previousStatus !== "SUBSCRIBED") {
        // Recheck the order list before showing a green dot after a reconnect.
        state.orderVerifiedAt = 0;
        queueDiningReconciliation();
      }
      renderOrderSync();
      if (error) console.error("Dining Realtime subscription failed", error);
    });
  } catch (error) {
    window.ehwaReportError?.("realtime", error);
    state.diningRealtimeStatus = "DISCONNECTED";
    renderOrderSync();
    console.error("Dining Realtime setup failed; polling for orders.", error);
  }
}

function startDiningSafetyRefresh() {
  if (state.diningSafetyRefreshHandle) return;
  state.diningSafetyRefreshHandle = window.setInterval(() => {
    if (!canRefreshDining()) return;
    queueDiningReconciliation();
  }, DINING_SAFETY_REFRESH_MS);
  // No network calls on a healthy connection. A closed socket can precede
  // the channel callback, so check both while the dashboard is visible.
  state.diningRecoveryHandle = window.setInterval(() => {
    if (!canRefreshDining() || state.diningRealtimeFlushInFlight || state.diningRefreshInFlight) return;
    if (!state.businessDay) queueDiningDayRefresh();
    if (state.tableOrderHistoryPartyId && state.tableOrderBalance === null && !state.tableOrderBalanceBusy
        && !state.partyPaymentSaving && !state.tableSessionEnding) {
      state.diningRealtimeBalancePartyId = state.tableOrderHistoryPartyId;
      scheduleDiningRealtimeRefresh();
    }
    const failed = state.diningRetryChanges || state.requestLoadError || state.partyLoadError
      || state.qrSessionLoadError || state.tableLayoutLoadError;
    if (!failed && diningRealtimeConnected()) return;
    if (!state.diningRealtimeChannel && state.diningRealtimeStatus !== "CONNECTING") void startDiningRealtime();
    queueDiningReconciliation({ polling: !failed });
  }, DINING_RECOVERY_MS);
}

function stopDiningRealtime() {
  window.clearInterval(state.diningSafetyRefreshHandle);
  window.clearInterval(state.diningRecoveryHandle);
  window.clearTimeout(state.diningRealtimeRefreshTimer);
  state.diningSafetyRefreshHandle = null;
  state.diningRecoveryHandle = null;
  state.diningRealtimeRefreshTimer = null;
  if (state.diningRealtimeClient && state.diningRealtimeChannel) {
    state.diningRealtimeClient.removeChannel(state.diningRealtimeChannel);
  }
  state.diningRealtimeChannel = null;
  state.diningRealtimeClient = null;
  state.diningRealtimeStatus = "DISCONNECTED";
  renderOrderSync();
}

async function updateDiningRequestStatus({ requestId, requestStatus, serveItem, served }, batch = null) {
  const numericId = Number(requestId);
  const ids = batch ? [...new Set(batch.map(item => item.request_id))] : [numericId];
  if (staffLocked || !ids.length || ids.some(id => !Number.isSafeInteger(id)
    || state.requestUpdatingIds.has(id) || state.requestTransitionCooldownIds.has(id))) return;
  const changes = new Map(ids.map(id => [id, "UPDATE"]));
  ids.forEach(id => state.requestUpdatingIds.add(id));
  state.requestActionError = "";
  renderDiningRequests();
  let didUpdate = false;

  try {
    const target = { p_branch: QR_STORE, p_request_id: numericId };
    if (batch) {
      const rows = await callQueenDiningRpc("serve_dining_order_items", { p_branch: QR_STORE, p_items: batch });
      const expected = new Set(ids);
      if (!Array.isArray(rows) || rows.some(row => row?.branch !== QR_STORE || !expected.delete(row.id)) || expected.size) {
        throw new Error("Incomplete service update");
      }
      mergeDiningRequestRows(rows.map(normalizeDiningRequest));
    } else if (serveItem) {
      const row = await callQueenDiningRpc("serve_dining_order_item", {
        ...target,
        p_order_item_id: Number(serveItem),
        p_expected_served: Number(served)
      });
      mergeDiningRequestRows([normalizeDiningRequest(row)]);
    } else {
      await callQueenDiningRpc("update_dining_request_status", { ...target, p_status: requestStatus });
      await refreshDiningRequestIds(changes);
    }
    didUpdate = true;
    state.requestActionError = "";
  } catch (error) {
    window.ehwaReportError?.("order-update", error);
    console.error("Dining request status update failed", error);
    state.requestActionError = /ORDER_PROGRESS_CHANGED/.test(error.message)
      ? "Another device updated this order. Check the latest count."
      : "Could not confirm the change. Check the order before retrying.";
    try {
      await refreshDiningRequestIds(changes);
    } catch {
      state.requestLoadError = true;
    }
  } finally {
    ids.forEach(id => state.requestUpdatingIds.delete(id));
    if (didUpdate) {
      ids.forEach(id => state.requestTransitionCooldownIds.add(id));
      window.setTimeout(() => {
        ids.forEach(id => state.requestTransitionCooldownIds.delete(id));
        renderDiningRequests();
      }, serveItem ? 450 : 900);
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

function getReservationServiceDateValue(item) {
  return ReservationUI.serviceDate(item);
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
  return ReservationUI.serviceDays(7);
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

  function renderSummary() {
    return;
  }

  function renderDateGrid() {
    dateGrid.innerHTML = "";
    const visibleDates = ReservationUI.serviceDays(5);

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
      state.calendarCursor = new Date((dateInput.value || ReservationUI.businessDate()) + "T00:00:00");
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

  dateInput.value = ReservationUI.businessDate();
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
    state.calendarCursor = new Date((refs.dateInput.value || ReservationUI.businessDate()) + "T00:00:00");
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
  const todayFloor = toSafeDate(ReservationUI.businessDate());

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
    payload.date = ReservationUI.calendarDate(payload.date, payload.time);
    const feedbackPayload = { ...payload };
    if (!await queenReservations.commit("create", null, payload)) return;
    form.reset();
    quickFormFields.dateInput.value = ReservationUI.businessDate();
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
  const board = fetchQueenBoardIndex();
  return Promise.all([
    fetchDiningRequests({ board }).catch((error) => {
      window.ehwaReportError?.("dashboard-load", error);
      console.error("Dining request load failed", error);
      state.requestLoadError = true;
      return [];
    }),
    fetchQrSessions({ board }).catch((error) => {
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
          queenMessage("Different location", "Check the QR and open the correct register.");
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
let reservationReading = false;
let reservationStaleTimer;

function showReservationStatus(message, kind = "warning") {
  clearTimeout(reservationStaleTimer);
  reservationStatus.hidden = kind === "ok";
  const label = `예약 · ${message}`;
  if (reservationStatus.textContent !== label) reservationStatus.textContent = label;
  reservationStatus.dataset.state = kind;
  document.getElementById("reservationSyncWarning").hidden = kind !== "warning";
}

function markReservationsSynced() {
  // A successful revision check also confirms that the displayed list is current.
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
  let loaded = false;
  try {
    const reservations = await queenReservations.fetchRows();
    loaded = true;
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
    // fetchRows reports an exhausted read. Only report rendering errors here.
    if (loaded) window.ehwaReportError?.("dashboard-load", error);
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

ReservationUI.onServiceDayChange((today, previous) => {
  if (state.selectedDate === previous) state.selectedDate = today;
  if (quickFormFields.dateInput.value === previous && quickAddPanel.classList.contains("is-collapsed")) {
    quickFormFields.dateInput.value = today;
  }
  quickFormFields.renderDateGrid();
  if (staffAppStarted) renderReservations();
});

const todayInput = ReservationUI.businessDate();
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
  currentToken: currentStaffToken, renewToken: renewStaffToken,
  onDenied: lockStaffDashboard,
  reset() {
    state.feedbackQueue = [];
    syncReservations([]);
    syncPendingFeedbackQueue([]);
    state.reservationsLoaded = false;
    renderReservations();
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

document.getElementById("orderHistoryDate").addEventListener("change", (event) => {
  state.orderHistoryDate = event.currentTarget.value || state.businessDate;
  loadPastOrderArchive();
});
document.getElementById("orderHistoryTitle").closest("details").addEventListener("toggle", event => {
  if (event.currentTarget.open) loadPastOrderArchive();
});
document.getElementById("orderHistorySummary").addEventListener("click", event => {
  if (event.target.closest("[data-retry-history]")) loadPastOrderArchive();
});

document.getElementById("servedOrderHistoryDate").addEventListener("change", (event) => {
  state.servedOrderHistoryDate = event.currentTarget.value || state.businessDate;
  state.completedLimit = 12;
  document.getElementById("servedOrderHistoryList").scrollTop = 0;
  loadPastOrderArchive({ completed: true });
});

document.getElementById("servedOrderHistoryList").addEventListener("click", event => {
  if (event.target.closest("[data-retry-completed]")) return loadPastOrderArchive({ completed: true });
  if (!event.target.closest("[data-more-completed]")) return handleServiceAction(event);
  state.completedLimit += 12;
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
  const blankFloor = QR_STORE === "downtown" && event.target.matches(".queen-floor-canvas, .table-map-canvas-scroll");
  if (backToOverviewButton || blankFloor) {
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

document.getElementById("guestLookupResult").addEventListener("click", async (event) => {
  const paymentButton = event.target.closest("[data-record-selected-payment]");
  if (paymentButton) {
    recordSelectedGuestPayment();
    return;
  }
  const paidButton = event.target.closest("[data-mark-guest-paid]");
  if (!paidButton) return;
  const guestCode = paidButton.dataset.markGuestPaid;
  if (await queenMessage(`Check out Guest ${guestCode}?`, "All items must already be paid.", "Check out")
      && !staffLocked && guestCode === state.guestLookupBill?.guest?.display_code) {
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
document.getElementById("openWithoutQr").addEventListener("click", () => startTableSeating());
document.getElementById("skipQr").addEventListener("click", () => startTableSeating());
document.getElementById("qrAssignmentOptions").addEventListener("click", event => {
  const button = event.target.closest("[data-select-party-qr]");
  if (button) startTableSeating(Number(button.dataset.selectPartyQr));
});

document.getElementById("closeQrAssignmentModal").addEventListener("click", closeQrAssignmentModal);
document.getElementById("cancelQrAssignment").addEventListener("click", closeQrAssignmentModal);
document.getElementById("qrAssignmentModal").addEventListener("click", (event) => {
  if (event.target === event.currentTarget) closeQrAssignmentModal();
});

document.getElementById("closeTableOrderHistoryModal").addEventListener("click", dismissTableOrderHistoryModal);
function exitTableTool() {
  if (state.tableMoveSaving || state.staffManualOrderSaving) return;
  state.tableMove = null;
  state.staffManualOrderOpen = false;
  state.staffCartOpen = false;
  state.partyActionError = "";
  renderTableOrderHistoryModal();
}

function openStaffOrder() {
  if (!state.tableOrderHistoryPartyId) return;
  state.staffManualOrderOpen = true;
  void loadDiningStaffMenu({ force: !state.staffMenuLoaded || Boolean(state.staffMenuError) });
  renderTableOrderHistoryModal();
}
document.getElementById("openStaffOrder").addEventListener("click", openStaffOrder);
document.getElementById("tableOrderHistoryList").addEventListener("click", event => {
  if (event.target.closest("[data-open-staff-order]")) openStaffOrder();
});
document.getElementById("toggleTableOrderHistoryDetails").addEventListener("click", () => {
  state.tableView = "details";
  renderTableOrderHistoryModal();
});
document.getElementById("openPayBill").addEventListener("click", () => {
  state.tableView = "payment";
  state.partyActionError = "";
  renderTableOrderHistoryModal();
});
document.getElementById("tableBack").addEventListener("click", () => {
  if (state.staffManualOrderOpen || state.tableMove) return exitTableTool();
  if (state.tableSplit) state.tableSplit = null;
  else state.tableView = ["details", "payment"].includes(state.tableView) ? "summary" : "details";
  state.partyActionError = "";
  renderTableOrderHistoryModal();
});
document.getElementById("openTableVoid").addEventListener("click", () => {
  state.tableView = "void";
  renderTableOrderHistoryModal();
});
document.getElementById("editGuestCount").addEventListener("click", () => {
  const party = getDiningParty(state.tableOrderHistoryPartyId);
  if (!party) return;
  openGuestStep({
    partyId: party.id, original: party.expected_guest_count,
    tables: state.tableOrderHistoryPartyTableCodes, qrs: getDiningPartyQrs(party.id)
  });
});
function openTableMove(action = "move") {
  const links = getDiningPartyTables(state.tableOrderHistoryPartyId, { activeOnly: true });
  if (!links.length) return;
  const from = links.map(link => link.table_code.toUpperCase());
  state.tableMove = {
    action, from, destination: state.tableOrderHistoryTableCode.toUpperCase(),
    links: links.map(link => link.id),
    selected: new Set(action === "move" ? [] : from)
  };
  state.partyActionError = "";
  renderTableOrderHistoryModal();
}
document.getElementById("openTableMove").addEventListener("click", () => openTableMove());
document.getElementById("openTableMerge").addEventListener("click", () => openTableMove("merge"));
document.getElementById("openTableGroup").addEventListener("click", () => openTableMove("group"));
document.getElementById("tableMovePanel").addEventListener("click", event => {
  const button = event.target.closest("button");
  if (!button || button.disabled || state.tableMoveSaving || !state.tableMove) return;
  if ("confirmMove" in button.dataset) return moveDiningParty();
  if (!button.dataset.moveSeat) return;
  toggleTableSeat(state.tableMove, button.dataset.moveSeat);
  state.partyActionError = "";
  renderTableOrderHistoryModal();
});

// Android can resize the whole layout or just pan and shrink the visible area.
// Let dvh handle normal resizes and avoid pinning dialogs to a pinch-zoomed view.
function updateQueenViewport() {
  const viewport = window.visualViewport;
  const root = document.documentElement;
  if (viewport?.scale === 1 && (viewport.offsetTop || viewport.height < root.clientHeight - 1)) {
    root.style.setProperty("--queen-height", `${viewport.height}px`);
    root.style.setProperty("--queen-top", `${viewport.offsetTop}px`);
  } else {
    root.style.removeProperty("--queen-height");
    root.style.removeProperty("--queen-top");
  }
  const target = document.activeElement?.closest("[data-staff-item-note]")?.parentElement
    || document.querySelector("#staffManualMenuResults .is-cart-target");
  if (target) requestAnimationFrame(() => positionStaffCartTarget(target));
}
window.visualViewport?.addEventListener("resize", updateQueenViewport);
window.visualViewport?.addEventListener("scroll", updateQueenViewport);
window.addEventListener("resize", updateQueenViewport);
updateQueenViewport();

const manualOrderPanel = document.getElementById("tableManualOrderPanel");
// A synthesized click can hit another button if the keyboard closes between
// touchstart and click. Resolve taps on the original cart line, allowing drags.
let cartTouch = null;
manualOrderPanel.addEventListener("touchstart", event => {
  const button = event.target.closest("[data-show-cart-item]");
  cartTouch = button && event.touches.length === 1 ? { button, start: event.touches[0] } : null;
}, { passive: true });
function movedFromCartLine(touch) {
  const { start } = cartTouch;
  return !touch || start.identifier !== touch.identifier
    || Math.hypot(touch.screenX - start.screenX, touch.screenY - start.screenY) > 10;
}
manualOrderPanel.addEventListener("touchmove", event => {
  if (cartTouch && movedFromCartLine(event.touches[0])) cartTouch.dragged = true;
}, { passive: true });
manualOrderPanel.addEventListener("touchcancel", () => { cartTouch = null; });
manualOrderPanel.addEventListener("touchend", event => {
  if (!cartTouch) return;
  const { button, dragged } = cartTouch;
  const tap = !dragged && !movedFromCartLine(event.changedTouches[0]);
  cartTouch = null;
  if (event.cancelable) event.preventDefault();
  if (tap && button.isConnected && !button.disabled && !state.staffManualOrderSaving) {
    showStaffCartItem(button.dataset.showCartItem);
  }
}, { passive: false });
manualOrderPanel.addEventListener("focusin", event => {
  const target = manualOrderPanel.querySelector(".is-cart-target");
  if (target && !target.contains(event.target)) target.classList.remove("is-cart-target");
  if (event.target.matches("[data-staff-item-note]")) {
    const row = event.target.parentElement;
    requestAnimationFrame(() => positionStaffCartTarget(row));
  }
});
manualOrderPanel.addEventListener("input", event => {
  if (event.target.id === "staffManualMenuSearch") {
    state.staffMenuQuery = event.target.value;
    refreshStaffMenuSearchResults();
  } else if (event.target.id === "staffManualNote") {
    state.staffManualNote = event.target.value;
  } else if (event.target.dataset.staffItemNote) {
    const id = event.target.dataset.staffItemNote;
    if (!state.staffManualCart[id]) return;
    const note = event.target.value;
    if (note) state.staffItemNotes[id] = note;
    else delete state.staffItemNotes[id];
    // Mirror the other view without replacing the focused input during IME composition.
    for (const field of manualOrderPanel.querySelectorAll(`[data-staff-item-note="${CSS.escape(id)}"]`)) {
      if (field !== event.target) field.value = note;
    }
    manualOrderPanel.querySelector(`[data-cart-item="${CSS.escape(id)}"]`)?.toggleAttribute("data-has-note", !!note.trim());
  }
});
manualOrderPanel.addEventListener("keydown", event => {
  if (!event.isComposing && event.key === "Enter" && event.target.matches("input")) event.target.blur();
});
manualOrderPanel.addEventListener("click", event => {
  const button = event.target.closest("button");
  if (!button || button.disabled || state.staffManualOrderSaving) return;
  const data = button.dataset;
  if ("toggleCart" in data) return setStaffCartView(!state.staffCartOpen);
  if (data.showCartItem) return showStaffCartItem(data.showCartItem);
  if ("submitStaffOrder" in data) return submitDiningStaffOrder();
  if ("removeUnavailable" in data) {
    for (const id of unavailableStaffCartIds()) {
      delete state.staffManualCart[id];
      delete state.staffItemNotes[id];
    }
    refreshStaffCart();
    return;
  }
  if (data.staffMenuCategory) {
    state.staffMenuCategory = data.staffMenuCategory;
    state.staffMenuQuery = "";
    document.getElementById("staffManualMenuSearch").value = "";
    refreshStaffMenuSearchResults();
    return;
  }
  const id = data.staffMenuIncrement || data.staffMenuDecrement;
  if (id) {
    const current = state.staffManualCart[id] || 0;
    const quantity = Math.min(50, Math.max(0, current + (data.staffMenuIncrement ? 1 : -1)));
    if (quantity) state.staffManualCart[id] = quantity;
    else {
      delete state.staffManualCart[id];
      delete state.staffItemNotes[id];
    }
    // Don't replace the menu on every tap. Keep the same row under the finger.
    const row = document.querySelector(`#staffManualMenuResults [data-staff-menu-row="${CSS.escape(id)}"]`);
    if (row) {
      row.querySelector(".staff-order-stepper span").textContent = quantity;
      row.querySelector("[data-staff-menu-decrement]").disabled = !quantity;
      row.querySelector("[data-staff-menu-increment]").disabled = quantity >= 50;
      if (!quantity) {
        row.querySelector("[data-staff-item-note]").value = "";
        row.classList.remove("is-cart-target");
      }
    }
    refreshStaffCart(id);
  } else if ("clearStaffOrder" in data) {
    state.staffManualCart = {};
    state.staffItemNotes = {};
    state.staffOrderAttempt = null;
    refreshStaffMenuSearchResults();
    refreshStaffCart();
  }
});
document.addEventListener("change", (event) => {
  const input = event.target.closest("[data-payment-item]");
  if (!input) return;
  const id = Number(input.dataset.paymentItem);
  if (input.checked) state.uncheckedPaymentItems.delete(id);
  else state.uncheckedPaymentItems.add(id);
});
document.getElementById("tableOrderLedgerPanel").addEventListener("click", handleServiceAction);
document.getElementById("tableOrderHistoryModal").addEventListener("click", async (event) => {
  if (event.target === event.currentTarget) return dismissTableOrderHistoryModal();
  const button = event.target.closest("button");
  if (!button || button.disabled || state.partyPaymentSaving || state.tableSessionEnding) return;
  const data = button.dataset;
  if ("billRetry" in data) return loadTableOrderBalance(state.tableOrderHistoryPartyId);
  if (state.tableOrderBalanceBusy) return;
  if ("closeTable" in data) return endSelectedTableSession();
  if ("recordPartyPayment" in data) return recordSelectedPartyPayment();

  const plan = state.tableSplit;
  const balance = state.tableOrderBalance;
  if (!balance?.ledger_enabled) return;
  if ("startSplit" in data) {
    state.tableSplit = DiningBill.resume(balance) || DiningBill.create(balance, true);
    document.getElementById("tableOrderHistoryList").scrollTop = 0;
  } else if (plan && "billIndex" in data) {
    plan.active = Number(data.billIndex);
  } else if (plan?.count === 2 && data.billCount === "-1") {
    const changed = plan.groups.some(group => group.owners.length > 1 || group.owners.some(Boolean));
    if (changed && !await queenMessage("Return to one bill?", "All shares and bill assignments will be removed.", "One bill")) return;
    if (plan !== state.tableSplit || staffLocked) return;
    state.tableSplit = null;
  } else if (plan && data.billCount) {
    const even = plan.groups.length === 1 && !plan.groups[0].id &&
      plan.groups[0].owners.every((owner, index) => owner === index + 1);
    DiningBill.resize(plan, plan.count + Number(data.billCount));
    if (even) DiningBill.splitEvenly(plan, balance);
  } else if (plan && ("even" in data || "resetSplit" in data)) {
    if (plan.groups.some(g => g.owners.length > 1 || g.owners.some(Boolean))
        && !await queenMessage("Replace bill assignments?", "Current shares and bill assignments will be removed.",
          "even" in data ? "Split evenly" : "Reset bills")) return;
    if (plan !== state.tableSplit || staffLocked) return;
    if ("even" in data) DiningBill.splitEvenly(plan, balance);
    else {
      state.tableSplit = DiningBill.create(balance, true);
      DiningBill.resize(state.tableSplit, plan.count);
    }
    document.getElementById("tableOrderHistoryList").scrollTop = 0;
  } else if (plan && "shareUnit" in data) {
    return openSplitItem(plan, Number(data.shareUnit));
  } else if (plan && "billUnit" in data) {
    DiningBill.assign(plan, Number(data.billUnit), Number(data.piece));
  } else return;
  state.partyActionError = "";
  renderTableOrderHistoryModal();
});

document.getElementById("refreshRequestsBtn").addEventListener("click", () => {
  void refreshBusinessDay();
  refreshDiningRequests({ manual: true });
});

const correctionDialog = document.getElementById("correctionDialog");
const correctionForm = correctionDialog.querySelector("form");
let pendingCorrection = null;

function setOrderEditMode(enabled) {
  state.orderEditMode = enabled;
  const button = document.getElementById("editOrders");
  button.setAttribute("aria-pressed", String(enabled));
  button.textContent = enabled ? "Done" : "Edit orders";
  document.getElementById("orderEditHint").hidden = !enabled;
  if (correctionDialog.open) correctionDialog.close();
  if (!staffLocked) renderDiningRequests();
}
document.getElementById("editOrders").addEventListener("click", () => setOrderEditMode(!state.orderEditMode));

function openOrderCorrection(button) {
  const { correction: action, requestId, correctItem } = button.dataset;
  if (staffLocked || (action === "void" ? state.tableView !== "void" : action !== "undo" && !state.orderEditMode)) return;
  const request = state.diningRequests.find(r => r.id === Number(requestId));
  if (!request || !isRequestInCurrentDiningSession(request) || state.requestUpdatingIds.has(request.id)) return;
  const item = getServiceItems(request).find(i => Number(i.orderItemId) === Number(correctItem));
  if (action === "undo" && (!canUndoServe(request, item) || state.requestTransitionCooldownIds.has(request.id))) return;
  if (!item && action !== "reopen") return;
  const max = action === "delete" ? Number(item.quantity) - servedCount(item)
    : action === "void" ? servedCount(item) : 1;
  if (max < 1) return;
  pendingCorrection = { request, item, action, max };
  correctionForm.reset();
  const title = correctionLabels[action];
  document.getElementById("correctionTitle").textContent = `${title} · ${getRequestLocationLabel(request)}`;
  const name = item ? [queenMenuName(item, ""), formatOrderItemCustomizations(item.customizations), item.note].filter(Boolean).join(" · ")
    : `${getServiceItems(request).reduce((n, i) => n + Number(i.quantity), 0)} items`;
  document.getElementById("correctionTarget").textContent = `Order #${request.id} · ${name}`;
  document.getElementById("correctionInfo").textContent = {
    delete: `${max} unserved. Delete from the order and reduce the bill?`,
    void: `${max} served. Void from the bill and keep the service record?`,
    undo: "Return one unit to In progress? The bill stays the same.",
    reopen: "Return this entire order to New and reset all served counts? The bill stays the same."
  }[action];
  correctionForm.elements.units.max = max;
  updateCorrectionCount();
  document.getElementById("correctionUnits").hidden = max === 1;
  document.getElementById("correctionReason").hidden = !["delete","void"].includes(action);
  correctionForm.elements.reason.required = action === "void";
  correctionForm.elements.reason.placeholder = action === "void" ? "Required" : "Optional";
  document.getElementById("correctionError").hidden = true;
  correctionForm.querySelector("[type=submit]").textContent = title;
  correctionForm.querySelector("[type=submit]").disabled = false;
  correctionDialog.showModal();
}

function updateCorrectionCount() {
  const units = correctionForm.elements.units;
  correctionForm.querySelector('[data-step="-1"]').disabled = units.valueAsNumber <= 1;
  correctionForm.querySelector('[data-step="1"]').disabled = units.valueAsNumber >= Number(units.max);
}
correctionForm.elements.units.addEventListener("input", updateCorrectionCount);
correctionForm.querySelectorAll("[data-step]").forEach(button => {
  button.addEventListener("click", () => {
    correctionForm.elements.units.stepUp(Number(button.dataset.step));
    updateCorrectionCount();
  });
});
correctionDialog.querySelector("[data-dismiss]").onclick = () => correctionDialog.close();
correctionDialog.addEventListener("cancel", e => {
  if (pendingCorrection?.saving) e.preventDefault();
});
correctionForm.addEventListener("submit", async event => {
  event.preventDefault();
  const draft = pendingCorrection;
  if (!draft || draft.saving || staffLocked) return;
  const { request, item, action, max } = draft;
  const units = correctionForm.elements.units.valueAsNumber;
  const reason = correctionForm.elements.reason.value.trim();
  const error = document.getElementById("correctionError");
  const confirm = correctionForm.querySelector("[type=submit]");
  if (action === "void" && !reason) {
    error.textContent = "Enter a reason for this void.";
    error.hidden = false;
    return;
  }
  if (!Number.isInteger(units) || units < 1 || units > max) return;
  const isVoid = action === "void";
  if (state.requestUpdatingIds.has(request.id) || state.partyPaymentSaving || state.tableSessionEnding
      || (isVoid ? request.party_id !== state.tableOrderHistoryPartyId : action !== "undo" && !state.orderEditMode)) return;
  draft.saving = true;
  state.requestUpdatingIds.add(request.id);
  if (isVoid) state.adjustmentSavingIds.add(item.orderItemId);
  state.requestActionError = state.partyActionError = "";
  error.hidden = true;
  confirm.disabled = true;
  confirm.textContent = "Saving…";
  correctionForm.querySelector("[data-dismiss]").disabled = true;
  renderDiningRequests();
  try {
    const current = state.diningRequests.find(r => r.id === request.id);
    if (!current || current.updated_at !== request.updated_at || !isRequestInCurrentDiningSession(current)) {
      throw new Error("ORDER_PROGRESS_CHANGED");
    }
    if (action === "undo" && (current.party_id !== request.party_id
        || !canUndoServe(current, getServiceItems(current).find(i => i.orderItemId === item.orderItemId)))) {
      throw new Error("ORDER_PROGRESS_CHANGED");
    }
    const result = await callQueenDiningRpc("correct_dining_order", {
      p_branch: branchLabel.toLowerCase(), p_request_id: request.id,
      p_order_item_id: item ? Number(item.orderItemId) : null, p_action: action,
      p_units: units, p_expected_updated_at: request.updated_at,
      p_reason: reason, p_idempotency_key: createPaymentIdempotencyKey()
    });
    mergeDiningRequestRows([normalizeDiningRequest(result.request)]);
    if (state.tableOrderHistoryPartyId === request.party_id) {
      ++balanceLoadId;
      state.tableOrderBalanceBusy = false;
      if (Number(result.balance?.paid)) await loadTableOrderBalance(request.party_id);
      else state.tableOrderBalance = result.balance;
      if (isVoid) state.tableView = "details";
    }
    correctionDialog.close();
    state.requestTransitionCooldownIds.add(request.id);
    setTimeout(() => {
      state.requestTransitionCooldownIds.delete(request.id);
      renderDiningRequests();
    }, 600);
  } catch (err) {
    window.ehwaReportError?.("order-correction", err);
    error.textContent = /PAID_ORDER_ITEM_LOCKED/.test(err.message)
      ? "This item already has a payment. It cannot be deleted or voided."
      : /ORDER_PROGRESS_CHANGED|INACTIVE_ORDER/.test(err.message)
      ? "This order has changed or closed. Check the latest items."
      : "Could not verify the change. Check the order before trying again.";
    error.hidden = false;
    void refreshDiningRequests({manual: true});
  } finally {
    draft.saving = false;
    state.requestUpdatingIds.delete(request.id);
    if (isVoid) state.adjustmentSavingIds.delete(item.orderItemId);
    correctionForm.querySelector("[data-dismiss]").disabled = false;
    confirm.textContent = correctionLabels[action];
    renderDiningRequests();
  }
});


function handleServiceAction(event) {
  const table = event.target.closest("[data-open-table]");
  if (table) {
    openTableOrderHistoryModal(table.dataset.openTable);
    return;
  }
  const button = event.target.closest("button[data-request-id]");
  if (!button || button.disabled) return;
  if (button.dataset.correction) return openOrderCorrection(button);
  if (button.dataset.serveItem || button.dataset.requestStatus) void updateDiningRequestStatus(button.dataset);
}

function bindServiceQueue(queue) {
  let press = null;
  let suppressClick = false;
  let tapTarget = null;
  // A touch click may be retargeted after a realtime redraw. Match the
  // original action and counts even when the button itself was replaced.
  const actionKey = target => JSON.stringify(target.closest("button")?.dataset ?? null);
  function endPress(cancel = true) {
    if (!press) return;
    window.clearTimeout(press.timer);
    press.button.classList.remove("is-holding");
    press = null;
    suppressClick = cancel;
  }

  queue.addEventListener("pointerdown", event => {
    endPress();
    if (!event.isPrimary || event.button !== 0) return;
    suppressClick = false;
    tapTarget = actionKey(event.target);
    const button = event.target.closest("button[data-serve-all]");
    if (!button || button.disabled) return;
    const { pointerId, clientX: x, clientY: y } = event;
    const snapshot = button.dataset.serveAll;
    button.classList.add("is-holding");
    const timer = window.setTimeout(() => {
      endPress();
      // Realtime can replace or move the ticket during the hold. Only act
      // if the exact original counts and IDs are still under the finger.
      const live = document.elementFromPoint(x, y)?.closest("button[data-serve-all]");
      if (document.hidden || state.orderEditMode || !live || live.disabled || !queue.contains(live)
          || live.dataset.serveAll !== snapshot) return;
      void updateDiningRequestStatus(live.dataset, JSON.parse(snapshot));
    }, 600);
    press = { button, pointerId, x, y, timer };
  });
  window.addEventListener("pointermove", event => {
    if (press?.pointerId === event.pointerId
        && Math.hypot(event.clientX - press.x, event.clientY - press.y) > 10) endPress();
  });
  window.addEventListener("pointerup", event => {
    if (press?.pointerId === event.pointerId) endPress(false);
  });
  window.addEventListener("pointercancel", () => endPress());
  window.addEventListener("blur", () => endPress());
  document.addEventListener("visibilitychange", () => endPress());
  document.addEventListener("scroll", () => endPress(), true);
  queue.addEventListener("contextmenu", event => {
    if (event.target.closest("[data-serve-all]")) event.preventDefault();
  });
  queue.addEventListener("click", event => {
    // A touch click may land on the next row after a successful hold.
    // A fresh pointerdown clears the guard. Keyboard clicks have detail 0.
    if (event.detail && (suppressClick || (tapTarget !== null && tapTarget !== actionKey(event.target)))) {
      return event.preventDefault();
    }
    handleServiceAction(event);
  });
}

bindServiceQueue(document.getElementById("requestQueue"));

async function startQueenShift() {
  const gate = document.getElementById("shiftStartGate");
  if (staffLocked || gate.hidden || gate.disabled) return;
  const message = document.getElementById("shiftStartMessage");
  if (!state.orderSoundEnabled || gate.dataset.visualOnly) {
    gate.hidden = true;
    muteOrderAlarm();
    void offerBusinessDayOpening();
    return;
  }
  gate.disabled = true;
  if (message) message.textContent = "Enabling order and reservation alerts…";

  const enabled = await enableOrderAlarm();
  if (enabled) {
    gate.hidden = true;
    gate.disabled = false;
    startOrderAlarm();
    void offerBusinessDayOpening();
    return;
  }

  gate.disabled = false;
  gate.dataset.visualOnly = "true";
  const fallback = "Sound unavailable. Tap to continue with visual alerts only.";
  gate.setAttribute("aria-label", fallback);
  if (message) message.textContent = fallback;
}
document.getElementById("shiftStartGate").addEventListener("click", startQueenShift);
const openRequestQueue = (requestId = null) => {
  document.querySelector('[data-queen-tab="online"]')?.click();
  if (requestId && state.orderEditMode) setOrderEditMode(false);
  else renderDiningRequests();
  if (requestId) {
    const confirm = document.querySelector(
      `#requestQueue .incoming-orders [data-request-id="${requestId}"][data-request-status="preparing"]`
    );
    if (confirm) {
      confirm.scrollIntoView({ block: "center", behavior: "instant" });
      return;
    }
  }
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
function openAlertDestination(kind) {
  if (kind === "reservation") openReservationQueue();
  else openRequestQueue();
}
document.getElementById("orderAlertReviewBtn").addEventListener("click", () => {
  openAlertDestination(document.getElementById("orderAlertBar").dataset.alert);
});
document.getElementById("orderAlertTitle").addEventListener("click", event => {
  const button = event.target.closest("[data-alert]");
  if (button) openAlertDestination(button.dataset.alert);
});
document.getElementById("fullscreenOrderAlert").addEventListener("click", event => {
  const kind = event.target.closest("[data-alert]")?.dataset.alert;
  if (!kind) return;
  const alarmReady = enableOrderAlarm();
  getUnconfirmedDiningRequests().forEach(request => state.dismissedFullscreenRequestIds.add(request.id));
  getPendingReservations().forEach(reservation => state.dismissedFullscreenReservationKeys.add(getAlertQueueKey(reservation)));
  syncUnconfirmedRequestAlert();
  openAlertDestination(kind);
  alarmReady.then(enabled => { if (enabled) startOrderAlarm(); });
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

// Show a single field error in the same dialog style as the rest of Queen.
document.addEventListener("invalid", event => {
  const input = event.target;
  if (!input.form) return;
  event.preventDefault();
  if (document.querySelector(".queen-message[open]")) return;
  const name = input.labels?.[0]?.firstChild?.textContent?.trim() || input.getAttribute("aria-label");
  queenMessage(name || "Check this field", input.validationMessage).then(() => {
    if (!staffLocked && input.isConnected) input.focus();
  });
}, true);

document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    if (document.querySelector("dialog[open]")) return;
    if (document.getElementById("tableOrderHistoryModal")?.classList.contains("is-open")) {
      if (state.staffManualOrderOpen || state.tableView !== "summary") document.getElementById("tableBack").click();
      else dismissTableOrderHistoryModal();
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
  if (!staffAppStarted) return;
  state.orderVerifiedAt = 0;
  renderOrderSync();
  showReservationStatus("오프라인");
});
window.addEventListener("online", () => {
  if (!staffAppStarted) return;
  state.orderVerifiedAt = 0;
  renderOrderSync();
  if (state.staffMenuError && canRefreshDining()) void loadDiningStaffMenu({ force: true });
  queueDiningReconciliation();
  showReservationStatus("재연결 중", "checking");
  void performAutoRefresh();
});
document.addEventListener("visibilitychange", () => {
  if (document.hidden) return;
  if (!staffAppStarted) return;
  void offerBusinessDayOpening();
  if (state.staffMenuError && canRefreshDining()) void loadDiningStaffMenu({ force: true });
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
  if (submitButton.disabled) return;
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
(() => {
  const settings = document.getElementById("queenSettings");
  const shortcut = document.getElementById("queenFullscreen");
  const language = document.getElementById("queenMenuLanguage");
  const sound = document.getElementById("queenAlertSound");
  const status = document.getElementById("queenSoundStatus");
  const prefix = "ehwa_queen:" + QR_STORE + ":";
  const save = (key, value) => {
    try { localStorage.setItem(prefix + key, value); } catch { /* Session only. */ }
  };
  try {
    const saved = localStorage.getItem(prefix + "language");
    if (saved === "en" || saved === "ko") state.menuLanguage = saved;
    state.orderSoundEnabled = localStorage.getItem(prefix + "sound") !== "off";
  } catch { /* Local storage is optional. */ }

  function setIcon(button, name) {
    const icon = button.querySelector("use");
    const sprite = icon.getAttribute("href").split("#")[0];
    icon.setAttribute("href", sprite + "#" + name);
  }

  if (document.fullscreenEnabled && document.documentElement.requestFullscreen && document.exitFullscreen) {
    const syncFullscreen = () => {
      const active = Boolean(document.fullscreenElement);
      shortcut.title = active ? "Exit full screen" : "Full screen";
      shortcut.setAttribute("aria-label", shortcut.title);
      setIcon(shortcut, active ? "collapse" : "expand");
    };
    shortcut.hidden = false;
    shortcut.addEventListener("click", async () => {
      shortcut.disabled = true;
      try {
        if (document.fullscreenElement) await document.exitFullscreen();
        else await document.documentElement.requestFullscreen();
      } catch {
        queenMessage("Full screen unavailable", "The browser couldn’t switch display modes. Try again from the browser menu.");
      } finally {
        shortcut.disabled = false;
      }
    });
    document.addEventListener("fullscreenchange", syncFullscreen);
    syncFullscreen();
  }

  if (!state.orderSoundEnabled) {
    const message = "Tap anywhere to start with visual alerts only";
    document.getElementById("shiftStartMessage").textContent = message;
    document.getElementById("shiftStartGate").setAttribute("aria-label", message);
  }
  function showSoundSetting() {
    const enabled = state.orderSoundEnabled && state.orderAlarmUnlocked;
    sound.setAttribute("aria-checked", String(enabled));
    sound.querySelector("span").textContent = enabled ? "On" : "Off";
    setIcon(sound, enabled ? "sound" : "mute");
    status.textContent = state.orderAlarmUnsupported ? "Sound unavailable in this browser. Visual alerts are on."
      : enabled ? "Orders, calls and reservations" : "Visual alerts only";
  }
  sound.addEventListener("click", async () => {
    if (state.orderAlarmUnlocked) {
      muteOrderAlarm();
      save("sound", "off");
      showSoundSetting();
      return;
    }
    sound.disabled = true;
    status.textContent = "Enabling alert sound…";
    state.orderSoundEnabled = true;
    const enabled = await enableOrderAlarm();
    sound.disabled = false;
    if (staffLocked) return;
    if (enabled) {
      save("sound", "on");
      // Pending alerts already ring as part of enabling the alarm.
      if (!hasAudibleOperationsAlerts()) playOrderAlarmPattern();
    } else {
      muteOrderAlarm();
    }
    showSoundSetting();
    if (!enabled) status.textContent = "Sound unavailable. Visual alerts are still on.";
  });

  language.addEventListener("change", () => {
    state.menuLanguage = language.value;
    save("language", language.value);
    queenMenuNotes.render();
    renderDiningRequests();
  });
  document.getElementById("queenSettingsButton").addEventListener("click", () => {
    language.value = state.menuLanguage;
    showSoundSetting();
    settings.showModal();
  });
  settings.addEventListener("click", event => {
    if (event.target === settings) settings.close();
  });
})();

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
    if (viewId !== "online" && state.orderEditMode) setOrderEditMode(false);

    tabs.forEach((tab) => {
      const isActive = tab.dataset.queenTab === viewId;
      tab.classList.toggle("is-active", isActive);
      tab.setAttribute("aria-pressed", isActive ? "true" : "false");
    });

    views.forEach((view) => {
      view.classList.toggle("is-active", view.dataset.view === viewId);
    });
    if (viewId === "notes") queenMenuNotes.show();
    refreshMapMinutes();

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
