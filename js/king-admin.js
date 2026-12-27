(function () {
  "use strict";

  const SUPABASE_CONFIG = {
    url: "https://pzhzdjsjfdzbzkhnaxmc.supabase.co",
    anonKey: "sb_publishable_3Ox2JIQXVLwusT-xzIMJ4g_YXTR5q8e"
  };
  const KING_REF_SESSION_KEY = "ehwa:king:ref-session";
  const TRASH_PAGE_SIZE = 30;
  const {
    escapeHtml, formatInputDate, addDays, toSafeDate, formatDateLabel, parseGuestCount,
    alertTitle, needsReservationConfirmation, renderReservationCard,
    writeReservation, openReservationEditor
  } = window.ReservationUI;

  const reservationBranches = [
    { key: "downtown", label: "다운타운", dashboard: ReservationAPI.dashboard("downtown") },
    { key: "uptown", label: "업타운", dashboard: ReservationAPI.dashboard("uptown") }
  ];

  const MENU_SELECT = "id,branches,sort_order,all_sort_order,category,label,name_ko,name_en,translation_en,description,price,image_url,tags,ingredient,is_available,updated_at,flavor_group";

  const DEFAULT_CATEGORY_ORDER = [
    "Drinks", "Mains", "Fried Chicken", "Tteokbokki", "Soups",
    "Korean Pancakes", "Rice & Noodles", "Small Plates", "Desserts"
  ];

  const DETAIL_FIELDS = [
    "sort_order",
    "all_sort_order",
    "category",
    "label",
    "name_ko",
    "name_en",
    "translation_en",
    "price",
    "image_url",
    "description",
    "tags",
    "ingredient",
    "is_available"
  ];

  const ASSET_PREFIX = window.location.pathname.includes("/test/") ? "../" : "";
  const FALLBACK_IMAGE = `${ASSET_PREFIX}img/edited/ehwa.png`;
  const SORT_BASE_STEP = 1000;
  const FALLBACK_SERVER_REFS = [];
  const SCHEDULE_BRANCHES = [
    { key: "uptown", label: "Uptown", color: "#8f2438", bg: "#fff3ed", border: "#e6b9b0" },
    { key: "downtown", label: "Downtown", color: "#245f51", bg: "#f1fbf5", border: "#b9d8c9" }
  ];
  const ontarioHolidayCache = new Map();
  const refs = {};

  const state = {
    activeTab: "reservations",
    reservations: [],
    reservationDate: ReservationUI.businessDate(),
    reservationBranch: "all",
    reservationTrash: false,
    reservationUnanswered: false,
    trashLimit: TRASH_PAGE_SIZE,
    reservationDialogItem: null,
    reservationAlerts: [],
    reservationRequest: 0,
    reservationLoading: false,
    reservationSaving: false,
    resumeReservationAlert: false,
    accessRequests: [],
    employees: [],
    employeeShowInactive: false,
    menuSession: null,
    refSession: null,
    menuItems: [],
    menuNumbers: {},
    commonMenu: null,
    menuSearch: "",
    menuCategory: "all",
    menuBranch: "downtown",
    menuMode: "manage",
    menuSorting: false,
    menuUnique: false,
    menuOrderView: "all",
    menuOrderRows: [],
    categoryOrder: [],
    menuSaving: false,
    menuEditor: null,
    scheduleWeekStart: "",
    scheduleWeekWindowStart: "",
    scheduleMonthCursor: null,
    scheduleMonthSelectedDate: "",
    scheduleCalendarEvents: [],
    scheduleWeeks: [],
    scheduleAvailability: [],
    scheduleFetchToken: 0,
    scheduleDataLoaded: false,
    scheduleStaff: [],
    scheduleUsingFallbackStaff: false,
    scheduleWeek: null,
    scheduleShifts: [],
    scheduleShiftNotes: new Map(),
    scheduleSelectedStaffKey: "",
    scheduleSelectedCellKey: "",
    scheduleDetailsOpen: false,
    scheduleNoteTarget: null,
    scheduleNotePressTimer: null,
    scheduleNotePressStart: null,
    scheduleNoteSuppressClickUntil: 0,
    calendarCursor: startOfMonth(new Date()),
    calendarSelectedDate: formatInputDate(new Date()),
    calendarSelectedStaffKey: "",
    calendarStaff: [],
    calendarAvailability: [],
    calendarDataLoaded: false,
    calendarFetchToken: 0,
    sortables: {
      visual: null,
      all: null,
      category: null,
      menu: null
    }
  };

  const supabaseClient = window.supabase?.createClient(SUPABASE_CONFIG.url, SUPABASE_CONFIG.anonKey);
  const branchStatus = KingStatus.create(supabaseClient, reservationBranches, ASSET_PREFIX);
  let refSupabaseClient = null;
  let refSessionExpiryTimer = null;

  function hasAdminAccess() {
    return Boolean(state.menuSession?.access_token);
  }

  function hasActiveRefSession() {
    if (!state.refSession?.token || !state.refSession?.expires_at) return false;
    return new Date(state.refSession.expires_at).getTime() > Date.now();
  }

  function hasRefCalendarAccess() {
    return hasActiveRefSession() && state.refSession.can_view_calendar === true;
  }

  function hasRefScheduleAccess() {
    return hasActiveRefSession() && state.refSession.can_manage_schedule === true;
  }

  function canAccessTab(tabName) {
    if (tabName === "reservations") return true;
    if (tabName === "calendar") return hasAdminAccess() || hasRefCalendarAccess();
    if (tabName === "schedule") return hasAdminAccess() || hasRefScheduleAccess();
    if (tabName === "status" || tabName === "menu" || tabName === "staff") return hasAdminAccess();
    return false;
  }

  function createRefSupabaseClient(token) {
    if (!window.supabase?.createClient || !token) return null;
    return window.supabase.createClient(SUPABASE_CONFIG.url, SUPABASE_CONFIG.anonKey, {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
        detectSessionInUrl: false,
        storageKey: "king-ref-api-client"
      },
      global: {
        headers: { "x-king-ref-session": token }
      }
    });
  }

  function persistRefSession(session) {
    state.refSession = session;
    refSupabaseClient = createRefSupabaseClient(session?.token);
    window.clearTimeout(refSessionExpiryTimer);
    const expiresIn = Math.max(0, new Date(session?.expires_at).getTime() - Date.now());
    refSessionExpiryTimer = window.setTimeout(() => {
      clearRefSessionState();
      clearUnavailableAccessData();
      updateAccessNavigation();
      setActiveTab("reservations");
    }, Math.min(expiresIn, 2147483647));
    try {
      window.sessionStorage.setItem(KING_REF_SESSION_KEY, JSON.stringify(session));
    } catch (_error) {
      // The in-memory session still works when browser storage is unavailable.
    }
  }

  function clearRefSessionState() {
    window.clearTimeout(refSessionExpiryTimer);
    refSessionExpiryTimer = null;
    state.refSession = null;
    refSupabaseClient = null;
    try {
      window.sessionStorage.removeItem(KING_REF_SESSION_KEY);
    } catch (_error) {
      // Ignore unavailable browser storage.
    }
  }

  function restoreRefSession() {
    try {
      const stored = JSON.parse(window.sessionStorage.getItem(KING_REF_SESSION_KEY) || "null");
      if (!stored?.token || !stored?.expires_at || new Date(stored.expires_at).getTime() <= Date.now()) {
        clearRefSessionState();
        return;
      }
      persistRefSession(stored);
    } catch (_error) {
      clearRefSessionState();
    }
  }

  function getCalendarAccess() {
    if (hasAdminAccess() && supabaseClient) {
      return {
        client: supabaseClient,
        isAdmin: true,
        availability: "noble_staff_availability",
        preferences: "noble_staff_preferences"
      };
    }
    if (hasRefCalendarAccess() && refSupabaseClient) {
      return {
        client: refSupabaseClient,
        isAdmin: false,
        staff: "king_ref_staff_directory",
        availability: "king_ref_staff_availability",
        preferences: "king_ref_staff_preferences"
      };
    }
    return null;
  }

  function getScheduleAccess() {
    if (hasAdminAccess() && supabaseClient) {
      return {
        client: supabaseClient,
        isAdmin: true,
        staff: "employee_refs",
        availability: "noble_staff_availability",
        preferences: "noble_staff_preferences",
        weeks: "noble_schedule_weeks",
        shifts: "noble_schedule_shifts",
        events: "king_schedule_calendar_events"
      };
    }
    if (hasRefScheduleAccess() && refSupabaseClient) {
      return {
        client: refSupabaseClient,
        isAdmin: false,
        staff: "king_ref_staff_directory",
        availability: "king_ref_staff_availability",
        preferences: "king_ref_staff_preferences",
        weeks: "king_ref_schedule_weeks",
        shifts: "king_ref_schedule_shifts",
        events: "king_ref_schedule_calendar_events"
      };
    }
    return null;
  }

  function byId(id) {
    return document.getElementById(id);
  }

  function cacheRefs() {
    [
      "todayHeading",
      "metricSelectedDate",
      "metricReservationsLabel",
      "metricReservations",
      "metricDowntown",
      "metricUptown",
      "staffGroup",
      "staffGroupToggle",
      "staffGroupOptions",
      "kingModifyLink",
      "kingAccessButton",
      "kingAccessModal",
      "kingAccessClose",
      "kingAccessSummary",
      "kingAccessLogoutBtn",
      "kingRefLoginForm",
      "kingRefInput",
      "kingRefLoginStatus",
      "kingAdminLoginForm",
      "kingAdminEmail",
      "kingAdminPassword",
      "kingAdminLoginStatus",
      "reservationDateLabel",
      "reservationDayChips",
      "reservationBranchChips",
      "reservationRefreshBtn",
      "reservationUnansweredBtn",
      "reservationTrashBtn",
      "reservationNotice",
      "reservationEditor",
      "reservationEditSave",
      "reservationEditError",
      "reservationRemoveDialog",
      "reservationRemoveName",
      "reservationRemoveSummary",
      "reservationRemoveCancel",
      "reservationRemoveConfirm",
      "reservationRemoveError",
      "reservationAlertsBtn",
      "reservationAlert",
      "reservationAlertCount",
      "reservationAlertDetails",
      "reservationAlertError",
      "reservationAlertLater",
      "reservationConfirmBtn",
      "reservationStatus",
      "reservationList",
      "employeeCountLabel",
      "employeeAddBtn",
      "employeeRefreshBtn",
      "employeeShowInactiveBtn",
      "employeeStatus",
      "accessRequestList",
      "employeeList",
      "employeeEditorModal",
      "employeeEditorTitle",
      "employeeEditorForm",
      "employeeEditId",
      "employeeEditRequestId",
      "employeeEditName",
      "employeeEditRefCode",
      "employeeEditPhone",
      "employeeEditBranch",
      "employeeEditRole",
      "employeeEditStatus",
      "employeeEditorClose",
      "employeeEditorCancel",
      "staffCalendarStatus",
      "staffCalendarStaffList",
      "staffCalendarView",
      "staffCalendarSelectedName",
      "staffCalendarSelectedMeta",
      "staffCalendarPrevBtn",
      "staffCalendarNextBtn",
      "staffCalendarMonthLabel",
      "staffCalendarSummary",
      "staffCalendarGrid",
      "staffCalendarDateDetail",
      "staffCalendarFixedUnavailable",
      "staffCalendarFixedPreferred",
      "staffCalendarWorkStyle",
      "staffCalendarMaxWeeklyShifts",
      "staffCalendarPreferredBranch",
      "menuSessionLabel",
      "menuAuthCard",
      "menuWorkspace",
      "menuAdminEmail",
      "menuAdminPassword",
      "menuSignInBtn",
      "menuSignOutBtn",
      "menuAuthStatus",
      "menuSearchInput",
      "menuCategoryFilter",
      "menuBranchFilter",
      "menuRefreshBtn",
      "menuAddBtn",
      "menuStatus",
      "menuModeTabs",
      "menuCategoryChips",
      "menuVisualPanel",
      "menuOrderPanel",
      "menuList",
      "menuOrderChips",
      "menuOrderHeading",
      "menuCategoryOrderBtn",
      "menuCategoryOrderList",
      "menuOrderList",
      "menuSaveCategoryOrderBtn",
      "menuSaveMenuOrderBtn",
      "menuCategoryOrderModal",
      "menuCategoryOrderClose",
      "menuCategoryOrderCancel",
      "menuEditorModal",
      "menuEditorTitle",
      "menuEditorForm",
      "menuDeleteBtn",
      "menuEditorClose",
      "menuEditorCancel",
      "scheduleWeekLabel",
      "scheduleWeekStart",
      "scheduleWeekPrevBtn",
      "scheduleWeekNextBtn",
      "scheduleWeekChips",
      "scheduleMonthPrevBtn",
      "scheduleMonthNextBtn",
      "scheduleMonthLabel",
      "scheduleMonthGrid",
      "scheduleWeekCalendarNotices",
      "scheduleCalendarEventForm",
      "scheduleCalendarEventDate",
      "scheduleCalendarEventTitle",
      "scheduleCalendarEventList",
      "scheduleCalendarEventStatus",
      "scheduleLoadBtn",
      "schedulePublishBtn",
      "scheduleAutoFillBtn",
      "scheduleDetailToggleBtn",
      "scheduleCopyImageBtn",
      "scheduleResetBtn",
      "scheduleStatus",
      "scheduleStaffList",
      "scheduleNoteModal",
      "scheduleNoteClose",
      "scheduleNoteCancel",
      "scheduleNoteForm",
      "scheduleNoteMeta",
      "scheduleNoteInput",
      "unavailableList",
      "preferredList",
      "scheduleBoard"
    ].forEach((id) => {
      refs[id] = byId(id);
    });
  }

  function startOfDay(date) {
    return new Date(date.getFullYear(), date.getMonth(), date.getDate());
  }

  function startOfWeek(date) {
    const result = startOfDay(date);
    const day = result.getDay();
    const diff = day === 0 ? -6 : 1 - day;
    result.setDate(result.getDate() + diff);
    return result;
  }

  function startOfMonth(date) {
    return new Date(date.getFullYear(), date.getMonth(), 1);
  }

  function addWeeks(date, amount) {
    return addDays(date, amount * 7);
  }

  function isSameDate(a, b) {
    return a instanceof Date &&
      b instanceof Date &&
      a.getFullYear() === b.getFullYear() &&
      a.getMonth() === b.getMonth() &&
      a.getDate() === b.getDate();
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

  let reservationSession = "";

  function updateReservationAccess() {
    const session = state.menuSession?.user?.id || state.menuSession?.access_token || state.refSession?.token || "";
    if (reservationSession === session) return;
    reservationSession = session;
    state.reservationUnanswered = false;
    state.reservationRequest++;
    state.reservationLoading = false;
    reservationBranches.forEach(branch => branch.dashboard.clear());
    syncReservations([]);
    void fetchReservations();
  }

  async function readReservations(branch) {
    const snapshot = await branch.dashboard.read(state.menuSession?.access_token,
      hasAdminAccess() ? null : state.refSession?.token, state.reservationTrash);
    return snapshot.rows.map(item => ({ ...item, branch: branch.label }));
  }

  function syncReservations(items) {
    items.sort((a, b) => {
      const dateA = toSafeDate(a.date);
      const dateB = toSafeDate(b.date);
      if (dateA && dateB && dateA.getTime() !== dateB.getTime()) return dateA - dateB;
      return parseTimeForSort(a.time) - parseTimeForSort(b.time)
        || a.branchKey.localeCompare(b.branchKey)
        || a.timestamp.localeCompare(b.timestamp) || a.id.localeCompare(b.id);
    });
    // Leave focus, scroll positions and any save error in place on an unchanged manual read.
    if (items.length && refs.reservationList.childElementCount && JSON.stringify(items) === JSON.stringify(state.reservations)) {
      if (state.resumeReservationAlert && !document.querySelector(".modal-backdrop.is-open")) renderReservationAlert(true);
      return;
    }
    const pending = new Map(items.filter(needsReservationConfirmation).map((item) => [item.key, item]));
    const remaining = [];
    for (const old of state.reservationAlerts) {
      const item = pending.get(old.key);
      if (!item || item.timestamp !== old.timestamp || item.alertType !== old.alertType || item.previous !== null && item.version !== old.version) continue;
      remaining.push(item);
      pending.delete(item.key);
    }
    const incoming = [...pending.values()];
    state.reservationAlerts = refs.reservationAlert.open
      ? [...remaining, ...incoming]
      : [...incoming, ...remaining];
    state.reservations = items;
    renderReservations();
    renderReservationAlert(incoming.length > 0 || state.resumeReservationAlert);
  }

  async function fetchReservations() {
    ReservationUI.refreshContactDay();
    if (!hasAdminAccess() && !hasActiveRefSession()) {
      setReservationStatus("예약을 보려면 관리자 또는 REF로 로그인해 주세요.");
      refs.reservationList.innerHTML = '<div class="empty-state">로그인 후 예약을 볼 수 있습니다.</div>';
      return;
    }
    if (state.reservationLoading || state.reservationSaving) return;
    const request = ++state.reservationRequest;
    const readingTrash = state.reservationTrash;
    state.reservationLoading = true;
    setReservationStatus("예약을 불러오는 중...");
    const results = await Promise.allSettled(reservationBranches.map(readReservations));
    if (request !== state.reservationRequest) return;
    state.reservationLoading = false;
    const failed = [];
    const items = results.flatMap((result, index) => {
      if (result.status === "fulfilled") return result.value;
      const branch = reservationBranches[index];
      failed.push(branch.label);
      if (result.reason?.denied) {
        branch.dashboard.clear();
        return [];
      }
      return state.reservations.filter((item) => item.branchKey === branch.key);
    });
    syncReservations(items);
    if (failed.length) {
      setReservationStatus(`${failed.join(", ")} 예약을 새로고침하지 못했습니다.`, "error");
    } else {
      const checked = new Date().toLocaleTimeString("ko-KR", { timeZone: "America/Toronto", hourCycle: "h23" });
      setReservationStatus(`두 지점 예약 · ${checked} 조회`, "success");
    }
    if (!readingTrash && state.reservationTrash && reservationBranches.some(branch => !branch.dashboard.hasHistory())) {
      void fetchReservations();
    }
  }

  function getReservationDays() {
    return ReservationUI.serviceDays(10);
  }

  function renderReservationDayChips() {
    refs.reservationDayChips.hidden = state.reservationUnanswered;
    if (state.reservationUnanswered) return;
    const days = getReservationDays();
    const selected = state.reservationTrash ? null : state.reservationDate;
    refs.reservationDayChips.innerHTML = [
      `<button class="chip-btn ${selected === "all" ? "is-active" : ""}" data-reservation-date="all" type="button">전체</button>`,
      ...days.map((value, index) => {
        const date = toSafeDate(value);
        const weekdayLabel = index === 0 ? "오늘" : new Intl.DateTimeFormat("ko-KR", { weekday: "short" }).format(date);
        const dayLabel = new Intl.DateTimeFormat("ko-KR", { month: "short", day: "numeric" }).format(date);
        return `
          <button class="chip-btn day-chip ${selected === value ? "is-active" : ""}" data-reservation-date="${value}" type="button">
            <strong>${escapeHtml(weekdayLabel)}</strong>
            <span>${escapeHtml(dayLabel)}</span>
          </button>
        `;
      })
    ].join("");
  }

  function renderReservationBranchChips() {
    refs.reservationBranchChips.querySelectorAll("[data-reservation-branch]").forEach((button) => {
      button.classList.toggle("is-active", button.dataset.reservationBranch === state.reservationBranch);
    });
  }

  function reservationLists() {
    const items = [], unsent = [], waiting = [];
    // The snapshot is already in booking order. Group all dates before filtering the regular list.
    for (const item of state.reservations) {
      if (item.reviewReason) continue;
      if (state.reservationBranch !== "all" && item.branchKey !== state.reservationBranch) continue;
      if (state.reservationTrash) {
        if (item.status === "removed") items.push(item);
        continue;
      }
      if (item.status === "removed") continue;
      const contact = ReservationUI.contactStatus(item);
      if (contact === "unsent") unsent.push(item);
      if (contact === "waiting") waiting.push(item);
      if (!state.reservationUnanswered &&
          (state.reservationDate === "all" || ReservationUI.serviceDate(item) === state.reservationDate)) {
        items.push(item);
      }
    }
    if (state.reservationTrash) items.reverse();
    return { items, unsent, waiting };
  }

  function renderReplyGroup(status, label, items) {
    if (!items.length) return "";
    return `<h4 class="reservation-reply-group" data-reply-group="${status}">${label} <span>${items.length}건</span></h4>`
      + items.map(item => renderReservationCard(item)).join("");
  }

  function renderReservationMetrics(items) {
    const downtown = items.filter((item) => item.branchKey === "downtown").length;
    const uptown = items.filter((item) => item.branchKey === "uptown").length;
    const dateLabel = formatDateLabel(state.reservationTrash || state.reservationUnanswered ? "all" : state.reservationDate);
    refs.metricSelectedDate.textContent = dateLabel;
    refs.metricReservationsLabel.textContent = state.reservationTrash ? "삭제된 예약"
      : state.reservationUnanswered ? "답장 미확인" : "예약";
    refs.metricReservations.textContent = String(items.length);
    refs.metricDowntown.textContent = String(downtown);
    refs.metricUptown.textContent = String(uptown);
    const branchLabel = state.reservationBranch === "all" ? "전체" : formatBranchLabel(state.reservationBranch);
    refs.reservationDateLabel.textContent = `${state.reservationTrash ? "휴지통" : dateLabel} / ${branchLabel}`;
  }

  function renderReservations() {
    renderReservationDayChips();
    renderReservationBranchChips();
    refs.reservationUnansweredBtn.hidden = state.reservationTrash || !reservationSession;
    refs.reservationUnansweredBtn.setAttribute("aria-pressed", String(state.reservationUnanswered));
    refs.reservationTrashBtn.setAttribute("aria-pressed", String(state.reservationTrash));
    refs.reservationTrashBtn.querySelector("span").textContent = state.reservationTrash ? "휴지통 닫기" : "휴지통";
    if (state.reservationTrash && reservationBranches.some(branch => !branch.dashboard.hasHistory())) {
      refs.reservationDateLabel.textContent = "휴지통";
      refs.metricSelectedDate.textContent = "전체";
      refs.metricReservationsLabel.textContent = "삭제된 예약";
      refs.reservationList.textContent = "휴지통을 불러오는 중…";
      for (const metric of [refs.metricReservations, refs.metricDowntown, refs.metricUptown]) metric.textContent = "—";
      return;
    }
    const { items, unsent, waiting } = reservationLists();
    refs.reservationUnansweredBtn.textContent = `답장 미확인 ${unsent.length + waiting.length}건`;
    if (state.reservationUnanswered) {
      renderReservationMetrics([...unsent, ...waiting]);
      refs.reservationList.innerHTML = renderReplyGroup("unsent", "문자 미발송", unsent)
        + renderReplyGroup("waiting", "답장 대기", waiting)
        || '<div class="empty-state">문자 미발송 또는 답장 대기 중인 예약이 없습니다.</div>';
      return;
    }
    renderReservationMetrics(items);
    const visible = state.reservationTrash ? items.slice(0, state.trashLimit) : items;
    const more = items.length > visible.length
      ? `<button class="pill-btn" type="button" data-trash-more>삭제된 예약 더 보기 (${visible.length}/${items.length})</button>` : "";
    const review = state.reservationTrash ? "" : ReservationUI.renderReviewQueue(
      state.reservations.filter(item => state.reservationBranch === "all" || item.branchKey === state.reservationBranch),
      refs.reservationList
    );
    const empty = state.reservationTrash ? "휴지통이 비어 있습니다." : "현재 조건에 맞는 예약이 없습니다.";
    refs.reservationList.innerHTML = review + (visible.length
      ? visible.map((item) => renderReservationCard(item)).join("") + more
      : `<div class="empty-state">${empty}</div>`);
  }

  function renderReservationAlert(open = false) {
    const [item] = state.reservationAlerts;
    const count = state.reservationAlerts.length;
    refs.reservationAlertsBtn.hidden = !item;
    refs.reservationAlertsBtn.textContent = `확인 대기 ${count}건`;
    if (!item) {
      state.resumeReservationAlert = false;
      refs.reservationAlert.close();
      refs.reservationAlertDetails.innerHTML = "";
      return;
    }
    if (state.activeTab !== "reservations" || (!refs.reservationAlert.open && !open)) return;
    if (refs.reservationRemoveDialog.open || refs.reservationEditor.open || document.querySelector(".modal-backdrop.is-open")) {
      state.resumeReservationAlert = true;
      return;
    }
    state.resumeReservationAlert = false;
    byId("reservationAlertTitle").textContent = alertTitle(item);
    refs.reservationAlertCount.textContent = refs.reservationAlertsBtn.textContent;
    refs.reservationAlertDetails.innerHTML = renderReservationCard(item, true);
    refs.reservationAlertError.textContent = "";
    refs.reservationConfirmBtn.textContent = hasAdminAccess() ? "예약 확인" : "로그인 후 확인";
    if (!refs.reservationAlert.open) refs.reservationAlert.showModal();
  }

  function requireReservationAdmin() {
    if (hasAdminAccess()) return true;
    state.resumeReservationAlert = refs.reservationAlert.open;
    refs.reservationAlert.close();
    refs.reservationRemoveDialog.close();
    refs.reservationEditor.close();
    openKingAccessModal(true);
    setKingAdminStatus("예약을 관리하려면 관리자 로그인이 필요합니다.");
    return false;
  }

  function handleReservationClick(event) {
    if (event.target.closest("[data-trash-more]")) {
      state.trashLimit += TRASH_PAGE_SIZE;
      renderReservations();
      return;
    }
    const button = event.target.closest("button");
    const key = button?.closest("[data-reservation-key]")?.dataset.reservationKey;
    if (!key || state.reservationSaving) return;
    const item = state.reservations.find((entry) => entry.key === key);
    if (!item) return;
    if (button.hasAttribute("data-pending")) {
      const index = state.reservationAlerts.findIndex((entry) => entry.key === key);
      if (index < 0) return;
      state.reservationAlerts.unshift(...state.reservationAlerts.splice(index, 1));
      renderReservationAlert(true);
    } else if (button.hasAttribute("data-reply")) {
      void ReservationUI.toggleContactStatus(item, action => saveReservationStatus(item, action, button));
    } else if (button.dataset.reservationAction === "edit" && requireReservationAdmin()) {
      openReservationEditor(item, (edits) => saveReservationStatus(item, "edit", refs.reservationEditSave, edits));
    } else if (["restore", "release"].includes(button.dataset.reservationAction)) {
      void saveReservationStatus(item, button.dataset.reservationAction, button);
    } else if (button.dataset.reservationAction === "remove" && requireReservationAdmin()) {
      state.reservationDialogItem = item;
      refs.reservationRemoveName.textContent = item.name || "손님";
      const count = parseGuestCount(item.people);
      refs.reservationRemoveSummary.textContent = [item.branch, item.date, item.time, count ? `${count}명` : item.people].filter(Boolean).join(" · ");
      refs.reservationRemoveError.textContent = "";
      refs.reservationRemoveDialog.showModal();
    }
  }

  let reservationNoticeTimer;
  function showReservationNotice(message) {
    window.clearTimeout(reservationNoticeTimer);
    refs.reservationNotice.textContent = message;
    reservationNoticeTimer = window.setTimeout(() => { refs.reservationNotice.textContent = ""; }, 3500);
  }

  function setReservationSaving(button, saving) {
    state.reservationSaving = saving;
    if (saving) button.setAttribute("aria-busy", "true");
    else button.removeAttribute("aria-busy");
    document.querySelectorAll("[data-reply], [data-reservation-action], #reservationCreateBtn, #reservationConfirmBtn, #reservationRemoveDialog button, #reservationEditor :is(button, input, textarea, select)")
      .forEach((el) => { el.disabled = saving; });
  }

  async function createPhoneReservation(details, branchKey) {
    if (state.reservationSaving || !requireReservationAdmin()) return;
    state.reservationRequest++;
    state.reservationLoading = false;
    setReservationSaving(refs.reservationEditSave, true);
    refs.reservationEditError.textContent = "";
    try {
      await ReservationAPI.staff(branchKey, "create", details, state.menuSession.access_token);
      refs.reservationEditor.close();
      state.reservationBranch = branchKey;
      state.reservationTrash = false;
      state.reservationUnanswered = false;
      const service = ReservationUI.serviceDate(details);
      state.reservationDate = getReservationDays().includes(service) ? service : "all";
      renderReservations();
      showReservationNotice("전화 예약을 추가했습니다.");
    } catch (error) {
      refs.reservationEditError.textContent = error.message === "duplicate"
        ? "이미 같은 예약이 있습니다." : "저장을 확인하지 못했습니다. 예약 목록을 확인해 주세요.";
      return;
    } finally {
      setReservationSaving(refs.reservationEditSave, false);
    }
    await fetchReservations();
  }

  async function saveReservationStatus(item, operation, button, edits = null) {
    if (!item || state.reservationSaving || !requireReservationAdmin()) return;
    const branch = reservationBranches.find(entry => entry.key === item.branchKey);
    // Ignore any refresh started before this write.
    state.reservationRequest += 1;
    state.reservationLoading = false;
    setReservationSaving(button, true);
    refs.reservationAlertError.textContent = "";
    refs.reservationRemoveError.textContent = "";
    refs.reservationEditError.textContent = "";
    try {
      const { rows, applied } = await writeReservation({
        item, operation, edits, accessToken: state.menuSession.access_token, readRows: () => readReservations(branch)
      });
      if (operation === "remove") refs.reservationRemoveDialog.close();
      if (edits) {
        refs.reservationEditor.close();
        if (applied && !state.reservationTrash && !state.reservationUnanswered && state.reservationDate === ReservationUI.serviceDate(item)) {
          const service = ReservationUI.serviceDate(edits);
          state.reservationDate = getReservationDays().includes(service) ? service : "all";
        }
      }
      syncReservations([...state.reservations.filter((row) => row.branchKey !== item.branchKey), ...rows]);
      if (!applied) showReservationNotice("예약이 변경되었습니다. 최신 내용을 확인해 주세요.");
      else if (operation === "remove") showReservationNotice("예약을 휴지통으로 옮겼습니다.");
      else if (operation === "restore") showReservationNotice("예약을 복구했습니다.");
      else if (edits) showReservationNotice("예약을 수정했습니다.");
    } catch (reason) {
      const card = refs.reservationList.querySelector(`[data-reservation-key="${item.key}"]`);
      const error = refs.reservationEditor.open ? refs.reservationEditError
        : refs.reservationRemoveDialog.open ? refs.reservationRemoveError
        : refs.reservationAlert.open ? refs.reservationAlertError : card?.querySelector(".reservation-error");
      const message = reason.message === "duplicate" ? "이미 같은 예약이 있습니다." : "저장을 확인하지 못했습니다. 관리자 권한과 연결을 확인한 뒤 다시 시도해 주세요.";
      if (error) error.textContent = message;
      else showReservationNotice(message);
    } finally {
      setReservationSaving(button, false);
    }
  }

  function setReservationStatus(message = "", type = "") {
    refs.reservationStatus.textContent = message;
    refs.reservationStatus.className = `status-line${type ? ` is-${type}` : ""}`;
  }

  function setEmployeeStatus(message = "", type = "") {
    refs.employeeStatus.textContent = message;
    refs.employeeStatus.className = `status-line${type ? ` is-${type}` : ""}`;
  }

  function formatDateTimeLabel(value = "") {
    const date = value ? new Date(value) : null;
    if (!date || Number.isNaN(date.getTime())) return value || "-";
    return new Intl.DateTimeFormat("ko-KR", {
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit"
    }).format(date);
  }

  function renderAccessRequestCard(item) {
    const jobRole = normalizeScheduleStaffKey(item.job_role) === "kitchen" ? "kitchen" : "server";
    return `
      <article class="request-card">
        <div class="request-top">
          <div>
            <p>${escapeHtml(formatDateTimeLabel(item.created_at))}</p>
            <h4>${escapeHtml(item.name || "이름 없음")}</h4>
          </div>
          <div class="badge-row">
            <span class="status-badge ${escapeHtml(item.branch_scope || "both")}">${escapeHtml(formatBranchLabel(item.branch_scope || "both"))}</span>
            <span class="status-badge ${jobRole}">${escapeHtml(formatJobRoleLabel(jobRole))}</span>
            <span class="status-badge hidden">${escapeHtml(item.status || "pending")}</span>
          </div>
        </div>
        <div class="reservation-meta">
          <div class="meta-box"><span>전화번호</span><strong>${escapeHtml(item.phone_number || "-")}</strong></div>
          <div class="meta-box"><span>Smart Server</span><strong>${escapeHtml(item.smart_server_number || "-")}</strong></div>
        </div>
        ${item.note ? `<div class="reservation-notes">${escapeHtml(item.note)}</div>` : ""}
        <div class="request-actions">
          <button class="pill-btn primary" type="button" data-edit-access-request="${escapeHtml(item.id)}">확인 + Edit</button>
          <button class="pill-btn danger" type="button" data-delete-access-request="${escapeHtml(item.id)}">삭제</button>
        </div>
      </article>
    `;
  }

  function getVisibleEmployees() {
    const list = state.employeeShowInactive
      ? state.employees.slice()
      : state.employees.filter((item) => item.active !== false);

    return list.sort((a, b) => {
      const inactiveA = a.active === false;
      const inactiveB = b.active === false;
      if (inactiveA !== inactiveB) return inactiveA ? -1 : 1;
      if (inactiveA && inactiveB) {
        const dateA = new Date(a.inactive_at || a.updated_at || a.created_at || 0).getTime();
        const dateB = new Date(b.inactive_at || b.updated_at || b.created_at || 0).getTime();
        return dateB - dateA;
      }
      return normalizeBranchScope(a.branch_scope).localeCompare(normalizeBranchScope(b.branch_scope))
        || String(a.staff_key || "").localeCompare(String(b.staff_key || ""));
    });
  }

  function renderEmployeeCard(item) {
    const isActive = item.active !== false;
    const name = item.staff_key || item.name || item.ref_code || "-";
    const jobRole = normalizeScheduleStaffKey(item.job_role) === "kitchen" ? "kitchen" : "server";
    return `
      <article class="employee-card ${isActive ? "" : "is-inactive"}">
        <div class="employee-top">
          <div>
            <p>${escapeHtml(item.phone_number || "전화번호 없음")}</p>
            <h4>${escapeHtml(name)}</h4>
          </div>
          <div class="badge-row">
            <span class="status-badge ${escapeHtml(normalizeBranchScope(item.branch_scope))}">${escapeHtml(formatBranchLabel(item.branch_scope))}</span>
            <span class="status-badge ${jobRole}">${escapeHtml(formatJobRoleLabel(jobRole))}</span>
            <span class="status-badge ${isActive ? "active" : "hidden"}">${isActive ? "근무중" : "그만둠"}</span>
          </div>
        </div>
        <div class="employee-meta-grid">
          <div class="meta-box"><span>전화번호</span><strong>${escapeHtml(item.phone_number || "-")}</strong></div>
          <div class="meta-box"><span>근무 위치</span><strong>${escapeHtml(formatBranchLabel(item.branch_scope))}</strong></div>
          <div class="meta-box"><span>직군</span><strong>${escapeHtml(formatJobRoleLabel(jobRole))}</strong></div>
        </div>
        ${!isActive ? `<div class="reservation-notes">근무 아님${item.inactive_at ? ` · ${escapeHtml(formatDateTimeLabel(item.inactive_at))}` : ""}</div>` : ""}
        <div class="employee-actions">
          <button class="pill-btn" type="button" data-edit-employee="${escapeHtml(item.id || item.ref_code || item.staff_key)}">Edit</button>
        </div>
      </article>
    `;
  }

  function renderEmployees() {
    const visibleEmployees = getVisibleEmployees();
    refs.employeeCountLabel.textContent = `직원 ${visibleEmployees.length}명 / 요청 ${state.accessRequests.length}개`;
    refs.employeeShowInactiveBtn.classList.toggle("is-active", state.employeeShowInactive);
    refs.employeeShowInactiveBtn.setAttribute("aria-pressed", state.employeeShowInactive ? "true" : "false");
    refs.employeeShowInactiveBtn.textContent = state.employeeShowInactive ? "근무중만 보기" : "그만둔 직원 보기";
    refs.accessRequestList.innerHTML = state.accessRequests.length
      ? state.accessRequests.map(renderAccessRequestCard).join("")
      : '<div class="empty-state">추가 요청이 없습니다.</div>';
    refs.employeeList.innerHTML = visibleEmployees.length
      ? visibleEmployees.map(renderEmployeeCard).join("")
      : '<div class="empty-state">직원 데이터가 없습니다.</div>';
  }

  async function fetchEmployees() {
    if (!supabaseClient || !state.menuSession) {
      setEmployeeStatus("관리자 로그인 후 사용할 수 있습니다.", "error");
      refs.employeeCountLabel.textContent = "로그인 필요";
      refs.accessRequestList.innerHTML = '<div class="empty-state">로그인이 필요합니다.</div>';
      refs.employeeList.innerHTML = '<div class="empty-state">로그인이 필요합니다.</div>';
      return;
    }

    setEmployeeStatus("직원 데이터를 불러오는 중...");
    const requestResult = await fetchAccessRequestRows();

    if (requestResult.error) {
      setEmployeeStatus(requestResult.error.message || "요청을 불러오지 못했습니다.", "error");
      return;
    }

    const employeeResult = await fetchEmployeeRefRows();

    if (employeeResult.error) {
      setEmployeeStatus(employeeResult.error.message || "직원 목록을 불러오지 못했습니다.", "error");
      return;
    }

    state.accessRequests = requestResult.data || [];
    state.employees = employeeResult.data || [];
    state.calendarDataLoaded = false;
    renderEmployees();
    setEmployeeStatus(
      state.employees.length
        ? "직원 데이터를 불러왔습니다."
        : "직원 데이터 0건입니다. Supabase SQL/RLS 권한을 확인해주세요.",
      state.employees.length ? "success" : ""
    );
  }

  async function fetchEmployeeRefRows() {
    const rpcResult = await supabaseClient.rpc("king_get_employee_refs");
    if (!rpcResult.error && Array.isArray(rpcResult.data) && rpcResult.data.length) return rpcResult;

    const directResult = await supabaseClient
      .from("employee_refs")
      .select("*");
    if (!directResult.error && Array.isArray(directResult.data) && directResult.data.length) return directResult;

    return rpcResult.error ? directResult : rpcResult;
  }

  async function fetchStaffCalendarData() {
    const access = getCalendarAccess();
    if (!access) {
      state.calendarDataLoaded = false;
      state.calendarStaff = [];
      state.calendarAvailability = [];
      setStaffCalendarStatus("REF 또는 관리자 로그인이 필요합니다.", "error");
      renderStaffCalendar();
      return;
    }

    const fetchToken = ++state.calendarFetchToken;
    setStaffCalendarStatus("직원 달력 데이터를 불러오는 중...");

    const [employeeResult, availabilityResult, preferencesResult] = await Promise.all([
      access.isAdmin
        ? fetchEmployeeRefRows()
        : access.client
          .from(access.staff)
          .select("staff_key,name,job_role,branch_scope,active"),
      access.client
        .from(access.availability)
        .select("staff_key,staff_name,branch_scope,availability_date,status,available_start,available_end,note")
        .order("availability_date", { ascending: true }),
      access.client
        .from(access.preferences)
        .select("staff_key,staff_name,branch_scope,fixed_unavailable_weekdays,fixed_preferred_weekdays,work_style,preferred_branch,max_weekly_shifts")
    ]);

    if (fetchToken !== state.calendarFetchToken) return;

    const preferenceByKey = new Map();
    (preferencesResult.data || [])
      .map(normalizeStaffRef)
      .filter(Boolean)
      .forEach((preference) => {
        preferenceByKey.set(normalizeScheduleStaffKey(preference.staff_key || preference.name), preference);
        preferenceByKey.set(normalizeScheduleStaffKey(preference.name), preference);
      });

    const applyStaffPreferences = (staff) => {
      const preference = preferenceByKey.get(normalizeScheduleStaffKey(staff.staff_key || staff.name))
        || preferenceByKey.get(normalizeScheduleStaffKey(staff.name));
      return preference
        ? normalizeStaffRef({
          ...staff,
          fixed_unavailable_weekdays: preference.fixed_unavailable_weekdays,
          fixed_preferred_weekdays: preference.fixed_preferred_weekdays,
          preferred_branch: preference.preferred_branch,
          work_style: preference.work_style,
          max_weekly_shifts: preference.max_weekly_shifts
        })
        : staff;
    };

    const dbStaff = (employeeResult.data || [])
      .map(normalizeStaffRef)
      .filter(Boolean)
      .filter((staff) => staff.active !== false)
      .filter((staff) => normalizeScheduleStaffKey(staff.job_role) !== "kitchen")
      .map(applyStaffPreferences);
    const staffSource = dbStaff.length
      ? dbStaff
      : FALLBACK_SERVER_REFS.map(normalizeStaffRef).filter(Boolean).map(applyStaffPreferences);
    const mergedStaff = new Map();
    staffSource.forEach((staff) => {
      mergedStaff.set(normalizeScheduleStaffKey(staff.staff_key || staff.name), staff);
    });

    state.calendarStaff = Array.from(mergedStaff.values());
    state.calendarAvailability = availabilityResult.error ? [] : (availabilityResult.data || []);
    state.calendarDataLoaded = true;

    const selectedStaff = getStaffCalendarByKey(state.calendarSelectedStaffKey);
    state.calendarSelectedStaffKey = selectedStaff
      ? normalizeScheduleStaffKey(selectedStaff.staff_key || selectedStaff.name)
      : normalizeScheduleStaffKey(state.calendarStaff[0]?.staff_key || state.calendarStaff[0]?.name || "");
    renderStaffCalendar();

    if (employeeResult.error && !dbStaff.length) {
      setStaffCalendarStatus(employeeResult.error.message || "직원 목록을 불러오지 못했습니다.", "error");
      return;
    }
    if (availabilityResult.error) {
      setStaffCalendarStatus("직원 목록은 불러왔지만 달력 데이터를 불러오지 못했습니다.", "error");
      return;
    }
    setStaffCalendarStatus("조회 전용 달력", "success");
  }

  async function fetchAccessRequestRows() {
    const currentResult = await supabaseClient.rpc("king_get_access_requests_v2");
    if (!currentResult.error && Array.isArray(currentResult.data)) return currentResult;

    const directResult = await supabaseClient
      .from("noble_access_requests")
      .select("id,name,branch_scope,phone_number,smart_server_number,status,note,created_at")
      .in("status", ["pending", "approved"])
      .order("created_at", { ascending: false });
    if (!directResult.error && Array.isArray(directResult.data) && directResult.data.length) return directResult;

    return currentResult.error ? directResult : currentResult;
  }

  async function deleteAccessRequest(id = "") {
    if (!id || !supabaseClient || !state.menuSession) return;
    const ok = window.confirm("이 추가 요청을 확인 후 삭제할까요?");
    if (!ok) return;

    setEmployeeStatus("요청을 삭제하는 중...");
    const { error } = await supabaseClient
      .from("noble_access_requests")
      .delete()
      .eq("id", id);

    if (error) {
      setEmployeeStatus(error.message || "요청 삭제에 실패했습니다.", "error");
      return;
    }

    state.accessRequests = state.accessRequests.filter((item) => item.id !== id);
    renderEmployees();
    setEmployeeStatus("요청을 삭제했습니다.", "success");
  }

  function closeEmployeeEditor() {
    refs.employeeEditorModal.setAttribute("aria-hidden", "true");
    refs.employeeEditorModal.classList.remove("is-open");
    refs.employeeEditorForm.reset();
  }

  function openNewEmployeeEditor() {
    refs.employeeEditorTitle.textContent = "신규 직원 등록";
    refs.employeeEditorForm.reset();
    refs.employeeEditId.value = "";
    refs.employeeEditRequestId.value = "";
    refs.employeeEditBranch.value = "downtown";
    refs.employeeEditRole.value = "server";
    refs.employeeEditStatus.value = "true";
    refs.employeeEditorModal.setAttribute("aria-hidden", "false");
    refs.employeeEditorModal.classList.add("is-open");
    refs.employeeEditName.focus();
  }

  function openEmployeeEditorFromRequest(id = "") {
    const request = state.accessRequests.find((item) => item.id === id);
    if (!request) return;

    refs.employeeEditorTitle.textContent = "요청 확인 + 직원 등록";
    refs.employeeEditId.value = "";
    refs.employeeEditRequestId.value = request.id || "";
    refs.employeeEditName.value = request.name || "";
    refs.employeeEditRefCode.value = request.smart_server_number || "";
    refs.employeeEditPhone.value = request.phone_number || "";
    refs.employeeEditBranch.value = normalizeBranchScope(request.branch_scope || "both");
    refs.employeeEditRole.value = normalizeScheduleStaffKey(request.job_role) === "kitchen" ? "kitchen" : "server";
    refs.employeeEditStatus.value = "true";
    refs.employeeEditorModal.setAttribute("aria-hidden", "false");
    refs.employeeEditorModal.classList.add("is-open");
    refs.employeeEditName.focus();
  }

  function openEmployeeEditor(id = "") {
    const employee = state.employees.find((item) => {
      const values = [item.id, item.ref_code, item.staff_key].map((value) => String(value || ""));
      return values.includes(String(id || ""));
    });
    if (!employee) return;

    refs.employeeEditorTitle.textContent = "직원 편집";
    refs.employeeEditId.value = employee.id || "";
    refs.employeeEditRequestId.value = "";
    refs.employeeEditName.value = employee.staff_key || "";
    refs.employeeEditRefCode.value = employee.ref_code || "";
    refs.employeeEditPhone.value = employee.phone_number || "";
    refs.employeeEditBranch.value = normalizeBranchScope(employee.branch_scope || "both");
    refs.employeeEditRole.value = normalizeScheduleStaffKey(employee.job_role) === "kitchen" ? "kitchen" : "server";
    refs.employeeEditStatus.value = employee.active === false ? "false" : "true";
    refs.employeeEditorModal.setAttribute("aria-hidden", "false");
    refs.employeeEditorModal.classList.add("is-open");
    refs.employeeEditName.focus();
  }

  function getEmployeeEditorPayload() {
    const active = refs.employeeEditStatus.value !== "false";
    const current = state.employees.find((item) => String(item.id || "") === refs.employeeEditId.value);
    return {
      ref_code: refs.employeeEditRefCode.value.trim(),
      staff_key: refs.employeeEditName.value.trim(),
      job_role: refs.employeeEditRole.value === "kitchen" ? "kitchen" : "server",
      branch_scope: normalizeBranchScope(refs.employeeEditBranch.value || "both"),
      phone_number: refs.employeeEditPhone.value.trim() || null,
      active,
      inactive_at: active ? null : (current?.active === false && current?.inactive_at ? current.inactive_at : new Date().toISOString())
    };
  }

  async function saveEmployeeEditor(event) {
    event.preventDefault();
    if (!supabaseClient || !state.menuSession) {
      setEmployeeStatus("관리자 로그인 후 사용할 수 있습니다.", "error");
      return;
    }

    const payload = getEmployeeEditorPayload();
    if (!payload.ref_code || !payload.staff_key) {
      setEmployeeStatus("이름과 Reference Code는 필요합니다.", "error");
      return;
    }

    setEmployeeStatus("직원을 저장하는 중...");
    const employeeId = refs.employeeEditId.value;
    const requestId = refs.employeeEditRequestId.value;
    const result = employeeId
      ? await supabaseClient.from("employee_refs").update(payload).eq("id", employeeId).select("*").single()
      : await supabaseClient.from("employee_refs").insert(payload).select("*").single();

    if (result.error) {
      setEmployeeStatus(result.error.message || "직원 저장에 실패했습니다.", "error");
      return;
    }

    if (requestId) {
      const requestUpdate = await supabaseClient
        .from("noble_access_requests")
        .update({ status: "done" })
        .eq("id", requestId);
      if (requestUpdate.error) {
        setEmployeeStatus(requestUpdate.error.message || "직원은 저장됐지만 요청 상태 변경에 실패했습니다.", "error");
      }
    }

    closeEmployeeEditor();
    await fetchEmployees();
    setEmployeeStatus("직원을 저장했습니다.", "success");
  }

  function formatBranchLabel(branch = "") {
    const normalized = String(branch).trim().toLowerCase();
    if (normalized === "both") return "공통";
    if (normalized === "downtown") return "다운타운";
    if (normalized === "uptown") return "업타운";
    if (normalized === "all") return "전체";
    return branch || "-";
  }

  function formatJobRoleLabel(role = "") {
    return normalizeScheduleStaffKey(role) === "kitchen" ? "주방" : "서버";
  }

  function formatOrderScopeLabel(value = "") {
    return value === "all" ? "전체" : value;
  }

  function formatPrice(value) {
    if (value === null || value === undefined || value === "") return "-";
    const number = Number(value);
    if (Number.isFinite(number)) return `$${number.toFixed(2)}`;
    const text = String(value).trim();
    return text.startsWith("$") ? text : `$${text}`;
  }

  function itemsForBranch(branch) {
    if (branch === "both") return state.commonMenu?.items || [];
    return state.menuItems.filter(item => KingMenu.includes(item, branch));
  }

  function branchItems() {
    return state.menuMode === "compare" ? state.menuItems : itemsForBranch(state.menuBranch);
  }

  function menuOrderRows(view) {
    return KingMenu.orderRows(branchItems(), view, MenuFlavors);
  }

  function pinnedCategory(category) {
    return category.toLowerCase().includes("drink");
  }

  function getCategories(order = state.categoryOrder) {
    return [...order.filter(pinnedCategory), ...order.filter(category => !pinnedCategory(category))];
  }

  function discoverCategoryOrder(items) {
    const categoryStats = new Map();
    const visibleCategories = new Set(items.filter(item => item.is_available).map(item => item.category));
    items.forEach((item) => {
      if (!item.category || (!item.is_available && visibleCategories.has(item.category))) return;
      const order = Number.isFinite(Number(item.sort_order)) ? Number(item.sort_order) : Number.MAX_SAFE_INTEGER;
      if (!categoryStats.has(item.category)) {
        categoryStats.set(item.category, order);
      } else {
        categoryStats.set(item.category, Math.min(categoryStats.get(item.category), order));
      }
    });

    return [...categoryStats.entries()]
      .sort((a, b) => {
        if (a[1] !== b[1]) return a[1] - b[1];
        const preferred = DEFAULT_CATEGORY_ORDER.indexOf(a[0]) - DEFAULT_CATEGORY_ORDER.indexOf(b[0]);
        const aPreferred = DEFAULT_CATEGORY_ORDER.includes(a[0]);
        const bPreferred = DEFAULT_CATEGORY_ORDER.includes(b[0]);
        if (aPreferred && bPreferred && preferred) return preferred;
        return a[0].localeCompare(b[0]);
      })
      .map(([category]) => category);
  }

  function syncCategoryOrder() {
    state.categoryOrder = discoverCategoryOrder(branchItems());
    if (state.menuCategory !== "all" && !state.categoryOrder.includes(state.menuCategory)) {
      state.menuCategory = "all";
    }
    if (state.menuOrderView !== "all" && !state.categoryOrder.includes(state.menuOrderView)) {
      state.menuOrderView = "all";
    }
  }

  function getVisibleMenuItems() {
    const query = KingMenu.searchKey(state.menuSearch);
    return branchItems()
      .filter((item) => {
        if (state.menuCategory !== "all" && item.category !== state.menuCategory) return false;
        if (!query) return true;
        return KingMenu.matchesItem(item, query) || KingMenu.searchKey(item.branches).includes(query)
          || KingMenu.branches.some(branch => String(state.menuNumbers[branch]?.get(item.id)?.number ?? "").includes(query));
      })
      .sort(KingMenu.compareOrder(state.menuCategory === "all" ? "all_sort_order" : "sort_order"));
  }

  function refreshCategoryControls() {
    const categories = getCategories();
    const categoryOptions = ['<option value="all">전체 카테고리</option>']
      .concat(categories.map((category) => `<option value="${escapeHtml(category)}">${escapeHtml(category)}</option>`));
    refs.menuCategoryFilter.innerHTML = categoryOptions.join("");
    refs.menuCategoryFilter.value = state.menuCategory;
    refs.menuCategoryChips.innerHTML = [
      `<button class="chip-btn ${state.menuCategory === "all" ? "is-active" : ""}" data-menu-category="all" type="button">전체</button>`,
      ...categories.map((category) => `
        <button class="chip-btn ${state.menuCategory === category ? "is-active" : ""}" data-menu-category="${escapeHtml(category)}" type="button">${escapeHtml(category)}</button>
      `)
    ].join("");
    const datalist = byId("menuCategoryOptions");
    if (datalist) {
      datalist.innerHTML = categories.map((category) => `<option value="${escapeHtml(category)}"></option>`).join("");
    }
  }

  function setMenuStatus(message = "", type = "") {
    refs.menuStatus.textContent = message;
    refs.menuStatus.className = `status-line${type ? ` is-${type}` : ""}`;
  }

  function setMenuAuthStatus(message = "", type = "") {
    refs.menuAuthStatus.textContent = message;
    refs.menuAuthStatus.className = `status-line${type ? ` is-${type}` : ""}`;
  }

  function setKingRefStatus(message = "", type = "") {
    refs.kingRefLoginStatus.textContent = message;
    refs.kingRefLoginStatus.className = `status-line${type ? ` is-${type}` : ""}`;
  }

  function setKingAdminStatus(message = "", type = "") {
    refs.kingAdminLoginStatus.textContent = message;
    refs.kingAdminLoginStatus.className = `status-line${type ? ` is-${type}` : ""}`;
  }

  function openKingAccessModal(forReservations = false) {
    updateAccessNavigation();
    refs.kingAccessModal.classList.add("is-open");
    refs.kingAccessModal.setAttribute("aria-hidden", "false");
    window.setTimeout(() => {
      if (!hasAdminAccess() && !hasActiveRefSession() && !forReservations) refs.kingRefInput.focus();
      else if (!hasAdminAccess()) refs.kingAdminEmail.focus();
    }, 0);
  }

  function closeKingAccessModal() {
    refs.kingAccessModal.classList.remove("is-open");
    refs.kingAccessModal.setAttribute("aria-hidden", "true");
    if (state.resumeReservationAlert) renderReservationAlert(true);
  }

  function clearUnavailableAccessData() {
    if (!hasAdminAccess()) {
      state.accessRequests = [];
      state.employees = [];
      state.menuItems = [];
      state.commonMenu = null;
      state.menuNumbers = {};
      state.menuOrderRows = [];
      renderEmployees();
      renderMenu();
    }

    if (!hasAdminAccess() && !hasRefCalendarAccess()) {
      state.calendarFetchToken += 1;
      state.calendarDataLoaded = false;
      state.calendarStaff = [];
      state.calendarAvailability = [];
      state.calendarSelectedStaffKey = "";
      setStaffCalendarStatus("");
      renderStaffCalendar();
    }

    if (!hasAdminAccess() && !hasRefScheduleAccess()) {
      state.scheduleFetchToken += 1;
      state.scheduleDataLoaded = false;
      state.scheduleCalendarEvents = [];
      state.scheduleWeeks = [];
      state.scheduleAvailability = [];
      state.scheduleStaff = [];
      state.scheduleWeek = null;
      state.scheduleShifts = [];
      state.scheduleShiftNotes = new Map();
      setScheduleStatus("");
      setScheduleCalendarEventStatus("");
      renderScheduleBoard({ preserveBoardEdits: false });
    }
  }

  function setStaffGroupOpen(open) {
    refs.staffGroupToggle.setAttribute("aria-expanded", String(open));
    refs.staffGroupOptions.hidden = !open;
  }

  function updateAccessNavigation() {
    const adminAccess = hasAdminAccess();
    const refAccess = hasActiveRefSession();
    updateReservationAccess();
    document.querySelectorAll("[data-admin-tab]").forEach((button) => {
      button.hidden = !canAccessTab(button.dataset.adminTab);
    });
    refs.staffGroup.hidden = !refs.staffGroupOptions.querySelector("[data-admin-tab]:not([hidden])");
    if (refs.staffGroup.hidden) setStaffGroupOpen(false);
    const nav = document.querySelector(".admin-tabs");
    const count = nav.querySelectorAll(":scope > :not([hidden])").length;
    nav.style.setProperty("--king-tab-count", String(count));

    refs.kingModifyLink.hidden = !adminAccess;
    refs.kingAccessButton.textContent = adminAccess
      ? "관리자 로그인됨"
      : refAccess
        ? "REF 로그인됨"
        : "권한 로그인";
    refs.kingAccessButton.classList.toggle("primary", adminAccess || refAccess);
    refs.kingAccessSummary.textContent = adminAccess
      ? `관리자 · ${state.menuSession.user?.email || "Supabase 계정"}`
      : refAccess
        ? `${state.refSession.label || "King REF"} · 달력/스케줄 사용 가능`
        : "로그인 후 예약을 볼 수 있습니다.";
    refs.kingAccessLogoutBtn.hidden = !adminAccess && !refAccess;
    refs.kingAccessLogoutBtn.textContent = adminAccess ? "관리자 로그아웃" : "REF 로그아웃";
    refs.kingRefLoginForm.hidden = adminAccess || refAccess;
    refs.kingAdminLoginForm.hidden = adminAccess;
    refs.reservationConfirmBtn.textContent = adminAccess ? "예약 확인" : "로그인 후 확인";
    if (!adminAccess) {
      refs.reservationRemoveDialog.close();
      refs.reservationEditor.close();
      if (state.reservationTrash) {
        state.reservationTrash = false;
        renderReservations();
      }
    }

    if (!canAccessTab(state.activeTab) && byId("reservationsAdminPanel")) {
      setActiveTab("reservations");
    }
  }

  async function signInKingRef(event) {
    event.preventDefault();
    if (!supabaseClient) {
      setKingRefStatus("Supabase 클라이언트를 불러오지 못했습니다.", "error");
      return;
    }
    const inputRef = refs.kingRefInput.value.trim();
    if (!inputRef) {
      setKingRefStatus("REF 코드를 입력하세요.", "error");
      return;
    }

    setKingRefStatus("REF 확인 중...");
    const { data, error } = await supabaseClient.rpc("king_start_ref_session", { input_ref: inputRef });
    if (error || !data?.token) {
      setKingRefStatus("REF 코드를 확인해주세요.", "error");
      return;
    }

    persistRefSession(data);
    refs.kingRefInput.value = "";
    state.calendarDataLoaded = false;
    state.scheduleDataLoaded = false;
    updateAccessNavigation();
    setKingRefStatus("REF 권한으로 로그인했습니다.", "success");
    closeKingAccessModal();
    setActiveTab("calendar");
  }

  async function signInAdminAccount(email, password, setStatus) {
    if (!supabaseClient) {
      setStatus("Supabase 클라이언트를 불러오지 못했습니다.", "error");
      return false;
    }
    if (!email || !password) {
      setStatus("이메일과 비밀번호를 입력하세요.", "error");
      return false;
    }

    setStatus("로그인 중...");
    const { data, error } = await supabaseClient.auth.signInWithPassword({ email, password });
    if (error) {
      setStatus(error.message, "error");
      return false;
    }

    state.menuSession = data.session;
    updateMenuAuthView();
    updateAccessNavigation();
    setStatus("관리자 권한으로 로그인했습니다.", "success");
    if (state.activeTab === "menu" && !state.menuItems.length) await fetchMenuItems();
    return true;
  }

  async function signInKingAdmin(event) {
    event.preventDefault();
    const signedIn = await signInAdminAccount(
      refs.kingAdminEmail.value.trim(),
      refs.kingAdminPassword.value,
      setKingAdminStatus
    );
    if (!signedIn) return;
    refs.kingAdminPassword.value = "";
    closeKingAccessModal();
  }

  async function signOutRefAccess() {
    const client = refSupabaseClient;
    if (client) await client.rpc("king_end_ref_session");
    clearRefSessionState();
    clearUnavailableAccessData();
    updateAccessNavigation();
    setActiveTab("reservations");
  }

  async function signOutKingAccess() {
    if (hasAdminAccess()) await signOutMenuAdmin();
    else if (hasActiveRefSession()) await signOutRefAccess();
    updateAccessNavigation();
    closeKingAccessModal();
  }

  function updateMenuAuthView() {
    const signedIn = Boolean(state.menuSession?.access_token);
    refs.menuAuthCard.hidden = signedIn;
    refs.menuWorkspace.hidden = !signedIn;
    refs.menuSessionLabel.textContent = signedIn ? state.menuSession.user?.email || "로그인됨" : "로그인이 필요합니다";
  }

  async function refreshMenuSession() {
    if (!supabaseClient) {
      setMenuAuthStatus("Supabase 클라이언트를 불러오지 못했습니다.", "error");
      return;
    }
    const { data, error } = await supabaseClient.auth.getSession();
    if (error) {
      setMenuAuthStatus(error.message, "error");
      return;
    }
    state.menuSession = data.session;
    updateMenuAuthView();
    updateAccessNavigation();
    if (state.menuSession && state.activeTab === "menu" && !state.menuItems.length) await fetchMenuItems();
  }

  async function signInMenuAdmin() {
    const email = refs.menuAdminEmail.value.trim();
    const password = refs.menuAdminPassword.value;
    const signedIn = await signInAdminAccount(email, password, setMenuAuthStatus);
    if (!signedIn) return;
    refs.menuAdminPassword.value = "";
  }

  async function signOutMenuAdmin() {
    if (!supabaseClient) return;
    await supabaseClient.auth.signOut();
    state.menuSession = null;
    updateMenuAuthView();
    clearUnavailableAccessData();
    updateAccessNavigation();
    setMenuStatus("");
  }

  async function fetchMenuItems() {
    if (!supabaseClient) return;
    setMenuStatus("메뉴를 불러오는 중...");
    const { data, error } = await supabaseClient
      .from("menu_items")
      .select(MENU_SELECT)
      .order("sort_order", { ascending: true, nullsFirst: false })
      .order("id", { ascending: true });
    if (error) {
      window.ehwaReportError?.("menu-load", error);
      setMenuStatus(error.message, "error");
      return;
    }
    setMenuItems(data);
    renderMenu();
    setMenuStatus();
  }

  function getMenuById(id) {
    return state.menuItems.find((item) => String(item.id) === String(id));
  }

  function parseList(value = "") {
    return String(value || "")
      .split(",")
      .map((part) => part.trim())
      .filter(Boolean);
  }

  function renderTagBadgesFromValues(tagsValue, ingredientValue) {
    const badges = [];
    const icons = { "ask server": "🙋", popular: "⭐", seafood: "🐟", sweet: "🍬",
      vegetarian: "🌱", dairy: "🥛", egg: "🥚", chicken: "🐔", beef: "🐮", pork: "🐷" };
    const add = (label, key) => {
      const spicy = key.match(/^spicy(\d*)$/);
      const text = spicy ? "🌶️".repeat(Math.min(10, Number(spicy[1]) || 1))
        : [icons[key], label].filter(Boolean).join(" ");
      badges.push(`<span class="menu-tag ${spicy ? "spicy" : escapeHtml(key)}">${escapeHtml(text)}</span>`);
    };
    for (const tag of parseList(tagsValue)) {
      const label = tag.split("|")[0].trim();
      if (!/vegan/i.test(label)) add(label, label.toLowerCase());
    }
    const ingredients = parseList(ingredientValue).map(value => value.toLowerCase());
    for (const key of ["vegetarian", "seafood", "egg", "dairy", "chicken", "beef", "pork"]) {
      if (ingredients.includes(key)) add(key[0].toUpperCase() + key.slice(1), key);
    }
    return badges.join("");
  }

  function getMenuOptionValues(field) {
    const values = new Set(field === "tags"
      ? ["Popular", "Spicy", "Spicy2", "Spicy3", "Spicy4", "Spicy5", "Ask Server", "Vegan"]
      : field === "ingredient" ? ["Vegetarian", "Seafood", "Egg", "Dairy", "Chicken", "Beef", "Pork"] : []);
    state.menuItems.forEach((item) => {
      if (field === "tags" || field === "ingredient") {
        parseList(item[field]).forEach((value) => values.add(value));
      } else if (item[field]) {
        values.add(item[field]);
      }
    });
    return [...values].sort((a, b) => String(a).localeCompare(String(b)));
  }

  function renderTokenPicker(field, value = "") {
    const selected = new Set(parseList(value));
    const options = getMenuOptionValues(field);
    return `
      <div class="option-picker" data-token-group="${escapeHtml(field)}">
        <input data-editor-field="${escapeHtml(field)}" type="hidden" value="${escapeHtml(parseList(value).join(", "))}" />
        <div class="option-chip-row">
          ${options.map((option) => `
            <button class="option-chip ${selected.has(option) ? "is-selected" : ""}" data-token-toggle="${escapeHtml(option)}" type="button">${escapeHtml(option)}</button>
          `).join("")}
        </div>
        <div class="custom-token-row">
          <input data-token-custom type="text" placeholder="직접 추가" />
          <button class="pill-btn" data-token-add type="button">추가</button>
        </div>
      </div>
    `;
  }

  function renderEditorTokenPicker(containerId, field, value = "") {
    const container = byId(containerId);
    if (container) container.innerHTML = renderTokenPicker(field, value);
  }

  function numberBadge(value) {
    return value ? `<span class="menu-number">${escapeHtml(value)}</span> ` : "";
  }

  function menuNamePreview(item, number) {
    const { display, translation, description } = KingMenu.guestNames(item);
    const ko = (item.name_ko ?? item.nameKo ?? "").trim();
    return `<div class="menu-preview-heading">
      <p class="menu-preview-name-en" data-preview-name-en>${numberBadge(number)}${escapeHtml(display || ko || "이름 없음")}</p>
      ${display && ko && display !== ko ? `<p class="menu-preview-name-ko" data-preview-name-ko>${escapeHtml(ko)}</p>` : ""}
    </div>${translation ? `<p class="menu-preview-translation" lang="en">${escapeHtml(translation)}</p>` : ""}
    ${description ? `<p class="menu-preview-desc" data-preview-description>${escapeHtml(description)}</p>` : ""}`;
  }

  function menuPreview(item, branch, original = item) {
    const count = item.group?.members.length || 0;
    const entry = state.menuNumbers[branch]?.get(item.group?.members[0].id ?? original?.id);
    const number = count ? entry?.range : entry?.number;
    return `
      <div class="menu-preview-visual">
        ${count ? `<div class="menu-qr-cover" data-count="${count} MENUS">` : ""}
        <img class="menu-preview-image" data-preview-image src="${escapeHtml(item.image_url || FALLBACK_IMAGE)}" alt="${escapeHtml(item.name_en || item.name_ko || "메뉴 사진")}" loading="lazy" />
        ${count ? "</div>" : ""}
        <div class="menu-preview-content">
          ${menuNamePreview(item, number)}
          <div class="menu-meta" data-preview-tags>${renderTagBadgesFromValues(item.tags, item.ingredient)}</div>
        </div>
        <div class="menu-preview-price" data-preview-price>${count && item.price != null ? "From " : ""}${escapeHtml(formatPrice(item.price))}</div>
      </div>`;
  }

  function menuCaption(item, branch) {
    return `<div class="menu-caption">${escapeHtml([formatBranchLabel(branch), item.category, item.label, item.flavor_group && `${item.flavor_group.nameKo} 묶음`].filter(Boolean).join(" · "))}
      ${item.is_available ? "" : "<strong>숨김</strong>"}</div>`;
  }

  function destroySortable(key) {
    if (state.sortables[key]) {
      state.sortables[key].destroy();
      state.sortables[key] = null;
    }
  }

  function setupSortable(key, element, handle) {
    destroySortable(key);
    if (!window.Sortable || !element || element.children.length < 2) return;
    const config = {
      animation: 160,
      forceFallback: true,
      scroll: true,
      bubbleScroll: true,
      scrollSensitivity: 90,
      scrollSpeed: 12
    };
    if (handle) config.handle = handle;
    if (key === "menu" || key === "category") {
      config.filter = "button, summary";
      config.preventOnFilter = false;
      config.onEnd = key === "menu" ? updateOrderNumbers : updateCategoryNumbers;
    }
    state.sortables[key] = window.Sortable.create(element, config);
  }

  function escFlavorSummary(group) {
    return escapeHtml([group.nameKo, KingMenu.guestSummary(group), `${group.position}번째 메뉴`, group.description].filter(Boolean).join(" · "));
  }

  function comparisonSide(row, branch, changes) {
    const item = row[branch];
    const label = formatBranchLabel(branch);
    if (!item) {
      const source = row.downtown || row.uptown;
      return `<section class="menu-side is-empty"><b>${label}</b>
        ${row.ambiguous ? "이름이 겹쳐 자동 비교할 수 없습니다." : `등록된 메뉴가 없습니다.
          <button class="pill-btn" type="button" data-menu-create="${source.id}" data-branch="${branch}">사진 제외하고 추가</button>`}
      </section>`;
    }
    return `<section class="menu-side">
      ${menuCaption(item, branch)}
      ${menuPreview(item, branch)}
      ${changes.includes("flavor_group") ? `<small>${item.flavor_group
        ? escFlavorSummary(item.flavor_group) : "단일 메뉴"}</small>` : ""}
      ${changes.filter(key => ["tags", "ingredient", "name_en", "translation_en"].includes(key))
        .map(key => `<small>${KingMenu.fields[key]} · ${escapeHtml(item[key] || "없음")}</small>`).join("")}
      <button class="pill-btn" type="button" data-menu-edit="${item.id}" data-branch="${branch}">${label} 편집</button>
    </section>`;
  }

  function comparisonInfo(row) {
    const { downtown, uptown } = row;
    const paired = Boolean(downtown && uptown);
    const changes = KingMenu.differences(downtown, uptown);
    const photo = paired && (downtown.image_url || "") !== (uptown.image_url || "");
    const summary = paired
      ? [changes.length ? changes.map(key => KingMenu.fields[key]).join(", ") + " 다름" : "메뉴 정보 동일",
        photo ? "사진 다름" : "사진 동일"].join(" · ")
      : row.ambiguous ? "이름 중복" : "한 지점만 등록";
    return { row, paired, changes, photo, summary };
  }

  function renderComparisonRow({ row, paired, changes, summary }) {
    return `<article class="menu-comparison">
      <div class="menu-diff ${changes.length || !paired ? "has-diff" : ""}">${summary}</div>
      ${KingMenu.branches.map(branch => comparisonSide(row, branch, changes)).join("")}
    </article>`;
  }

  function renderFamilySide(card, branch) {
    const previews = card[branch].map(item => {
      return `<div class="menu-qr-preview">
        ${menuCaption(item, branch)}
        ${menuPreview(item, branch)}
      </div>`;
    });
    return `<div class="menu-side">${previews.join("") ||
      `<b>${formatBranchLabel(branch)}</b><small>등록된 메뉴가 없습니다.</small>`}</div>`;
  }

  function renderComparison(items) {
    const filter = byId("menuCompareFilter").value;
    const matches = ({ row, paired, photo, changes }) => {
      if (state.menuUnique) return !paired && !row.ambiguous;
      if (filter === "photo") return photo;
      if (filter === "names") {
        if (changes.some(key => ["name_ko", "name_en", "translation_en"].includes(key))) return true;
        return changes.includes("flavor_group") && ["nameKo", "nameEn", "translationEn"].some(key =>
          (row.downtown.flavor_group?.[key] ?? "") !== (row.uptown.flavor_group?.[key] ?? ""));
      }
      if (filter === "details") return changes.includes("price") || changes.includes("description");
      return true;
    };
    return KingMenu.comparisonCards(state.menuItems, items, MenuFlavors).map(card => {
      const rows = card.rows.map(comparisonInfo);
      const hits = rows.filter(matches);
      if (!card.grouped) return hits.map(renderComparisonRow).join("");

      // Covers and descriptions can differ even if every individual flavor matches.
      const preview = card.downtown.length === 1 && card.uptown.length === 1
        ? comparisonInfo({ downtown: card.downtown[0], uptown: card.uptown[0] }) : null;
      if (!hits.length && !(preview && matches(preview))) return "";
      const unique = rows.filter(info => !info.paired && !info.row.ambiguous).length;
      const changed = rows.filter(info => info.paired && (info.photo || info.changes.length)).length;
      const notes = [
        preview?.changes.length ? "묶음 정보 다름" : "",
        preview?.photo ? "대표 사진 다름" : "",
        changed ? `차이 있는 메뉴 ${changed}개` : "",
        unique ? `지점 고유 ${unique}개` : "",
        rows.some(info => info.row.ambiguous) ? "이름 중복" : ""
      ].filter(Boolean);
      const details = hits.length ? hits : rows;
      return `<details class="menu-family-compare">
        <summary>
          <div class="menu-comparison">
            <div class="menu-diff ${notes.length ? "has-diff" : ""}">${notes.join(" · ") || "메뉴 정보 및 사진 동일"}</div>
            ${KingMenu.branches.map(branch => renderFamilySide(card, branch)).join("")}
          </div>
          <span class="menu-family-toggle">개별 메뉴 보기 · 편집</span>
        </summary>
        <div class="menu-family-rows">${details.map(renderComparisonRow).join("")}</div>
      </details>`;
    }).join("");
  }

  function renderComparisonPanel() {
    destroySortable("all");
    destroySortable("category");
    destroySortable("menu");
    destroySortable("visual");
    const items = getVisibleMenuItems();
    const html = renderComparison(items);
    refs.menuList.innerHTML = html || '<div class="empty-state">현재 조건에 맞는 메뉴가 없습니다.</div>';
  }

  function moveButtons(name) {
    return `<div class="menu-order-move">
      <button type="button" data-move="-1" aria-label="${escapeHtml(name)} 위로 이동">↑</button>
      <button type="button" data-move="1" aria-label="${escapeHtml(name)} 아래로 이동">↓</button>
    </div>`;
  }

  function moveOrderRow(event) {
    const button = event.target.closest("[data-move]");
    if (!button) return;
    const row = button.closest("[data-order-index], [data-category]");
    const up = button.dataset.move === "-1";
    const neighbor = up ? row.previousElementSibling : row.nextElementSibling;
    if (!neighbor) return;
    if (up) neighbor.before(row);
    else neighbor.after(row);
    if (event.currentTarget === refs.menuOrderList) updateOrderNumbers();
    else updateCategoryNumbers();
    const atEnd = up ? !row.previousElementSibling : !row.nextElementSibling;
    const focus = atEnd ? row.querySelector(`[data-move="${up ? 1 : -1}"]`) : button;
    focus.focus({ preventScroll: true });
    row.scrollIntoView({ block: "nearest" });
  }

  function renderCategoryOrder() {
    const categories = state.categoryOrder.filter(category => !pinnedCategory(category));
    const pinned = state.categoryOrder.filter(pinnedCategory);
    const fixed = pinned.map((category, index) => `${category}(${(index + 1) * 1000}번대)`).join(", ");
    byId("menuOrderNote").textContent = (fixed ? `${fixed} 탭은 전체 바로 뒤에 고정됩니다. ` : "")
      + "카테고리를 옮기면 해당 메뉴의 번호대도 바뀝니다.";
    byId("menuCategoryStatus").textContent = "";
    refs.menuCategoryOrderList.innerHTML = categories.length
      ? categories.map((category) => {
        const rows = menuOrderRows(category);
        const count = rows.reduce((sum, row) => sum + row.members.length, 0);
        const grouped = rows.filter(row => row.item.flavor_group).length;
        return `
          <article class="category-order-row" data-category="${escapeHtml(category)}">
            <span class="menu-order-handle" aria-hidden="true"></span>
            <div class="order-row-title">
              <strong><span class="menu-number"></span> ${escapeHtml(category)}</strong>
              <span>메뉴 ${count}개${grouped ? ` · 묶음 ${grouped}개` : ""}</span>
            </div>
            ${moveButtons(category)}
          </article>
        `;
      }).join("")
      : '<div class="empty-state">불러온 카테고리가 없습니다.</div>';
    updateCategoryNumbers();
    setupSortable("category", refs.menuCategoryOrderList, ".menu-order-handle");
  }

  function updateCategoryNumbers() {
    const categories = state.categoryOrder.filter(category => !pinnedCategory(category));
    const fixed = state.categoryOrder.length - categories.length;
    const rows = [...refs.menuCategoryOrderList.querySelectorAll("[data-category]")];
    const unchanged = rows.every((row, i) => row.dataset.category === categories[i]);
    const outOfSync = state.menuBranch === "both" && KingMenu.branches.some(branch => {
      const order = discoverCategoryOrder(itemsForBranch(branch)).filter(category => categories.includes(category));
      return order.some((category, i) => category !== categories[i]);
    });
    refs.menuSaveCategoryOrderBtn.disabled = unchanged && !outOfSync;
    if (outOfSync) byId("menuCategoryStatus").textContent = "두 지점의 순서가 다릅니다. 저장하면 보이는 순서로 맞춥니다.";
    rows.forEach((row, index) => {
      row.querySelector(".menu-number").textContent = `${(fixed + index + 1) * 1000}번대`;
    });
  }

  function renderOrderChips() {
    const items = branchItems();
    const scroll = refs.menuOrderChips.scrollLeft;
    refs.menuOrderChips.innerHTML = ["all", ...getCategories()].map(category => {
      const all = category === "all";
      const count = all ? items.length : items.filter(item => item.category === category).length;
      return `<button type="button" aria-pressed="${state.menuOrderView === category}" data-order-view="${escapeHtml(category)}">
        ${all ? "전체 메뉴" : escapeHtml(category)} <span>${count}</span>
      </button>`;
    }).join("");
    refs.menuOrderChips.scrollLeft = scroll;
  }

  function renderMenuOrderRow({ item, members, group }, index) {
    const name = group?.nameKo || item.name_ko || item.name_en || "이름 없음";
    const hidden = members.filter(member => !member.is_available).length;
    const info = [
      item.category || "미분류", KingMenu.guestSummary(group || item),
      members.every(member => member.branches === "both") ? "공통" : "",
      hidden === members.length ? "숨김" : hidden ? `${hidden}개 숨김` : ""
    ].filter(Boolean).join(" · ");
    const names = group && members.map(member =>
      `<span><b></b> ${escapeHtml(member.name_ko || member.name_en)}${member.is_available ? "" : " (숨김)"}</span>`
    ).join("");
    const flavors = group ? `<div class="menu-order-flavors">${names}</div>` : "";
    return `
      <article class="menu-order-row" data-order-index="${index}">
        <span class="menu-order-handle" aria-hidden="true"></span>
        <div class="order-row-title">
          <strong><span class="menu-number"></span> ${escapeHtml(name)}${group ? ` <b class="menu-order-badge">묶음 · ${members.length}개</b>` : ""}</strong>
          <span>${escapeHtml(info)}</span>
          ${members.length > 4 ? `<details><summary>메뉴별 번호 보기</summary>${flavors}</details>` : flavors}
        </div>
        ${moveButtons(name)}
      </article>`;
  }

  function orderedRows() {
    return Array.from(refs.menuOrderList.querySelectorAll("[data-order-index]"),
      row => state.menuOrderRows[row.dataset.orderIndex]);
  }

  function updateOrderNumbers() {
    const view = state.menuOrderView;
    const rows = orderedRows();
    refs.menuSaveMenuOrderBtn.disabled = !state.menuOrderNeedsSync && rows.every((row, i) => row === state.menuOrderRows[i]);
    // Moving a card in All never changes its position inside its category.
    const numbers = view === "all" ? state.menuNumbers[state.menuBranch]
      : KingMenu.numberRows(rows, getCategories().indexOf(view));
    refs.menuOrderList.querySelectorAll("[data-order-index]").forEach((node, index) => {
      const { members } = rows[index];
      node.querySelector(".menu-number").textContent = numbers.get(members[0].id)?.range || "";
      node.querySelectorAll(".menu-order-flavors b").forEach((label, i) => {
        label.textContent = numbers.get(members[i].id)?.number || "";
      });
    });
  }

  function renderOrderPanel() {
    destroySortable("menu");
    renderOrderChips();
    const view = state.menuOrderView;
    const rows = menuOrderRows(view);
    const sorting = state.menuSorting;
    const heading = view === "all" ? "전체 메뉴" : view;
    byId("menuCatalog").hidden = sorting;
    byId("menuCatalogActions").hidden = sorting;
    byId("menuSortActions").hidden = !sorting;
    refs.menuOrderList.hidden = !sorting;
    refs.menuOrderPanel.classList.toggle("is-sorting", sorting);
    refs.menuOrderPanel.querySelector(".order-toolbar").inert = sorting;
    const hint = byId("menuOrderHint");
    hint.hidden = !sorting;
    if (!sorting) {
      const numbers = state.menuNumbers[state.menuBranch];
      const matches = KingMenu.filterRows(rows, state.menuSearch, numbers);
      const count = matches.reduce((total, row) => total + row.members.length, 0);
      refs.menuOrderHeading.textContent = `${heading} · ${count}개`;
      const start = byId("menuStartOrder");
      start.disabled = rows.length < 2;
      start.textContent = state.menuSearch.trim() ? "검색 해제 후 순서 변경" : "메뉴 순서 변경";
      menuCatalog.render(matches, state.menuBranch, branchItems(), numbers);
      return;
    }
    state.menuOrderNeedsSync = state.menuBranch === "both" && state.commonMenu.needsSync(view);
    hint.textContent = (state.menuOrderNeedsSync
      ? "두 지점의 순서가 다릅니다. 저장하면 보이는 순서로 맞춥니다. "
      : "왼쪽 손잡이를 끌거나 화살표로 옮기세요. ") + (view === "all"
      ? "전체 메뉴의 순서만 바뀌며 번호는 유지됩니다." : "묶음은 함께 이동하며 메뉴 번호도 바뀝니다.");
    state.menuOrderRows = rows;
    refs.menuOrderHeading.textContent = `${formatBranchLabel(state.menuBranch)} · ${heading} 순서`;
    refs.menuOrderList.innerHTML = rows.length
      ? rows.map(renderMenuOrderRow).join("")
      : '<div class="empty-state">현재 보기에는 메뉴가 없습니다.</div>';
    updateOrderNumbers();
    setupSortable("menu", refs.menuOrderList, window.matchMedia("(pointer: coarse)").matches ? ".menu-order-handle" : null);
  }

  function renderMenuModePanels() {
    const compare = state.menuMode === "compare";
    refs.menuModeTabs.inert = state.menuSorting;
    refs.menuWorkspace.querySelector(".menu-tools").inert = state.menuSorting;
    refs.menuAddBtn.hidden = state.menuMode === "flavors";
    byId("menuToolBranch").hidden = compare;
    byId("menuCommonNotice").hidden = compare || state.menuBranch !== "both";
    const unique = byId("menuUniqueBtn");
    unique.hidden = !compare;
    unique.setAttribute("aria-pressed", String(state.menuUnique));
    unique.textContent = state.menuUnique ? "전체 메뉴 보기" : "고유 메뉴만 보기";
    byId("menuComparisonFilter").hidden = !compare || state.menuUnique;
    refs.menuSearchInput.parentElement.hidden = state.menuMode === "flavors";
    refs.menuCategoryFilter.parentElement.hidden = !compare;
    refs.menuModeTabs.querySelectorAll("[data-menu-mode]").forEach(button => {
      button.setAttribute("aria-pressed", String(button.dataset.menuMode === state.menuMode));
    });
    refs.menuVisualPanel.classList.toggle("is-active", compare);
    byId("menuFlavorPanel").classList.toggle("is-active", state.menuMode === "flavors");
    refs.menuOrderPanel.classList.toggle("is-active", state.menuMode === "manage");
  }

  function renderMenu() {
    if (!state.menuSession) state.menuSorting = false;
    syncCategoryOrder();
    refreshCategoryControls();
    renderMenuModePanels();
    if (!state.menuSession) {
      menuCatalog.clear();
      closeMenuEditor();
      byId("flavorDialog").close();
      closeCategoryOrderModal();
      destroySortable("visual");
      destroySortable("all");
      destroySortable("category");
      destroySortable("menu");
      return;
    }
    if (state.menuMode === "manage") {
      renderOrderPanel();
    } else if (state.menuMode === "flavors") {
      destroySortable("menu");
      flavorPanel.render(state.menuBranch, branchItems(), state.menuNumbers[state.menuBranch]);
    } else {
      renderComparisonPanel();
    }
  }

  function nullableText(value) {
    const text = String(value ?? "").trim();
    return text || null;
  }

  function nullableNumber(value, integer = false) {
    const text = String(value ?? "").trim();
    if (!text) return null;
    const parsed = integer ? Number.parseInt(text, 10) : Number.parseFloat(text);
    return Number.isFinite(parsed) ? parsed : null;
  }

  function coerceMenuPayload(rawPayload) {
    const payload = {};
    Object.entries(rawPayload).forEach(([field, value]) => {
      if (!DETAIL_FIELDS.includes(field)) return;
      if (field === "is_available") {
        payload[field] = Boolean(value);
      } else if (field === "price") {
        payload[field] = nullableNumber(value);
      } else if (field === "sort_order" || field === "all_sort_order") {
        payload[field] = nullableNumber(value, true);
      } else {
        payload[field] = nullableText(value);
      }
    });
    return payload;
  }

  function readPayloadFromContainer(container, attrName) {
    const rawPayload = {};
    container.querySelectorAll(`[${attrName}]`).forEach((field) => {
      const key = field.getAttribute(attrName);
      rawPayload[key] = field.type === "checkbox" ? field.checked : field.value;
    });
    return coerceMenuPayload(rawPayload);
  }

  function setMenuItems(data) {
    state.menuItems = (data || []).map(item => ({ ...item, category: MenuCategories.display(item.category) }));
    state.commonMenu = KingCommon.create(state.menuItems, KingMenu, MenuFlavors);
    // The same shared row may have different neighbors and numbers at each branch.
    for (const branch of [...KingMenu.branches, "both"]) {
      const items = itemsForBranch(branch);
      state.menuNumbers[branch] = KingMenu.menuNumbers(items, getCategories(discoverCategoryOrder(items)), MenuFlavors);
    }
  }

  async function saveBranchChanges(branch, changes, { ordered = false } = {}) {
    if (!supabaseClient || !state.menuSession) throw new Error("저장하려면 먼저 로그인하세요.");
    if (state.menuSaving || (branch !== "both" && !KingMenu.branches.includes(branch))) throw new Error("지점과 저장 상태를 확인하세요.");
    if (branch === "both" && !ordered) changes = state.commonMenu.changes(changes);
    const pending = changes.filter(Boolean).map(change => {
      if (!change.fields?.category) return change;
      return { ...change, fields: { ...change.fields, category: MenuCategories.stored(change.fields.category) } };
    });
    if (!pending.length) return;
    state.menuSaving = true;
    const sections = [refs.menuWorkspace, refs.menuEditorModal, refs.menuCategoryOrderModal,
      byId("flavorDialog"), byId("menuQuickDialog")];
    sections.forEach(section => { section.inert = true; });
    try {
      const { data, error } = await supabaseClient.rpc("king_save_branch_menu", {
        p_branch: branch, p_changes: pending
      });
      if (error) throw error;
      setMenuItems(data);
    } finally {
      state.menuSaving = false;
      sections.forEach(section => { section.inert = false; });
    }
  }

  function updateTokenGroup(group) {
    const input = group?.querySelector("[data-editor-field]");
    if (!input) return;
    input.value = [...group.querySelectorAll("[data-token-toggle].is-selected")]
      .map((button) => button.dataset.tokenToggle)
      .filter(Boolean)
      .join(", ");
  }

  function handleTokenPickerClick(event) {
    const tokenToggle = event.target.closest("[data-token-toggle]");
    if (tokenToggle) {
      const group = tokenToggle.closest("[data-token-group]");
      if (/^spicy\d*$/i.test(tokenToggle.dataset.tokenToggle)) {
        group.querySelectorAll("[data-token-toggle]").forEach(button => {
          if (button !== tokenToggle && /^spicy\d*$/i.test(button.dataset.tokenToggle)) button.classList.remove("is-selected");
        });
      }
      tokenToggle.classList.toggle("is-selected");
      updateTokenGroup(group);
      return true;
    }

    const tokenAdd = event.target.closest("[data-token-add]");
    if (!tokenAdd) return false;

    const group = tokenAdd.closest("[data-token-group]");
    const customInput = group?.querySelector("[data-token-custom]");
    const value = customInput?.value.trim();
    if (group && customInput && value) {
      const existing = [...group.querySelectorAll("[data-token-toggle]")]
        .find((button) => button.dataset.tokenToggle.toLowerCase() === value.toLowerCase());
      if (existing) {
        existing.classList.add("is-selected");
      } else {
        const button = document.createElement("button");
        button.className = "option-chip is-selected";
        button.type = "button";
        button.dataset.tokenToggle = value;
        button.textContent = value;
        group.querySelector(".option-chip-row")?.appendChild(button);
      }
      customInput.value = "";
      updateTokenGroup(group);
    }
    return true;
  }

  async function saveCategoryOrder() {
    const categories = [...refs.menuCategoryOrderList.querySelectorAll("[data-category]")]
      .map((row) => row.dataset.category)
      .filter(Boolean);
    if (!categories.length) return;
    const changes = categories.flatMap((category, index) =>
      state.menuBranch === "both"
        ? state.commonMenu.orderChanges(menuOrderRows(category), category, (index + 1) * SORT_BASE_STEP)
        : KingMenu.orderChanges(menuOrderRows(category), "sort_order", (index + 1) * SORT_BASE_STEP));
    const status = byId("menuCategoryStatus");
    status.textContent = "카테고리 순서를 저장하는 중…";
    try {
      await saveBranchChanges(state.menuBranch, changes, { ordered: true });
      closeCategoryOrderModal();
      renderMenu();
      setMenuStatus("카테고리 순서를 저장했습니다.", "success");
    } catch (error) {
      window.ehwaReportError?.("menu-save", error);
      status.textContent = error.message;
    }
  }

  async function saveMenuOrder() {
    const rows = orderedRows();
    const view = state.menuOrderView;
    const field = view === "all" ? "all_sort_order" : "sort_order";
    setMenuStatus(`${formatOrderScopeLabel(view)} 순서를 저장하는 중...`);
    try {
      const changes = state.menuBranch === "both" ? state.commonMenu.orderChanges(rows, view) : KingMenu.orderChanges(rows, field);
      await saveBranchChanges(state.menuBranch, changes, { ordered: true });
      state.menuSorting = false;
      renderMenu();
      setMenuStatus(`${formatOrderScopeLabel(view)} 순서를 저장했습니다.`, "success");
    } catch (error) {
      window.ehwaReportError?.("menu-save", error);
      byId("menuOrderHint").textContent = error.message;
      setMenuStatus(error.message, "error");
    }
  }

  function refreshEditorPreview() {
    const { branch, item } = state.menuEditor;
    byId("menuEditorPreview").innerHTML = menuPreview(readMenuEditorPayload(), branch, item);
  }

  const flavorPanel = KingFlavors.create({
    escapeHtml, formatPrice, formatBranchLabel, numberBadge, openMenuEditor, saveBranchChanges, menuNamePreview,
    renderMenu, setMenuStatus, fallback: FALLBACK_IMAGE
  });

  const menuCatalog = KingCatalog.create({
    escapeHtml, formatPrice, formatBranchLabel, numberBadge, openMenuEditor, saveBranchChanges,
    flavorPanel, renderMenu, setMenuStatus, fallback: FALLBACK_IMAGE
  });

  function syncMenuOrderFields() {
    const grouped = Boolean(byId("menuEditFlavor").value || state.menuEditor?.item?.commonGroupConflict);
    byId("menuEditSortOrder").parentElement.hidden = grouped;
    byId("menuEditAllSortOrder").parentElement.hidden = grouped;
    byId("menuEditOrderHint").hidden = !grouped;
  }

  function setMenuEditorBranch(groupId = "") {
    const { branch, item } = state.menuEditor;
    const label = formatBranchLabel(branch);
    refs.menuEditorTitle.textContent = `${label} · 메뉴 ${item ? "편집" : "추가"}`;
    const common = branch === "both";
    refs.menuDeleteBtn.textContent = common ? "두 지점에서 삭제" : label + "에서 삭제";
    byId("menuEditorStatus").textContent = common ? "수정한 항목만 두 지점에 함께 저장됩니다." : `${label} 메뉴에만 저장됩니다.`;
    refs.menuEditorForm.querySelector('[type="submit"]').textContent = common ? "두 지점 저장" : label + " 저장";
    const groups = MenuFlavors.groups(itemsForBranch(branch)).filter(group => !group.members[0].commonGroupConflict);
    byId("menuEditFlavor").disabled = Boolean(item?.commonGroupConflict);
    state.menuEditor.groups = groups;
    byId("menuEditFlavor").innerHTML = '<option value="">단일 메뉴</option>' + groups.map(group =>
      `<option value="${escapeHtml(group.id)}">${state.menuNumbers[branch]?.get(group.members[0].id)?.range || ""} ${escapeHtml(group.nameKo)} · ${escapeHtml(group.members[0].category)}</option>`
    ).join("");
    if (item?.commonGroupConflict) {
      byId("menuEditFlavor").innerHTML = '<option value="">묶음 구성은 지점별로 편집하세요</option>';
    } else {
      byId("menuEditFlavor").value = groupId;
    }
    syncMenuOrderFields();
  }

  function openMenuEditor(item = null, branch = state.menuBranch, source = null, group = null) {
    if (branch !== "both" && !KingMenu.branches.includes(branch)) return;
    const common = branch === "both";
    const other = branch === "uptown" ? "downtown" : "uptown";
    const pair = !common && item && KingMenu.compare(state.menuItems).find(row => row[branch] === item);
    const peer = common ? item?.commonPeer : pair?.[other];
    state.menuEditor = { branch, item, peer };
    refs.menuEditorForm.reset();
    byId("menuNewBranchField").hidden = Boolean(item || source || group);
    byId("menuNewBranch").value = branch;
    setMenuEditorBranch(item?.flavor_group?.id || group?.id || "");
    const first = group?.members[0];
    const values = item || source || (first ? { category: first.category, label: first.label, price: first.price } : {});
    byId("menuEditNameKo").value = values.name_ko ?? "";
    byId("menuEditNameEn").value = values.name_en ?? "";
    byId("menuEditTranslationEn").value = values.translation_en ?? "";
    byId("menuEditPrice").value = values.price ?? "";
    const category = state.menuMode === "manage" ? state.menuOrderView : state.menuCategory;
    byId("menuEditCategory").value = values.category ?? (category !== "all" ? category : "");
    byId("menuLabelOptions").innerHTML = getMenuOptionValues("label").map(value => `<option value="${escapeHtml(value)}"></option>`).join("");
    byId("menuEditLabel").value = values.label ?? "";
    byId("menuEditSortOrder").value = values.sort_order ?? "";
    byId("menuEditAllSortOrder").value = values.all_sort_order ?? "";
    byId("menuEditDescription").value = values.description ?? "";
    byId("menuEditImageUrl").value = item ? values.image_url ?? "" : "";
    renderEditorTokenPicker("menuEditTagsPicker", "tags", values.tags ?? "");
    renderEditorTokenPicker("menuEditIngredientPicker", "ingredient", values.ingredient ?? "");
    byId("menuEditAvailable").checked = values.is_available !== false;
    refs.menuDeleteBtn.hidden = !item;
    byId("menuEditorPeer").hidden = !peer || (common && peer.id === item.id);
    byId("menuCopyDetails").hidden = common;
    byId("menuPeerInfo").textContent = peer
      ? [common ? "다운타운 기준으로 표시 중 · 업타운" : formatBranchLabel(other),
        `${state.menuNumbers[other]?.get(peer.id)?.number || ""} ${peer.name_ko}`, KingMenu.guestSummary(peer),
        formatPrice(peer.price), peer.description || "설명 없음"].filter(Boolean).join(" · ") : "";
    state.menuEditor.initial = readMenuEditorPayload();
    refreshEditorPreview();
    refs.menuEditorModal.classList.add("is-open");
    refs.menuEditorModal.setAttribute("aria-hidden", "false");
    refs.menuEditorModal.querySelector(".modal").scrollTop = 0;
  }

  function closeMenuEditor() {
    if (state.menuSaving) return;
    state.menuEditor = null;
    refs.menuEditorModal.classList.remove("is-open");
    refs.menuEditorModal.setAttribute("aria-hidden", "true");
  }

  function openCategoryOrderModal() {
    renderCategoryOrder();
    byId("menuCategoryOrderTitle").textContent = formatBranchLabel(state.menuBranch) + " · 카테고리 순서";
    refs.menuCategoryOrderModal.classList.add("is-open");
    refs.menuCategoryOrderModal.setAttribute("aria-hidden", "false");
  }

  function closeCategoryOrderModal() {
    refs.menuCategoryOrderModal.classList.remove("is-open");
    refs.menuCategoryOrderModal.setAttribute("aria-hidden", "true");
  }

  function readMenuEditorPayload() {
    const editorTokens = readPayloadFromContainer(refs.menuEditorForm, "data-editor-field");
    return coerceMenuPayload({
      name_ko: byId("menuEditNameKo").value,
      name_en: byId("menuEditNameEn").value,
      translation_en: byId("menuEditTranslationEn").value,
      price: byId("menuEditPrice").value,
      category: byId("menuEditCategory").value,
      label: byId("menuEditLabel").value,
      ...(byId("menuEditFlavor").value ? {} : {
        all_sort_order: byId("menuEditAllSortOrder").value,
        sort_order: byId("menuEditSortOrder").value
      }),
      description: byId("menuEditDescription").value,
      image_url: byId("menuEditImageUrl").value,
      tags: editorTokens.tags,
      ingredient: editorTokens.ingredient,
      is_available: byId("menuEditAvailable").checked
    });
  }

  async function submitMenuEditor(change, action) {
    const { branch } = state.menuEditor;
    const status = byId("menuEditorStatus");
    status.textContent = "저장 중…";
    try {
      await saveBranchChanges(branch, [change]);
      closeMenuEditor();
      renderMenu();
      setMenuStatus(`${formatBranchLabel(branch)} 메뉴를 ${action}했습니다.`, "success");
    } catch (error) {
      window.ehwaReportError?.("menu-save", error);
      status.textContent = error.message;
    }
  }

  function saveMenuEditor(event) {
    event.preventDefault();
    const payload = readMenuEditorPayload();
    if (!payload.name_ko || !payload.category) {
      byId("menuEditorStatus").textContent = "한국어 이름과 카테고리를 입력하세요.";
      return;
    }
    const { item, groups, branch, initial } = state.menuEditor;
    const group = groups.find(entry => entry.id === byId("menuEditFlavor").value);
    if (group && group.members.some(member => member !== item && member.category !== payload.category)) {
      byId("menuEditorStatus").textContent = "묶음의 다른 메뉴와 카테고리를 맞추거나 단일 메뉴를 선택하세요.";
      return;
    }
    if (item) {
      // Leaving a field untouched should neither split a shared row nor overwrite a local value.
      for (const key of Object.keys(payload)) {
        if (payload[key] === initial[key]) delete payload[key];
      }
      if (branch === "both" && (item.commonGroupConflict || (item.commonGroupPartial && group?.id === item.flavor_group?.id)) && payload.category) {
        byId("menuEditorStatus").textContent = "묶음 구성이 달라 카테고리는 각 지점에서 변경해 주세요.";
        return;
      }
    }
    if (group && group.id !== item?.flavor_group?.id) {
      const position = Math.max(...group.members.map(member => member.flavor_group.position)) + 1;
      payload.flavor_group = MenuFlavors.membership(group, position);
      Object.assign(payload, KingMenu.groupOrder(group.members));
    } else if (!group && item?.flavor_group && !item.commonGroupConflict) {
      payload.flavor_group = null;
    }
    return submitMenuEditor(KingMenu.change(item, payload), "저장");
  }

  function deleteMenuItem() {
    const { branch, item } = state.menuEditor;
    const scope = branch === "both" ? "다운타운과 업타운 양쪽에서" : formatBranchLabel(branch) + "에서만";
    if (!item || !window.confirm(`${scope} ‘${item.name_ko}’ 메뉴를 삭제할까요?`)) return;
    return submitMenuEditor({ id: item.id, updated_at: item.updated_at, remove: true }, "삭제");
  }

  function setScheduleStatus(message = "", type = "") {
    refs.scheduleStatus.textContent = message;
    refs.scheduleStatus.className = `status-line${type ? ` is-${type}` : ""}`;
  }

  function getScheduleWeekStart() {
    const selected = toSafeDate(refs.scheduleWeekStart.value);
    return formatInputDate(startOfWeek(selected || new Date()));
  }

  function getScheduleWeekDates() {
    const weekStart = toSafeDate(state.scheduleWeekStart || getScheduleWeekStart()) || startOfWeek(new Date());
    return Array.from({ length: 7 }, (_unused, index) => addDays(weekStart, index));
  }

  function getScheduleWeekOptions() {
    const todayWeek = startOfWeek(new Date());
    const defaultBase = todayWeek;
    const base = toSafeDate(state.scheduleWeekWindowStart) || defaultBase;
    return Array.from({ length: 3 }, (_unused, index) => {
      const start = addWeeks(base, index);
      const end = addDays(start, 6);
      const weekStart = formatInputDate(start);
      const dbWeek = state.scheduleWeeks.find((week) => week.week_start === weekStart);
      return {
        weekStart,
        start,
        end,
        label: getScheduleWeekRelativeLabel(start, todayWeek),
        status: dbWeek?.status || "empty"
      };
    });
  }

  function getScheduleWeekRelativeLabel(weekStart, todayWeek = startOfWeek(new Date())) {
    const diffWeeks = Math.round((startOfDay(weekStart).getTime() - startOfDay(todayWeek).getTime()) / 604800000);
    if (diffWeeks === -1) return "저번주";
    if (diffWeeks === 0) return "이번주";
    if (diffWeeks === 1) return "다음주";
    if (diffWeeks < 0) return `${Math.abs(diffWeeks)}주 전`;
    return `${diffWeeks}주 후`;
  }

  function formatScheduleDayLabel(date) {
    return new Intl.DateTimeFormat("ko-KR", {
      weekday: "short",
      month: "numeric",
      day: "numeric"
    }).format(date);
  }

  function formatScheduleDayCompactLabel(date) {
    const weekdays = ["일", "월", "화", "수", "목", "금", "토"];
    return { day: `${date.getDate()}일`, weekday: weekdays[date.getDay()] };
  }

  function formatWeekRangeLabel(start, end) {
    return `${start.getMonth() + 1}/${start.getDate()} - ${end.getMonth() + 1}/${end.getDate()}`;
  }

  function getNthWeekdayOfMonth(year, month, weekday, occurrence) {
    const date = new Date(year, month, 1);
    const offset = (weekday - date.getDay() + 7) % 7;
    date.setDate(1 + offset + (occurrence - 1) * 7);
    return date;
  }

  function getEasterSunday(year) {
    const a = year % 19;
    const b = Math.floor(year / 100);
    const c = year % 100;
    const d = Math.floor(b / 4);
    const e = b % 4;
    const f = Math.floor((b + 8) / 25);
    const g = Math.floor((b - f + 1) / 3);
    const h = (19 * a + b - d - g + 15) % 30;
    const i = Math.floor(c / 4);
    const k = c % 4;
    const l = (32 + 2 * e + 2 * i - h - k) % 7;
    const m = Math.floor((a + 11 * h + 22 * l) / 451);
    const month = Math.floor((h + l - 7 * m + 114) / 31) - 1;
    const day = (h + l - 7 * m + 114) % 31 + 1;
    return new Date(year, month, day);
  }

  function getOntarioPublicHolidays(year) {
    if (ontarioHolidayCache.has(year)) return ontarioHolidayCache.get(year);

    const easterSunday = getEasterSunday(year);
    const goodFriday = addDays(easterSunday, -2);
    const victoriaDay = new Date(year, 4, 24);
    victoriaDay.setDate(victoriaDay.getDate() - ((victoriaDay.getDay() + 6) % 7));
    const holidays = [
      { date: new Date(year, 0, 1), title: "New Year's Day" },
      { date: getNthWeekdayOfMonth(year, 1, 1, 3), title: "Family Day" },
      { date: goodFriday, title: "Good Friday" },
      { date: victoriaDay, title: "Victoria Day" },
      { date: new Date(year, 6, 1), title: "Canada Day" },
      { date: getNthWeekdayOfMonth(year, 8, 1, 1), title: "Labour Day" },
      { date: getNthWeekdayOfMonth(year, 9, 1, 2), title: "Thanksgiving Day" },
      { date: new Date(year, 11, 25), title: "Christmas Day" },
      { date: new Date(year, 11, 26), title: "Boxing Day" }
    ].map((item) => ({
      ...item,
      date: formatInputDate(item.date),
      type: "holiday"
    }));
    const byDate = new Map(holidays.map((item) => [item.date, item]));
    ontarioHolidayCache.set(year, byDate);
    return byDate;
  }

  function getOntarioPublicHoliday(isoDate = "") {
    const date = toSafeDate(isoDate);
    if (!date) return null;
    return getOntarioPublicHolidays(date.getFullYear()).get(isoDate) || null;
  }

  function getOntarioCalendarObservances(year) {
    const easterMonday = addDays(getEasterSunday(year), 1);
    return [
      { date: formatInputDate(easterMonday), title: "Easter Monday", type: "observance" },
      { date: formatInputDate(getNthWeekdayOfMonth(year, 7, 1, 1)), title: "Civic Holiday", type: "observance" },
      { date: formatInputDate(new Date(year, 8, 30)), title: "National Day for Truth and Reconciliation", type: "observance" },
      { date: formatInputDate(new Date(year, 10, 11)), title: "Remembrance Day", type: "observance" }
    ];
  }

  function normalizeScheduleCalendarEvent(item = {}) {
    const id = String(item.id || "").trim();
    const eventDate = String(item.event_date || item.date || "").slice(0, 10);
    const title = String(item.title || "").trim().slice(0, 80);
    if (!id || !/^\d{4}-\d{2}-\d{2}$/.test(eventDate) || !title) return null;
    return {
      id,
      event_date: eventDate,
      title
    };
  }

  function getScheduleDateCalendarInfo(isoDate = "") {
    const holiday = getOntarioPublicHoliday(isoDate);
    const date = toSafeDate(isoDate);
    const observances = date
      ? getOntarioCalendarObservances(date.getFullYear()).filter((item) => item.date === isoDate)
      : [];
    const events = [
      ...observances,
      ...state.scheduleCalendarEvents.filter((item) => item.event_date === isoDate)
    ];
    const labels = [
      holiday ? `Ontario public holiday: ${holiday.title}` : "",
      ...events.map((item) => `Event: ${item.title}`)
    ].filter(Boolean);
    return { holiday, events, labels };
  }

  function renderScheduleWeekCalendarNotices() {
    if (!refs.scheduleWeekCalendarNotices) return;
    const notices = getScheduleWeekDates().flatMap((date) => {
      const isoDate = formatInputDate(date);
      const info = getScheduleDateCalendarInfo(isoDate);
      const dateLabel = `${date.getMonth() + 1}/${date.getDate()} ${formatScheduleDayCompactLabel(date).weekday}`;
      return [
        info.holiday ? { dateLabel, kind: "holiday", marker: "H", title: info.holiday.title } : null,
        ...info.events.map((item) => ({ dateLabel, kind: "event", marker: "E", title: item.title }))
      ].filter(Boolean);
    });

    refs.scheduleWeekCalendarNotices.hidden = !notices.length;
    refs.scheduleWeekCalendarNotices.innerHTML = notices.map((item) => `
      <span class="schedule-week-calendar-notice is-${item.kind}" title="${escapeHtml(`${item.dateLabel} ${item.title}`)}">
        <i aria-hidden="true">${item.marker}</i>
        <b>${escapeHtml(item.dateLabel)}</b>
        <strong>${escapeHtml(item.title)}</strong>
      </span>
    `).join("");
  }

  function setScheduleCalendarEventStatus(message = "", type = "") {
    if (!refs.scheduleCalendarEventStatus) return;
    refs.scheduleCalendarEventStatus.textContent = message;
    refs.scheduleCalendarEventStatus.className = `status-line schedule-calendar-event-status${type ? ` is-${type}` : ""}`;
  }

  function renderScheduleCalendarEventList() {
    if (!refs.scheduleCalendarEventList) return;
    const cursor = state.scheduleMonthCursor instanceof Date
      ? startOfMonth(state.scheduleMonthCursor)
      : startOfMonth(toSafeDate(state.scheduleWeekStart) || new Date());
    const monthStart = formatInputDate(cursor);
    const monthEnd = formatInputDate(new Date(cursor.getFullYear(), cursor.getMonth() + 1, 0));
    const holidayItems = Array.from(getOntarioPublicHolidays(cursor.getFullYear()).values())
      .filter((item) => item.date >= monthStart && item.date <= monthEnd);
    const observanceItems = getOntarioCalendarObservances(cursor.getFullYear())
      .filter((item) => item.date >= monthStart && item.date <= monthEnd)
      .map((item) => ({ ...item, isManual: false }));
    const eventItems = state.scheduleCalendarEvents
      .filter((item) => item.event_date >= monthStart && item.event_date <= monthEnd)
      .map((item) => ({ ...item, isManual: true }))
      .sort((a, b) => a.event_date.localeCompare(b.event_date) || a.title.localeCompare(b.title));
    const items = [
      ...holidayItems.map((item) => ({ ...item, isHoliday: true })),
      ...observanceItems.map((item) => ({ ...item, isHoliday: false })),
      ...eventItems.map((item) => ({ ...item, isHoliday: false }))
    ].sort((a, b) => {
      const aDate = a.date || a.event_date;
      const bDate = b.date || b.event_date;
      return aDate.localeCompare(bDate) || Number(b.isHoliday) - Number(a.isHoliday);
    });

    refs.scheduleCalendarEventList.innerHTML = items.length ? items.map((item) => {
      const date = item.date || item.event_date;
      const dateLabel = new Intl.DateTimeFormat("ko-KR", { month: "numeric", day: "numeric", weekday: "short" }).format(toSafeDate(date));
      return `
        <div class="schedule-calendar-event-item ${item.isHoliday ? "is-holiday" : "is-event"}">
          <span>${escapeHtml(dateLabel)}</span>
          <strong>${escapeHtml(item.title)}</strong>
          ${item.isManual ? `<button type="button" data-delete-schedule-calendar-event="${escapeHtml(item.id)}" aria-label="${escapeHtml(`${item.title} 이벤트 삭제`)}">×</button>` : ""}
        </div>
      `;
    }).join("") : '<div class="schedule-calendar-empty">이번 달 등록된 이벤트가 없습니다.</div>';
  }

  async function fetchScheduleCalendarEvents() {
    const access = getScheduleAccess();
    if (!access) {
      state.scheduleCalendarEvents = [];
      renderScheduleMonthCalendar();
      return;
    }

    let query = access.client
      .from(access.events)
      .select("id,event_date,title")
      .order("event_date", { ascending: true });
    if (access.isAdmin) query = query.order("created_at", { ascending: true });
    const { data, error } = await query;

    if (error) {
      state.scheduleCalendarEvents = [];
      setScheduleCalendarEventStatus(error.message, "error");
      renderScheduleMonthCalendar();
      return;
    }

    state.scheduleCalendarEvents = (data || []).map(normalizeScheduleCalendarEvent).filter(Boolean);
    renderScheduleMonthCalendar();
  }

  async function saveScheduleCalendarEvent(event) {
    event.preventDefault();
    const eventDate = refs.scheduleCalendarEventDate.value;
    const title = refs.scheduleCalendarEventTitle.value.trim().slice(0, 80);
    if (!eventDate || !title) {
      setScheduleCalendarEventStatus("날짜와 이벤트 이름을 입력하세요.", "error");
      return;
    }

    const access = getScheduleAccess();
    if (!access) {
      setScheduleCalendarEventStatus("REF 또는 관리자 로그인이 필요합니다.", "error");
      return;
    }

    const insertRow = access.isAdmin
      ? { event_date: eventDate, title, created_by: state.menuSession.user?.id || null }
      : { event_date: eventDate, title };
    const { data, error } = await access.client
      .from(access.events)
      .insert(insertRow)
      .select("id,event_date,title")
      .single();
    if (error || !data) {
      setScheduleCalendarEventStatus(error?.message || "이벤트를 저장하지 못했습니다.", "error");
      return;
    }

    const savedItem = normalizeScheduleCalendarEvent(data);
    state.scheduleCalendarEvents = [...state.scheduleCalendarEvents, savedItem]
      .filter(Boolean)
      .sort((a, b) => a.event_date.localeCompare(b.event_date) || a.title.localeCompare(b.title));
    setScheduleCalendarEventStatus("이벤트를 저장했습니다.", "success");
    refs.scheduleCalendarEventTitle.value = "";
    renderScheduleBoard();
  }

  async function deleteScheduleCalendarEvent(id = "") {
    const target = state.scheduleCalendarEvents.find((item) => item.id === id);
    if (!target) return;
    const access = getScheduleAccess();
    if (!access) {
      setScheduleCalendarEventStatus("REF 또는 관리자 로그인이 필요합니다.", "error");
      return;
    }

    const { error } = await access.client
      .from(access.events)
      .delete()
      .eq("id", id);
    if (error) {
      setScheduleCalendarEventStatus(error.message, "error");
      return;
    }

    state.scheduleCalendarEvents = state.scheduleCalendarEvents.filter((item) => item.id !== id);
    setScheduleCalendarEventStatus("이벤트를 삭제했습니다.", "success");
    renderScheduleBoard();
  }

  function renderScheduleWeekChips() {
    const options = getScheduleWeekOptions();
    refs.scheduleWeekChips.innerHTML = options.map((option) => {
      const isActive = option.weekStart === state.scheduleWeekStart;
      const confirmed = option.status === "published";
      const statusLabel = confirmed ? "확정" : "미작성";
      const classes = [
        "week-chip",
        isActive ? "is-active" : "",
        confirmed ? "is-confirmed" : "is-empty"
      ].filter(Boolean).join(" ");
      return `
        <button class="${classes}" type="button" data-schedule-week="${option.weekStart}">
          <strong>${escapeHtml(option.label || formatWeekRangeLabel(option.start, option.end))}</strong>
          <span>${escapeHtml(formatWeekRangeLabel(option.start, option.end))}</span>
          <span>${escapeHtml(statusLabel)}</span>
        </button>
      `;
    }).join("");
  }

  function renderScheduleMonthCalendar() {
    if (!refs.scheduleMonthGrid || !refs.scheduleMonthLabel) return;
    const selectedWeekStart = toSafeDate(state.scheduleWeekStart);
    const selectedDate = toSafeDate(state.scheduleMonthSelectedDate) || selectedWeekStart;
    const cursor = state.scheduleMonthCursor instanceof Date
      ? startOfMonth(state.scheduleMonthCursor)
      : startOfMonth(selectedWeekStart || new Date());
    const monthEnd = new Date(cursor.getFullYear(), cursor.getMonth() + 1, 0);
    const today = startOfDay(new Date());
    const leadingBlanks = (cursor.getDay() + 6) % 7;
    const cells = [];

    state.scheduleMonthCursor = cursor;
    refs.scheduleMonthLabel.textContent = new Intl.DateTimeFormat("ko-KR", {
      year: "numeric",
      month: "long"
    }).format(cursor);

    for (let index = 0; index < leadingBlanks; index += 1) {
      cells.push('<div class="calendar-day is-empty" aria-hidden="true"></div>');
    }

    for (let day = 1; day <= monthEnd.getDate(); day += 1) {
      const date = new Date(cursor.getFullYear(), cursor.getMonth(), day);
      const isoDate = formatInputDate(date);
      const calendarInfo = getScheduleDateCalendarInfo(isoDate);
      const classes = [
        "calendar-day",
        isSameDate(date, today) ? "is-today" : "",
        selectedDate && isSameDate(date, selectedDate) ? "is-selected" : "",
        calendarInfo.holiday ? "is-holiday" : "",
        calendarInfo.events.length ? "has-calendar-event" : ""
      ].filter(Boolean).join(" ");
      const dateLabel = new Intl.DateTimeFormat("ko-KR", {
        weekday: "short",
        month: "long",
        day: "numeric"
      }).format(date);

      cells.push(`
        <button class="${classes}" type="button" data-schedule-month-date="${isoDate}" aria-label="${escapeHtml(`${dateLabel} 주간 스케줄 보기`)}">
          <strong>${day}</strong>
          ${calendarInfo.labels.length ? `<span class="calendar-day-markers" aria-hidden="true">${calendarInfo.holiday ? '<i class="is-holiday">H</i>' : ""}${calendarInfo.events.length ? '<i class="is-event">E</i>' : ""}</span>` : ""}
        </button>
      `);
    }

    refs.scheduleMonthGrid.innerHTML = cells.join("");
    renderScheduleCalendarEventList();
  }

  function normalizeScheduleStaffKey(name = "") {
    return String(name || "").trim().toLowerCase().replace(/\s+/g, "");
  }

  function setStaffCalendarStatus(message = "", type = "") {
    if (!refs.staffCalendarStatus) return;
    refs.staffCalendarStatus.textContent = message;
    refs.staffCalendarStatus.className = `status-line${type ? ` is-${type}` : ""}`;
  }

  function getStaffCalendarPool() {
    if (!hasAdminAccess() && !hasRefCalendarAccess()) return [];
    const source = state.calendarStaff.length
      ? state.calendarStaff
      : (state.scheduleStaff.length ? state.scheduleStaff : FALLBACK_SERVER_REFS.map(normalizeStaffRef).filter(Boolean));
    return source.filter((staff) => staff.active !== false);
  }

  function getStaffCalendarByKey(key = "") {
    const normalized = normalizeScheduleStaffKey(key);
    if (!normalized) return null;
    return getStaffCalendarPool().find((staff) => (
      normalizeScheduleStaffKey(staff.staff_key || staff.name) === normalized ||
      normalizeScheduleStaffKey(staff.name) === normalized
    )) || null;
  }

  function getStaffCalendarAvailability(staff, isoDate = "") {
    if (!staff || !isoDate) return null;
    const keys = new Set([
      normalizeScheduleStaffKey(staff.staff_key),
      normalizeScheduleStaffKey(staff.name)
    ].filter(Boolean));
    return state.calendarAvailability.find((item) => {
      if (String(item.availability_date || "").slice(0, 10) !== isoDate) return false;
      return keys.has(normalizeScheduleStaffKey(item.staff_key)) ||
        keys.has(normalizeScheduleStaffKey(item.staff_name));
    }) || null;
  }

  function getExplicitAvailabilityStatus(availability) {
    if (!availability) return null;
    const status = String(availability.status || "default").trim().toLowerCase();
    return status === "unavailable" || status === "preferred" ? status : "default";
  }

  function getStaffCalendarDateStatus(staff, isoDate = "") {
    const date = toSafeDate(isoDate);
    if (!staff || !date) return "default";
    const availability = getStaffCalendarAvailability(staff, isoDate);
    const explicitStatus = getExplicitAvailabilityStatus(availability);
    if (explicitStatus !== null) return explicitStatus;
    if (staff.fixed_unavailable_weekdays?.includes(date.getDay())) return "unavailable";
    if (staff.fixed_preferred_weekdays?.includes(date.getDay())) return "preferred";
    return "default";
  }

  function getStaffCalendarStatusLabel(status = "default") {
    return {
      default: "가능",
      unavailable: "안됨",
      preferred: "선호"
    }[status] || "가능";
  }

  function renderStaffCalendarStaffList() {
    if (!refs.staffCalendarStaffList) return;
    const staff = getStaffCalendarPool()
      .slice()
      .sort((a, b) => normalizeBranchScope(a.branch_scope).localeCompare(normalizeBranchScope(b.branch_scope)) || a.name.localeCompare(b.name));
    const selectedKey = normalizeScheduleStaffKey(state.calendarSelectedStaffKey);

    refs.staffCalendarStaffList.innerHTML = staff.length
      ? staff.map((item) => {
        const itemKey = normalizeScheduleStaffKey(item.staff_key || item.name);
        const isSelected = itemKey === selectedKey;
        return `
          <button class="staff-calendar-staff-button ${isSelected ? "is-selected" : ""}" type="button" data-staff-calendar="${escapeHtml(item.staff_key || item.name)}" aria-pressed="${isSelected ? "true" : "false"}">
            <strong>${escapeHtml(item.name)}</strong>
            <small>${escapeHtml(formatBranchLabel(item.branch_scope))}</small>
          </button>
        `;
      }).join("")
      : '<div class="empty-state">직원 목록이 없습니다.</div>';
  }

  function renderStaffCalendarDateDetail(staff) {
    if (!refs.staffCalendarDateDetail) return;
    const date = toSafeDate(state.calendarSelectedDate);
    if (!staff || !date) {
      refs.staffCalendarDateDetail.textContent = "직원을 선택하면 달력이 표시됩니다.";
      return;
    }

    const isoDate = formatInputDate(date);
    const status = getStaffCalendarDateStatus(staff, isoDate);
    const availability = getStaffCalendarAvailability(staff, isoDate);
    const note = String(availability?.note || "").trim();
    const details = [
      availability?.available_start || availability?.available_end
        ? `${availability.available_start || "open"} - ${availability.available_end || "close"}`
        : "",
      note ? `메모: ${note}` : ""
    ].filter(Boolean);
    const dateLabel = new Intl.DateTimeFormat("ko-KR", {
      year: "numeric",
      month: "long",
      day: "numeric",
      weekday: "short"
    }).format(date);
    refs.staffCalendarDateDetail.textContent = `${dateLabel} · ${getStaffCalendarStatusLabel(status)}${details.length ? ` · ${details.join(" · ")}` : ""}`;
  }

  function renderStaffCalendarWeekdayList(target, weekdays = [], status = "") {
    if (!target) return;
    const labels = ["일", "월", "화", "수", "목", "금", "토"];
    const values = normalizeWeekdayList(weekdays).sort((a, b) => {
      const orderA = a === 0 ? 7 : a;
      const orderB = b === 0 ? 7 : b;
      return orderA - orderB;
    });
    target.innerHTML = values.length
      ? values.map((value) => `<span class="staff-calendar-weekday-chip ${status ? `is-${status}` : ""}">${labels[value]}</span>`).join("")
      : '<span class="staff-calendar-weekday-chip">설정 없음</span>';
  }

  function renderStaffCalendarBottomInfo(staff) {
    renderStaffCalendarWeekdayList(refs.staffCalendarFixedUnavailable, staff?.fixed_unavailable_weekdays, "unavailable");
    renderStaffCalendarWeekdayList(refs.staffCalendarFixedPreferred, staff?.fixed_preferred_weekdays, "preferred");

    const workStyleLabels = {
      cluster: "몰아서 일하기",
      spread: "띄워서 일하기"
    };
    refs.staffCalendarWorkStyle.textContent = workStyleLabels[staff?.work_style] || "상관 없음";
    refs.staffCalendarMaxWeeklyShifts.textContent = staff?.max_weekly_shifts ? `${staff.max_weekly_shifts}일` : "상관 없음";
    refs.staffCalendarPreferredBranch.textContent = ["uptown", "downtown"].includes(staff?.preferred_branch)
      ? formatBranchLabel(staff.preferred_branch)
      : "상관 없음";
  }

  function renderStaffCalendar() {
    if (!refs.staffCalendarView || !refs.staffCalendarGrid) return;
    const staff = getStaffCalendarByKey(state.calendarSelectedStaffKey);

    renderStaffCalendarStaffList();
    if (!staff) {
      refs.staffCalendarView.hidden = true;
      refs.staffCalendarSelectedName.textContent = "직원을 선택하세요";
      refs.staffCalendarSelectedMeta.textContent = "";
      refs.staffCalendarSummary.textContent = "";
      refs.staffCalendarGrid.innerHTML = '<div class="empty-state">직원을 선택하면 달력이 표시됩니다.</div>';
      renderStaffCalendarDateDetail(null);
      renderStaffCalendarBottomInfo(null);
      return;
    }

    refs.staffCalendarView.hidden = false;
    refs.staffCalendarSelectedName.textContent = staff.name;
    refs.staffCalendarSelectedMeta.textContent = formatBranchLabel(staff.branch_scope);

    const cursor = state.calendarCursor instanceof Date ? startOfMonth(state.calendarCursor) : startOfMonth(new Date());
    const monthEnd = new Date(cursor.getFullYear(), cursor.getMonth() + 1, 0);
    const today = startOfDay(new Date());
    const leadingBlanks = (cursor.getDay() + 6) % 7;
    const cells = [];
    let unavailableCount = 0;
    let preferredCount = 0;

    state.calendarCursor = cursor;
    refs.staffCalendarMonthLabel.textContent = new Intl.DateTimeFormat("ko-KR", {
      year: "numeric",
      month: "long"
    }).format(cursor);

    for (let index = 0; index < leadingBlanks; index += 1) {
      cells.push('<div class="staff-calendar-day is-empty" aria-hidden="true"></div>');
    }

    for (let day = 1; day <= monthEnd.getDate(); day += 1) {
      const date = new Date(cursor.getFullYear(), cursor.getMonth(), day);
      const isoDate = formatInputDate(date);
      const status = getStaffCalendarDateStatus(staff, isoDate);
      const availability = getStaffCalendarAvailability(staff, isoDate);
      const isToday = isSameDate(date, today);
      if (status === "unavailable") unavailableCount += 1;
      if (status === "preferred") preferredCount += 1;

      const classes = [
        "staff-calendar-day",
        isToday ? "is-today" : "",
        status === "unavailable" ? "is-unavailable" : "",
        status === "preferred" ? "is-preferred" : "",
        availability?.note ? "has-detail" : ""
      ].filter(Boolean).join(" ");
      const dateLabel = new Intl.DateTimeFormat("ko-KR", {
        month: "long",
        day: "numeric",
        weekday: "short"
      }).format(date);
      const stateLabel = status === "default" ? "" : getStaffCalendarStatusLabel(status);
      const note = String(availability?.note || "").trim();
      const accessibleLabel = `${staff.name} ${dateLabel} ${getStaffCalendarStatusLabel(status)}${note ? `, 메모 ${note}` : ""}`;

      cells.push(`
        <button class="${classes}" type="button" data-staff-calendar-date="${isoDate}" aria-label="${escapeHtml(accessibleLabel)}" title="${escapeHtml(note ? `메모: ${note}` : accessibleLabel)}" aria-pressed="${state.calendarSelectedDate === isoDate ? "true" : "false"}">
          <strong>${day}</strong>
          ${stateLabel ? `<span class="calendar-state-label">${stateLabel}</span>` : ""}
        </button>
      `);
    }

    refs.staffCalendarGrid.innerHTML = cells.join("");
    refs.staffCalendarSummary.textContent = `${staff.name} 기준 이번 달 안되는 날 ${unavailableCount}일 · 선호 날짜 ${preferredCount}일`;
    renderStaffCalendarDateDetail(staff);
    renderStaffCalendarBottomInfo(staff);
  }

  function normalizeBranchScope(value = "") {
    const normalized = String(value || "").trim().toLowerCase();
    if (normalized.includes("down")) return "downtown";
    if (normalized.includes("up")) return "uptown";
    if (normalized === "all" || normalized === "both" || normalized.includes("both")) return "both";
    return normalized || "both";
  }

  function getDefaultServerCount(date) {
    const day = date.getDay();
    return day === 5 || day === 6 ? 3 : 2;
  }

  function normalizeStaffRef(item = {}) {
    const rawName = item.staff_name || item.name || item.display_name || item.employee_name || item.server_name || item.staff_key || item.ref_code || "";
    const staffKey = item.staff_key || item.key || item.employee_key || rawName;
    const branchScope = normalizeBranchScope(item.branch_scope || item.branches || item.branch || item.location || "both");
    const name = String(rawName || staffKey || "").trim();
    if (!name) return null;
    return {
      ...item,
      name,
      staff_key: String(staffKey || name).trim(),
      normalized: normalizeScheduleStaffKey(staffKey || name),
      branch_scope: branchScope,
      job_role: item.job_role || item.role || "server",
      preferred_branch: normalizeBranchScope(item.preferred_branch || item.preferredBranch || item.favorite_branch || ""),
      work_style: String(item.work_style || item.workStyle || item.preference_style || "").trim().toLowerCase(),
      fixed_unavailable_weekdays: normalizeWeekdayList(item.fixed_unavailable_weekdays || item.fixedUnavailableWeekdays),
      fixed_preferred_weekdays: normalizeWeekdayList(item.fixed_preferred_weekdays || item.fixedPreferredWeekdays),
      max_weekly_shifts: normalizeMaxWeeklyShifts(item.max_weekly_shifts || item.maxWeeklyShifts)
    };
  }

  function normalizeWeekdayList(value) {
    const weekdayMap = {
      sun: 0,
      sunday: 0,
      일: 0,
      mon: 1,
      monday: 1,
      월: 1,
      tue: 2,
      tuesday: 2,
      화: 2,
      wed: 3,
      wednesday: 3,
      수: 3,
      thu: 4,
      thursday: 4,
      목: 4,
      fri: 5,
      friday: 5,
      금: 5,
      sat: 6,
      saturday: 6,
      토: 6
    };
    let raw;
    if (Array.isArray(value)) {
      raw = value;
    } else if (typeof value === "string") {
      const text = value.trim();
      try {
        const parsed = JSON.parse(text);
        raw = Array.isArray(parsed) ? parsed : [parsed];
      } catch (_error) {
        raw = text
          .replace(/^[{[(]\s*|\s*[}\])]\s*$/g, "")
          .split(/[,\s|/]+/);
      }
    } else {
      raw = [value];
    }

    return Array.from(new Set(raw
      .map((item) => {
        const text = String(item).trim().toLowerCase().replace(/^["']+|["']+$/g, "");
        if (!text) return null;
        if (/^[0-6]$/.test(text)) return Number(text);
        return weekdayMap[text] ?? null;
      })
      .filter((item) => item !== null)))
      .sort((a, b) => a - b);
  }

  function normalizeMaxWeeklyShifts(value) {
    if (value === "" || value === null || value === undefined) return null;
    const number = Number.parseInt(value, 10);
    if (!Number.isFinite(number)) return null;
    return Math.max(1, Math.min(7, number));
  }

  function getScheduleStaffPool() {
    const fromRefs = state.scheduleStaff || [];
    if (fromRefs.length) return fromRefs;

    const byKey = new Map();
    state.scheduleAvailability.forEach((item) => {
      const staff = normalizeStaffRef(item);
      if (staff && !byKey.has(staff.normalized)) byKey.set(staff.normalized, staff);
    });
    return Array.from(byKey.values());
  }

  function getScheduleStaffByKey(key = "") {
    const normalized = normalizeScheduleStaffKey(key);
    if (!normalized) return null;
    return getScheduleStaffPool().find((staff) => (
      normalizeScheduleStaffKey(staff.staff_key || staff.name) === normalized ||
      normalizeScheduleStaffKey(staff.name) === normalized
    )) || null;
  }

  function getSelectedScheduleStaff() {
    return getScheduleStaffByKey(state.scheduleSelectedStaffKey);
  }

  function isStaffUnavailableOnDate(staff, isoDate) {
    if (!staff || !isoDate) return false;
    const date = toSafeDate(isoDate);
    if (!date) return false;
    const explicitStatus = getExplicitAvailabilityStatus(getAvailabilityForStaff(staff, isoDate));
    if (explicitStatus !== null) return explicitStatus === "unavailable";
    return Boolean(staff.fixed_unavailable_weekdays?.includes(date.getDay()));
  }

  function getStaffUnavailableLabel(staff, isoDate) {
    const availability = getAvailabilityForStaff(staff, isoDate);
    if (getExplicitAvailabilityStatus(availability) === "unavailable") return "일반 불가";
    return "고정 불가";
  }

  function branchMatchesStaff(staff, branch) {
    const scope = normalizeBranchScope(staff.branch_scope);
    return scope === "both" || scope === branch;
  }

  function getAvailabilityForStaff(staff, isoDate) {
    const key = normalizeScheduleStaffKey(staff.staff_key || staff.name);
    const nameKey = normalizeScheduleStaffKey(staff.name);
    return state.scheduleAvailability.find((item) => {
      if (item.availability_date !== isoDate) return false;
      const itemKey = normalizeScheduleStaffKey(item.staff_key || item.staff_name);
      const itemName = normalizeScheduleStaffKey(item.staff_name || item.staff_key);
      return itemKey === key || itemKey === nameKey || itemName === key || itemName === nameKey;
    }) || null;
  }

  function getScheduleCellKey(branch, dateValue) {
    return `${branch}|${dateValue}`;
  }

  function getScheduleShiftNoteKey(cellKey, name = "") {
    return `${cellKey}|${normalizeScheduleStaffKey(name)}`;
  }

  function getScheduleShiftNote(cellKey, name = "") {
    return String(state.scheduleShiftNotes.get(getScheduleShiftNoteKey(cellKey, name)) || "").trim();
  }

  function setScheduleShiftNote(cellKey, name = "", note = "") {
    const key = getScheduleShiftNoteKey(cellKey, name);
    const value = String(note || "").trim();
    if (value) state.scheduleShiftNotes.set(key, value);
    else state.scheduleShiftNotes.delete(key);
  }

  function removeScheduleShiftNote(cellKey, name = "") {
    state.scheduleShiftNotes.delete(getScheduleShiftNoteKey(cellKey, name));
  }

  function hydrateScheduleShiftNotes(shifts = []) {
    state.scheduleShiftNotes = new Map();
    shifts.forEach((shift) => {
      const note = String(shift.note || "").trim();
      if (!note) return;
      const cellKey = getScheduleCellKey(shift.branch, shift.shift_date);
      setScheduleShiftNote(cellKey, shift.staff_name || shift.staff_key, note);
    });
  }

  function getShiftNamesByCell() {
    const map = new Map();
    state.scheduleShifts.forEach((shift) => {
      const key = getScheduleCellKey(shift.branch, shift.shift_date);
      const list = map.get(key) || [];
      list.push(shift.staff_name || shift.staff_key || "");
      map.set(key, list.filter(Boolean));
    });
    return map;
  }

  function getScheduleNamesByCellFromBoard() {
    const map = new Map();
    refs.scheduleBoard?.querySelectorAll("[data-schedule-cell]").forEach((textarea) => {
      map.set(String(textarea.dataset.scheduleCell || ""), getCurrentNames(textarea));
    });
    return map;
  }

  function getScheduleTargetsByCellFromBoard() {
    const map = new Map();
    refs.scheduleBoard?.querySelectorAll("[data-schedule-target]").forEach((input) => {
      const target = Number.parseInt(input.value || "", 10);
      if (Number.isFinite(target)) map.set(String(input.dataset.scheduleTarget || ""), Math.max(0, target));
    });
    return map;
  }

  function getScheduleAssignmentContextFromMap(namesByCell) {
    const staffPool = getScheduleStaffPool();
    const byStaff = new Map();
    const byDate = new Map();
    namesByCell.forEach((names, cellKey) => {
      const [branch, isoDate] = String(cellKey || "").split("|");
      if (!branch || !isoDate) return;
      names.forEach((name) => {
        const staffId = getStaffIdentity(name, staffPool);
        const staffRows = byStaff.get(staffId) || [];
        staffRows.push({ branch, isoDate, name });
        byStaff.set(staffId, staffRows);

        const dateSet = byDate.get(isoDate) || new Set();
        dateSet.add(staffId);
        byDate.set(isoDate, dateSet);
      });
    });
    return { byStaff, byDate };
  }

  function getScheduleDropStatus(staff, branch, isoDate, names = [], context = getBoardAssignments()) {
    if (!staff) return { allowed: false, type: "none", label: "" };
    if (!branchMatchesStaff(staff, branch)) {
      return { allowed: false, type: "branch", label: "매장 불가" };
    }
    if (isStaffUnavailableOnDate(staff, isoDate)) {
      return { allowed: false, type: "unavailable", label: getStaffUnavailableLabel(staff, isoDate) };
    }

    const staffKey = normalizeScheduleStaffKey(staff.staff_key || staff.name);
    const nameKeys = new Set(names.map(normalizeScheduleStaffKey));
    if (nameKeys.has(staffKey) || nameKeys.has(normalizeScheduleStaffKey(staff.name))) {
      return { allowed: false, type: "assigned", label: "이미 배정됨" };
    }

    const sameDayAssignments = context.byStaff.get(staffKey) || [];
    if (sameDayAssignments.some((item) => item.isoDate === isoDate)) {
      return { allowed: false, type: "double-booked", label: "다른 매장 근무" };
    }

    const maxWeeklyShifts = normalizeMaxWeeklyShifts(staff.max_weekly_shifts);
    if (maxWeeklyShifts && new Set(sameDayAssignments.map((item) => item.isoDate)).size >= maxWeeklyShifts) {
      return { allowed: false, type: "weekly-limit", label: `주 ${maxWeeklyShifts}일 한도` };
    }

    return { allowed: true, type: "ready", label: "여기에 놓기 / 탭하여 배정" };
  }

  function renderAvailabilityList(status, target) {
    const items = [];
    const weekDates = getScheduleWeekDates();

    getScheduleStaffPool().forEach((staff) => {
      weekDates.forEach((date) => {
        const isoDate = formatInputDate(date);
        const dayState = getScheduleStaffDateState(staff, isoDate);
        if (dayState?.type !== status) return;
        const availability = getAvailabilityForStaff(staff, isoDate);
        items.push({
          ...(availability || {}),
          staff_key: availability?.staff_key || staff.staff_key,
          staff_name: availability?.staff_name || staff.name,
          branch_scope: availability?.branch_scope || staff.branch_scope,
          availability_date: isoDate,
          status,
          source: dayState.source
        });
      });
    });

    items
      .sort((a, b) => String(a.availability_date).localeCompare(String(b.availability_date)) || String(a.staff_name || a.staff_key).localeCompare(String(b.staff_name || b.staff_key)));

    if (!items.length) {
      target.innerHTML = '<div class="empty-state">데이터 없음</div>';
      return;
    }

    const groupedByDate = new Map();
    items.forEach((item) => {
      const isoDate = String(item.availability_date || "");
      const group = groupedByDate.get(isoDate) || [];
      group.push(item);
      groupedByDate.set(isoDate, group);
    });

    target.innerHTML = Array.from(groupedByDate.entries()).map(([isoDate, dateItems]) => {
      const date = toSafeDate(isoDate);
      const people = dateItems.map((item) => {
        const time = item.available_start || item.available_end
          ? `${item.available_start || "open"} - ${item.available_end || "close"}`
          : "";
        const note = String(item.note || "").trim();
        const detail = [time, note ? `메모: ${note}` : ""].filter(Boolean).join(" · ");
        return `
          <span class="availability-person">
            <strong>${escapeHtml(item.staff_name || item.staff_key || "-")}</strong>
            ${detail ? `<small title="${escapeHtml(detail)}">${escapeHtml(detail)}</small>` : ""}
          </span>
        `;
      }).join("");

      return `
        <section class="availability-date-group is-${escapeHtml(status)}" aria-label="${escapeHtml(date ? formatScheduleDayLabel(date) : isoDate || "-")}">
          <div class="availability-date-label">
            <strong>${escapeHtml(date ? formatScheduleDayLabel(date) : isoDate || "-")}</strong>
            <small>${dateItems.length}명</small>
          </div>
          <div class="availability-people">${people}</div>
        </section>
      `;
    }).join("");
  }

  function getScheduleStaffDateState(staff, isoDate) {
    const date = toSafeDate(isoDate);
    if (!staff || !date) return null;
    const availability = getAvailabilityForStaff(staff, isoDate);
    const explicitStatus = getExplicitAvailabilityStatus(availability);
    if (explicitStatus === "unavailable") return { type: "unavailable", label: "일반 불가", source: "explicit" };
    if (explicitStatus === "preferred") return { type: "preferred", label: "일반 선호", source: "explicit" };
    if (explicitStatus === "default") return null;
    if (staff.fixed_unavailable_weekdays?.includes(date.getDay())) return { type: "unavailable", label: "고정 불가", source: "fixed" };
    if (staff.fixed_preferred_weekdays?.includes(date.getDay())) return { type: "preferred", label: "고정 선호", source: "fixed" };
    return null;
  }

  function getSelectedScheduleCellContext() {
    const cellKey = state.scheduleSelectedCellKey;
    const [branch, isoDate] = String(cellKey || "").split("|");
    const textarea = cellKey ? getScheduleTextarea(cellKey) : null;
    if (!branch || !isoDate || !textarea) return null;
    return { cellKey, branch, isoDate, names: getCurrentNames(textarea) };
  }

  function renderScheduleStaffList() {
    const staff = getScheduleStaffPool()
      .slice()
      .sort((a, b) => a.branch_scope.localeCompare(b.branch_scope) || a.name.localeCompare(b.name));
    const selectedKey = normalizeScheduleStaffKey(state.scheduleSelectedStaffKey);
    const assignmentContext = getBoardAssignments();
    const selectedCell = getSelectedScheduleCellContext();
    const selectedDate = selectedCell ? toSafeDate(selectedCell.isoDate) : null;

    if (!staff.length) {
      refs.scheduleStaffList.innerHTML = '<div class="empty-state">서버 목록이 없습니다.</div>';
      return;
    }

    refs.scheduleStaffList.innerHTML = `
      ${state.scheduleUsingFallbackStaff ? '<div class="empty-state">employee_refs가 비어 있어 임시 서버 목록을 표시 중입니다.</div>' : ""}
      ${selectedCell && selectedDate ? `
        <div class="schedule-selection-context">
          <b>${escapeHtml(`${formatScheduleDayLabel(selectedDate)} · ${formatBranchLabel(selectedCell.branch)}`)}</b>
          <span><i class="is-available">✓</i> 가능 <i class="is-preferred">★</i> 선호 <i class="is-unavailable">×</i> 불가</span>
        </div>
      ` : ""}
      ${staff.map((item) => {
        const staffId = normalizeScheduleStaffKey(item.staff_key || item.name);
        const assignedDays = new Set((assignmentContext.byStaff.get(staffId) || []).map((assignment) => assignment.isoDate)).size;
        const dayState = selectedCell ? getScheduleStaffDateState(item, selectedCell.isoDate) : null;
        const dropStatus = selectedCell
          ? getScheduleDropStatus(item, selectedCell.branch, selectedCell.isoDate, selectedCell.names, assignmentContext)
          : null;
        const isAssigned = Boolean(selectedCell && dropStatus?.type === "assigned");
        const isBlocked = Boolean(selectedCell && !dropStatus?.allowed && !isAssigned);
        const isPreferred = Boolean(selectedCell && !isBlocked && dayState?.type === "preferred");
        const isAvailable = Boolean(selectedCell && dropStatus?.allowed && !isPreferred);
        const availability = selectedCell ? getAvailabilityForStaff(item, selectedCell.isoDate) : null;
        const dayNote = String(availability?.note || "").trim();
        const baseStateLabel = isAssigned
          ? "배정됨 · 탭해서 삭제"
          : isBlocked
            ? dropStatus?.label
            : isPreferred
              ? "선호 · 가능"
              : isAvailable
                ? "가능"
                : "";
        const stateLabel = `${baseStateLabel}${dayNote ? `${baseStateLabel ? " · " : ""}메모: ${dayNote}` : ""}`;
        const indicator = isBlocked ? "×" : isAssigned ? "−" : isPreferred ? "★" : isAvailable ? "✓" : "";
        const stateClass = isBlocked
          ? "is-day-unavailable"
          : isAssigned
            ? "is-day-assigned"
            : isPreferred
              ? "is-day-preferred"
              : isAvailable
                ? "is-day-available"
                : "";
        const isSelected = selectedKey === staffId;
        return `
        <button
          class="staff-pill is-${escapeHtml(normalizeBranchScope(item.branch_scope))} ${isSelected ? "is-selected" : ""} ${selectedCell ? "is-date-context" : ""} ${dayNote ? "has-note" : ""} ${stateClass}"
          type="button"
          data-schedule-staff="${escapeHtml(item.staff_key || item.name)}"
          aria-pressed="${isSelected ? "true" : "false"}"
          aria-label="${escapeHtml(selectedCell ? `${item.name}: ${stateLabel || "배정 가능"}` : `${item.name}, 이번 주 ${assignedDays}일 배정`)}"
          title="${escapeHtml(selectedCell ? `${item.name}: ${stateLabel || "배정 가능"}` : `${item.name}: 이번 주 ${assignedDays}일 배정`)}"
        >
          <span class="staff-pill-name">${escapeHtml(item.name)}</span>
          <span class="staff-pill-meta">
            ${selectedCell
              ? (indicator ? `<b class="staff-pill-day-mark" aria-hidden="true">${indicator}</b>` : "")
              : `<small>${escapeHtml(formatBranchLabel(item.branch_scope))}</small><b class="staff-pill-count" aria-hidden="true">${assignedDays}일</b>`}
          </span>
          ${selectedCell && dayNote ? `<small class="staff-pill-note">메모: ${escapeHtml(dayNote)}</small>` : ""}
        </button>
      `;
      }).join("")}
    `;
  }

  function renderScheduleBoard(options = {}) {
    const { preserveBoardEdits = true } = options;
    const branches = [
      { key: "uptown", label: "Uptown" },
      { key: "downtown", label: "Downtown" }
    ];
    const dates = getScheduleWeekDates();
    const shiftMap = getShiftNamesByCell();
    const boardNames = preserveBoardEdits ? getScheduleNamesByCellFromBoard() : new Map();
    const boardTargets = preserveBoardEdits ? getScheduleTargetsByCellFromBoard() : new Map();
    const namesByCell = new Map(shiftMap);
    boardNames.forEach((names, cellKey) => namesByCell.set(cellKey, names));
    const assignmentContext = getScheduleAssignmentContextFromMap(namesByCell);
    const selectedStaff = getSelectedScheduleStaff();
    const today = startOfDay(new Date());

    refs.scheduleWeekLabel.textContent = state.scheduleWeekStart
      ? `${formatScheduleDayLabel(dates[0])} - ${formatScheduleDayLabel(dates[6])}`
      : "주간 선택";

    if (state.scheduleWeekStart) {
      const weekStateLabel = state.scheduleWeek?.status === "published" ? "확정" : "미작성";
      refs.scheduleWeekLabel.textContent = `${formatScheduleDayLabel(dates[0])} - ${formatScheduleDayLabel(dates[6])} / ${weekStateLabel}`;
    }

    refs.scheduleBoard.innerHTML = branches.map((branch) => `
      <section class="schedule-branch is-${branch.key}">
        <h4>${escapeHtml(branch.label)}</h4>
        <div class="schedule-day-grid">
          ${dates.map((date) => {
            const dateValue = formatInputDate(date);
            const cellKey = getScheduleCellKey(branch.key, dateValue);
            const calendarInfo = getScheduleDateCalendarInfo(dateValue);
            const names = namesByCell.get(cellKey) || [];
            const targetCount = Math.max(boardTargets.get(cellKey) ?? getDefaultServerCount(date), names.length);
            const compactDayLabel = formatScheduleDayCompactLabel(date);
            const dropStatus = getScheduleDropStatus(selectedStaff, branch.key, dateValue, names, assignmentContext);
            const dayState = selectedStaff ? getScheduleStaffDateState(selectedStaff, dateValue) : null;
            const isTargetedCell = state.scheduleSelectedCellKey === cellKey;
            const isPreferred = Boolean(selectedStaff && dropStatus.allowed && dayState?.type === "preferred");
            const dropHint = selectedStaff
              ? isPreferred
                ? "선호 · 배정 가능"
                : dropStatus.label
              : "";
            const dropClasses = [
              "schedule-dropzone",
              isTargetedCell ? "is-targeted" : "",
              selectedStaff && dropStatus.allowed ? "is-ready" : "",
              isPreferred ? "is-preferred" : "",
              selectedStaff && !dropStatus.allowed && dropStatus.type !== "none" ? "is-blocked" : "",
              selectedStaff && dropStatus.type === "assigned" ? "is-assigned" : ""
            ].filter(Boolean).join(" ");
            return `
              <article class="schedule-day-card is-${branch.key} ${isSameDate(date, today) ? "is-today" : ""} ${calendarInfo.holiday ? "is-holiday" : ""} ${calendarInfo.events.length ? "has-calendar-event" : ""}" title="${escapeHtml(calendarInfo.labels.join(" · "))}">
                <div class="schedule-day-top">
                  <header>
                    <button class="schedule-day-select-trigger" type="button" data-schedule-select-cell="${escapeHtml(cellKey)}" aria-label="${escapeHtml(`${formatScheduleDayLabel(date)} ${branch.label} 선택`)}">
                      <strong aria-hidden="true">
                        <span class="schedule-day-label-full">${escapeHtml(formatScheduleDayLabel(date))}</span>
                        <span class="schedule-day-label-compact"><small>${escapeHtml(compactDayLabel.weekday)}</small>${escapeHtml(compactDayLabel.day)}</span>
                      </strong>
                    </button>
                    <span class="schedule-branch-label">${escapeHtml(branch.label)}</span>
                  </header>
                  <label class="server-count-field${state.scheduleDetailsOpen ? "" : " is-hidden"}">
                    <span>인원</span>
                    <input data-schedule-target="${escapeHtml(cellKey)}" type="number" min="0" max="8" value="${targetCount}" inputmode="numeric" />
                  </label>
                </div>
                <div
                  class="${dropClasses}"
                  data-schedule-dropzone="${escapeHtml(cellKey)}"
                  role="group"
                  tabindex="0"
                  aria-label="${escapeHtml(`${formatScheduleDayLabel(date)} ${branch.label}: ${dropStatus.label}`)}"
                >
                  <div class="schedule-assignment-list">
                    ${names.map((name) => {
                      const note = getScheduleShiftNote(cellKey, name);
                      return `
                        <button
                          class="schedule-assignment${note ? " has-note" : ""}"
                          type="button"
                          data-remove-schedule-assignment="${escapeHtml(cellKey)}"
                          data-schedule-note-cell="${escapeHtml(cellKey)}"
                          data-schedule-name="${escapeHtml(name)}"
                          aria-label="${escapeHtml(`${name}${note ? ` · ${note}` : ""}. 길게 눌러 근무 메모`)}"
                        >
                          <span class="schedule-assignment-content">
                            <span class="schedule-assignment-name">${escapeHtml(name)}</span>
                            ${note ? `<small class="schedule-assignment-note"><span class="schedule-assignment-note-text">${escapeHtml(note)}</span></small>` : ""}
                          </span>
                          <span class="schedule-assignment-remove" aria-hidden="true">×</span>
                        </button>
                      `;
                    }).join("")}
                  </div>
                  <span class="schedule-drop-hint">${escapeHtml(dropHint)}</span>
                </div>
                <textarea class="schedule-value" data-schedule-cell="${escapeHtml(cellKey)}" aria-hidden="true" tabindex="-1">${escapeHtml(names.join("\n"))}</textarea>
              </article>
            `;
          }).join("")}
        </div>
      </section>
    `).join("");

    renderScheduleWeekCalendarNotices();
    renderAvailabilityList("unavailable", refs.unavailableList);
    renderAvailabilityList("preferred", refs.preferredList);
    renderScheduleStaffList();
    renderScheduleWeekChips();
    renderScheduleMonthCalendar();
    refs.scheduleDetailToggleBtn.textContent = state.scheduleDetailsOpen ? "세부 설정 닫기" : "세부 설정";
    refs.scheduleDetailToggleBtn.classList.toggle("is-active", state.scheduleDetailsOpen);
    refs.scheduleDetailToggleBtn.setAttribute("aria-expanded", String(state.scheduleDetailsOpen));
  }

  async function fetchScheduleData() {
    const access = getScheduleAccess();
    if (!access) {
      setScheduleStatus("REF 또는 관리자 로그인이 필요합니다.", "error");
      renderScheduleBoard();
      return;
    }

    const fetchToken = ++state.scheduleFetchToken;
    state.scheduleWeekStart = getScheduleWeekStart();
    const selectedWeekStart = state.scheduleWeekStart;
    refs.scheduleWeekStart.value = selectedWeekStart;
    const dates = getScheduleWeekDates();
    const weekOptions = getScheduleWeekOptions();
    const weekWindowFrom = weekOptions[0]?.weekStart || selectedWeekStart;
    const weekWindowTo = weekOptions[weekOptions.length - 1]?.weekStart || selectedWeekStart;
    const availabilityWindowEnd = formatInputDate(addDays(toSafeDate(weekWindowTo) || dates[6], 6));
    setScheduleStatus("스케줄 데이터를 불러오는 중...");
    await fetchScheduleCalendarEvents();
    if (fetchToken !== state.scheduleFetchToken) return;

    const availabilityResult = await access.client
      .from(access.availability)
      .select("staff_key,staff_name,branch_scope,availability_date,status,available_start,available_end,note")
      .gte("availability_date", weekWindowFrom)
      .lte("availability_date", availabilityWindowEnd)
      .order("availability_date", { ascending: true });

    if (fetchToken !== state.scheduleFetchToken) return;
    if (availabilityResult.error) {
      setScheduleStatus(availabilityResult.error.message, "error");
      return;
    }

    const staffResult = access.isAdmin
      ? await fetchEmployeeRefRows()
      : await access.client
        .from(access.staff)
        .select("staff_key,name,job_role,branch_scope,active");

    if (fetchToken !== state.scheduleFetchToken) return;
    if (staffResult.error) {
      console.warn("Could not load employee refs", staffResult.error);
    }

    const preferencesResult = await access.client
      .from(access.preferences)
      .select("staff_key,staff_name,branch_scope,fixed_unavailable_weekdays,fixed_preferred_weekdays,work_style,preferred_branch,max_weekly_shifts");

    if (fetchToken !== state.scheduleFetchToken) return;
    if (preferencesResult.error) {
      console.warn("Could not load staff preferences", preferencesResult.error);
    }

    const weeksResult = await access.client
      .from(access.weeks)
      .select("id,week_start,status,note")
      .gte("week_start", weekWindowFrom)
      .lte("week_start", weekWindowTo)
      .order("week_start", { ascending: true });

    if (fetchToken !== state.scheduleFetchToken) return;

    const weekResult = await access.client
      .from(access.weeks)
      .select("id,week_start,status,note")
      .eq("week_start", selectedWeekStart)
      .maybeSingle();

    if (fetchToken !== state.scheduleFetchToken) return;
    if (weekResult.error) {
      setScheduleStatus(weekResult.error.message, "error");
      return;
    }

    const preferenceByKey = new Map();
    (preferencesResult.data || [])
      .map(normalizeStaffRef)
      .filter(Boolean)
      .forEach((preference) => {
        preferenceByKey.set(normalizeScheduleStaffKey(preference.staff_key || preference.name), preference);
        preferenceByKey.set(normalizeScheduleStaffKey(preference.name), preference);
      });
    const applyStaffPreferences = (staff) => {
      const preference = preferenceByKey.get(normalizeScheduleStaffKey(staff.staff_key || staff.name))
        || preferenceByKey.get(normalizeScheduleStaffKey(staff.name));
      if (!preference) return staff;
      return normalizeStaffRef({
        ...staff,
        fixed_unavailable_weekdays: preference.fixed_unavailable_weekdays,
        fixed_preferred_weekdays: preference.fixed_preferred_weekdays,
        preferred_branch: preference.preferred_branch,
        work_style: preference.work_style,
        max_weekly_shifts: preference.max_weekly_shifts
      });
    };
    const dbStaff = (staffResult.data || [])
      .map(normalizeStaffRef)
      .filter(Boolean)
      .filter((staff) => staff.active !== false)
      .filter((staff) => normalizeScheduleStaffKey(staff.job_role) !== "kitchen")
      .map(applyStaffPreferences);

    const staffSource = dbStaff.length
      ? dbStaff
      : FALLBACK_SERVER_REFS.map(normalizeStaffRef).filter(Boolean).map(applyStaffPreferences);
    const mergedStaff = new Map();
    staffSource
      .filter(Boolean)
      .forEach((staff) => {
        mergedStaff.set(normalizeScheduleStaffKey(staff.staff_key || staff.name), staff);
      });
    const scheduleStaff = Array.from(mergedStaff.values());
    let scheduleShifts = [];

    if (weekResult.data?.id) {
      const shiftsResult = await access.client
        .from(access.shifts)
        .select("id,week_id,shift_date,branch,staff_key,staff_name,job_role,shift_label,start_time,end_time,sort_order,note")
        .eq("week_id", weekResult.data.id)
        .order("branch", { ascending: true })
        .order("shift_date", { ascending: true })
        .order("sort_order", { ascending: true });

      if (fetchToken !== state.scheduleFetchToken) return;
      if (shiftsResult.error) {
        setScheduleStatus(shiftsResult.error.message, "error");
        return;
      }
      scheduleShifts = shiftsResult.data || [];
    }

    if (fetchToken !== state.scheduleFetchToken) return;
    if (!weeksResult.error) state.scheduleWeeks = weeksResult.data || [];
    state.scheduleAvailability = availabilityResult.data || [];
    state.scheduleStaff = scheduleStaff;
    state.scheduleUsingFallbackStaff = !dbStaff.length;
    state.scheduleWeek = weekResult.data || null;
    state.scheduleShifts = scheduleShifts;
    state.scheduleDataLoaded = true;
    hydrateScheduleShiftNotes(scheduleShifts);
    renderScheduleBoard({ preserveBoardEdits: false });
    setScheduleStatus("스케줄 데이터를 불러왔습니다.", "success");
  }

  function collectScheduleRows(weekId) {
    const rows = [];
    const staffPool = getScheduleStaffPool();
    refs.scheduleBoard.querySelectorAll("[data-schedule-cell]").forEach((textarea) => {
      const [branch, shiftDate] = String(textarea.dataset.scheduleCell || "").split("|");
      if (!branch || !shiftDate) return;
      String(textarea.value || "")
        .split(/\r?\n/)
        .map((name) => name.trim())
        .filter(Boolean)
        .forEach((name, index) => {
          const staff = staffPool.find((item) => normalizeScheduleStaffKey(item.name) === normalizeScheduleStaffKey(name) || normalizeScheduleStaffKey(item.staff_key) === normalizeScheduleStaffKey(name));
          rows.push({
            week_id: weekId,
            shift_date: shiftDate,
            branch,
            staff_key: staff?.staff_key || normalizeScheduleStaffKey(name),
            staff_name: staff?.name || name,
            job_role: staff?.job_role || "server",
            sort_order: index,
            note: getScheduleShiftNote(getScheduleCellKey(branch, shiftDate), staff?.name || name) || null
          });
        });
    });
    return rows;
  }

  function collectScheduleNamesByCellFromBoard() {
    const map = new Map();
    refs.scheduleBoard.querySelectorAll("[data-schedule-cell]").forEach((textarea) => {
      map.set(String(textarea.dataset.scheduleCell || ""), getCurrentNames(textarea));
    });
    return map;
  }

  function drawRoundRect(ctx, x, y, width, height, radius) {
    const safeRadius = Math.min(radius, width / 2, height / 2);
    ctx.beginPath();
    ctx.moveTo(x + safeRadius, y);
    ctx.lineTo(x + width - safeRadius, y);
    ctx.quadraticCurveTo(x + width, y, x + width, y + safeRadius);
    ctx.lineTo(x + width, y + height - safeRadius);
    ctx.quadraticCurveTo(x + width, y + height, x + width - safeRadius, y + height);
    ctx.lineTo(x + safeRadius, y + height);
    ctx.quadraticCurveTo(x, y + height, x, y + height - safeRadius);
    ctx.lineTo(x, y + safeRadius);
    ctx.quadraticCurveTo(x, y, x + safeRadius, y);
    ctx.closePath();
  }

  function fillRoundRect(ctx, x, y, width, height, radius, fillStyle) {
    drawRoundRect(ctx, x, y, width, height, radius);
    ctx.fillStyle = fillStyle;
    ctx.fill();
  }

  function strokeRoundRect(ctx, x, y, width, height, radius, strokeStyle, lineWidth = 1) {
    drawRoundRect(ctx, x, y, width, height, radius);
    ctx.strokeStyle = strokeStyle;
    ctx.lineWidth = lineWidth;
    ctx.stroke();
  }

  function drawFittedText(ctx, text, x, y, maxWidth, options = {}) {
    const {
      size = 24,
      minSize = 13,
      weight = 800,
      color = "#2f2118",
      align = "center",
      baseline = "middle",
      ellipsis = false
    } = options;
    let fittedText = String(text);
    let fontSize = size;
    ctx.textAlign = align;
    ctx.textBaseline = baseline;
    ctx.fillStyle = color;
    do {
      ctx.font = `${weight} ${fontSize}px "Malgun Gothic", "Apple SD Gothic Neo", Arial, sans-serif`;
      if (ctx.measureText(fittedText).width <= maxWidth || fontSize <= minSize) break;
      fontSize -= 1;
    } while (fontSize > minSize);
    if (ellipsis && ctx.measureText(fittedText).width > maxWidth) {
      while (fittedText && ctx.measureText(`${fittedText}...`).width > maxWidth) {
        fittedText = fittedText.slice(0, -1);
      }
      fittedText = fittedText ? `${fittedText}...` : "";
    }
    ctx.fillText(fittedText, x, y);
  }

  function drawScheduleClipboardEntry(ctx, entry, x, y, maxWidth, color) {
    const fontFamily = '"Malgun Gothic", "Apple SD Gothic Neo", Arial, sans-serif';
    const nameSize = 24;
    const noteSize = 24;
    const noteText = entry.note ? ` - ${entry.note}` : "";

    if (!noteText) {
      drawFittedText(ctx, entry.name, x, y, maxWidth, {
        size: nameSize,
        minSize: nameSize,
        weight: 900,
        color,
        ellipsis: true
      });
      return;
    }

    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    ctx.font = `900 ${nameSize}px ${fontFamily}`;
    const nameWidth = ctx.measureText(entry.name).width;
    if (nameWidth > maxWidth) {
      drawFittedText(ctx, entry.name, x, y, maxWidth, {
        size: nameSize,
        minSize: nameSize,
        weight: 900,
        color,
        ellipsis: true
      });
      return;
    }

    const availableNoteWidth = maxWidth - nameWidth;
    ctx.font = `900 ${noteSize}px ${fontFamily}`;
    let fittedNote = noteText;
    if (ctx.measureText(fittedNote).width > availableNoteWidth) {
      let noteBody = noteText;
      while (noteBody && ctx.measureText(`${noteBody}...`).width > availableNoteWidth) {
        noteBody = noteBody.slice(0, -1);
      }
      fittedNote = noteBody ? `${noteBody}...` : "";
    }

    const noteWidth = fittedNote ? ctx.measureText(fittedNote).width : 0;
    const totalWidth = nameWidth + noteWidth;
    const startX = x - totalWidth / 2;
    ctx.fillStyle = color;
    ctx.font = `900 ${nameSize}px ${fontFamily}`;
    ctx.fillText(entry.name, startX, y);
    if (fittedNote) {
      ctx.font = `900 ${noteSize}px ${fontFamily}`;
      ctx.fillText(fittedNote, startX + nameWidth, y);
    }
  }

  function buildScheduleClipboardCanvas() {
    const dates = getScheduleWeekDates();
    const namesByCell = collectScheduleNamesByCellFromBoard();
    const branchWidth = 164;
    const dayWidth = 190;
    const margin = 44;
    const titleHeight = 96;
    const headerHeight = 62;
    const rowGap = 12;
    const entryLineHeight = 31;
    const entryGap = 8;
    const entriesByCell = new Map();
    SCHEDULE_BRANCHES.forEach((branch) => {
      dates.forEach((date) => {
        const cellKey = getScheduleCellKey(branch.key, formatInputDate(date));
        entriesByCell.set(cellKey, (namesByCell.get(cellKey) || [])
          .map((name) => ({ name, note: getScheduleShiftNote(cellKey, name) })));
      });
    });
    const maxCellContentHeight = Math.max(
      0,
      ...Array.from(entriesByCell.values()).map((entries) => (
        entries.length * entryLineHeight +
        Math.max(0, entries.length - 1) * entryGap
      ))
    );
    const rowHeight = Math.max(150, maxCellContentHeight + 36);
    const width = margin * 2 + branchWidth + dayWidth * dates.length;
    const height = margin * 2 + titleHeight + headerHeight + SCHEDULE_BRANCHES.length * rowHeight + (SCHEDULE_BRANCHES.length - 1) * rowGap + 22;
    const canvas = document.createElement("canvas");
    const scale = Math.min(Math.max(window.devicePixelRatio || 1, 1), 2);
    canvas.width = Math.round(width * scale);
    canvas.height = Math.round(height * scale);
    canvas.style.width = `${width}px`;
    canvas.style.height = `${height}px`;

    const ctx = canvas.getContext("2d");
    ctx.scale(scale, scale);
    ctx.fillStyle = "#fbf4ea";
    ctx.fillRect(0, 0, width, height);

    fillRoundRect(ctx, margin - 14, margin - 14, width - (margin - 14) * 2, height - (margin - 14) * 2, 28, "#fffaf3");
    strokeRoundRect(ctx, margin - 14, margin - 14, width - (margin - 14) * 2, height - (margin - 14) * 2, 28, "rgba(113, 88, 60, 0.18)", 2);

    const weekTitle = dates.length
      ? `${formatScheduleDayLabel(dates[0])} - ${formatScheduleDayLabel(dates[6])}`
      : "주간 스케줄";
    drawFittedText(ctx, "EHWA 스케줄", margin, margin + 16, width - margin * 2, {
      size: 36,
      minSize: 24,
      weight: 900,
      align: "left",
      baseline: "top",
      color: "#2b1b15"
    });
    drawFittedText(ctx, weekTitle, margin, margin + 60, width - margin * 2, {
      size: 24,
      minSize: 16,
      weight: 900,
      align: "left",
      baseline: "top",
      color: "#7b1f2f"
    });

    const tableX = margin;
    const headerY = margin + titleHeight;
    fillRoundRect(ctx, tableX, headerY, branchWidth, headerHeight, 16, "#f3e6d5");
    drawFittedText(ctx, "Branch", tableX + branchWidth / 2, headerY + headerHeight / 2, branchWidth - 24, {
      size: 20,
      weight: 900,
      color: "#6c4e3a"
    });

    dates.forEach((date, index) => {
      const x = tableX + branchWidth + index * dayWidth;
      fillRoundRect(ctx, x + 4, headerY, dayWidth - 8, headerHeight, 16, "#f3e6d5");
      const compactDay = formatScheduleDayCompactLabel(date);
      drawFittedText(ctx, compactDay.weekday, x + dayWidth / 2, headerY + 24, dayWidth - 24, {
        size: 23,
        minSize: 18,
        weight: 950,
        color: "#2f2118"
      });
      drawFittedText(ctx, `${date.getMonth() + 1}/${date.getDate()}`, x + dayWidth / 2, headerY + 47, dayWidth - 24, {
        size: 14,
        minSize: 12,
        weight: 850,
        color: "#6c5b52"
      });
    });

    SCHEDULE_BRANCHES.forEach((branch, branchIndex) => {
      const y = headerY + headerHeight + rowGap + branchIndex * (rowHeight + rowGap);
      fillRoundRect(ctx, tableX, y, branchWidth, rowHeight, 18, branch.bg);
      strokeRoundRect(ctx, tableX, y, branchWidth, rowHeight, 18, branch.border, 2);
      drawFittedText(ctx, branch.label, tableX + branchWidth / 2, y + rowHeight / 2, branchWidth - 22, {
        size: 25,
        weight: 900,
        color: branch.color
      });

      dates.forEach((date, index) => {
        const x = tableX + branchWidth + index * dayWidth;
        const cellKey = getScheduleCellKey(branch.key, formatInputDate(date));
        const names = namesByCell.get(cellKey) || [];
        fillRoundRect(ctx, x + 4, y, dayWidth - 8, rowHeight, 18, branch.bg);
        strokeRoundRect(ctx, x + 4, y, dayWidth - 8, rowHeight, 18, branch.border, 2);

        if (!names.length) {
          drawFittedText(ctx, "-", x + dayWidth / 2, y + rowHeight / 2, dayWidth - 30, {
            size: 22,
            weight: 800,
            color: "rgba(47, 33, 24, 0.42)"
          });
          return;
        }

        const entries = entriesByCell.get(cellKey) || [];
        const contentHeight = entries.length * entryLineHeight +
          Math.max(0, entries.length - 1) * entryGap;
        let entryY = y + (rowHeight - contentHeight) / 2;
        entries.forEach((entry, entryIndex) => {
          drawScheduleClipboardEntry(ctx, entry, x + dayWidth / 2, entryY + entryLineHeight / 2, dayWidth - 32, branch.color);
          entryY += entryLineHeight;
          if (entryIndex < entries.length - 1) entryY += entryGap;
        });
      });
    });

    return canvas;
  }

  function canvasToBlob(canvas) {
    return new Promise((resolve) => {
      canvas.toBlob((blob) => resolve(blob), "image/png");
    });
  }

  function downloadScheduleCanvas(canvas) {
    const link = document.createElement("a");
    link.download = `ehwa-schedule-${state.scheduleWeekStart || "week"}.png`;
    link.href = canvas.toDataURL("image/png");
    link.click();
  }

  async function copyScheduleImageToClipboard() {
    const hasBoard = Boolean(refs.scheduleBoard.querySelector("[data-schedule-cell]"));
    if (!hasBoard) {
      setScheduleStatus("복사할 스케줄 표가 없습니다.", "error");
      return;
    }

    setScheduleStatus("스케줄 이미지를 만드는 중...");
    const canvas = buildScheduleClipboardCanvas();
    const blob = await canvasToBlob(canvas);
    if (!blob) {
      setScheduleStatus("이미지 생성에 실패했습니다.", "error");
      return;
    }

    try {
      if (!navigator.clipboard?.write || typeof ClipboardItem === "undefined") {
        downloadScheduleCanvas(canvas);
        setScheduleStatus("이 브라우저는 이미지 클립보드를 지원하지 않아 PNG로 저장했습니다.", "success");
        return;
      }

      await navigator.clipboard.write([new ClipboardItem({ [blob.type]: blob })]);
      setScheduleStatus("스케줄 이미지를 클립보드에 복사했습니다.", "success");
    } catch (error) {
      console.warn("Schedule clipboard copy failed", error);
      downloadScheduleCanvas(canvas);
      setScheduleStatus("클립보드 복사가 막혀 PNG로 저장했습니다.", "error");
    }
  }

  function findSameDayDoubleBookings() {
    const context = getBoardAssignments();
    const conflicts = [];
    context.byStaff.forEach((assignments) => {
      const byDate = new Map();
      assignments.forEach((item) => {
        const rows = byDate.get(item.isoDate) || [];
        rows.push(item);
        byDate.set(item.isoDate, rows);
      });
      byDate.forEach((rows, isoDate) => {
        const branches = new Set(rows.map((item) => item.branch));
        if (branches.size > 1) {
          conflicts.push(`${rows[0].name} ${isoDate}`);
        }
      });
    });
    return conflicts;
  }

  function getCurrentNames(textarea) {
    return String(textarea.value || "")
      .split(/\r?\n/)
      .map((name) => name.trim())
      .filter(Boolean);
  }

  function selectScheduleStaff(staff, allowToggle = true) {
    if (!staff) return;
    const selectedCellKey = state.scheduleSelectedCellKey;
    if (selectedCellKey && getScheduleTextarea(selectedCellKey)) {
      assignScheduleStaffToCell(staff, selectedCellKey, {
        keepStaffSelected: false,
        keepCellSelected: true
      });
      return;
    }
    state.scheduleSelectedCellKey = "";
    const staffKey = normalizeScheduleStaffKey(staff.staff_key || staff.name);
    state.scheduleSelectedStaffKey = allowToggle && state.scheduleSelectedStaffKey === staffKey ? "" : staffKey;
    renderScheduleBoard();
  }

  function getScheduleTextarea(cellKey) {
    return Array.from(refs.scheduleBoard.querySelectorAll("[data-schedule-cell]"))
      .find((textarea) => textarea.dataset.scheduleCell === cellKey) || null;
  }

  function assignScheduleStaffToCell(staff, cellKey, options = {}) {
    const { keepStaffSelected = true, keepCellSelected = false } = options;
    const [branch, isoDate] = String(cellKey || "").split("|");
    const textarea = getScheduleTextarea(cellKey);
    if (!staff || !branch || !isoDate || !textarea) return;

    const names = getCurrentNames(textarea);
    const staffKeys = new Set([
      normalizeScheduleStaffKey(staff.staff_key || staff.name),
      normalizeScheduleStaffKey(staff.name)
    ]);
    const isAlreadyAssigned = names.some((name) => staffKeys.has(normalizeScheduleStaffKey(name)));
    if (isAlreadyAssigned) {
      textarea.value = names
        .filter((name) => !staffKeys.has(normalizeScheduleStaffKey(name)))
        .join("\n");
      names
        .filter((name) => staffKeys.has(normalizeScheduleStaffKey(name)))
        .forEach((name) => removeScheduleShiftNote(cellKey, name));
      state.scheduleSelectedCellKey = keepCellSelected ? cellKey : "";
      state.scheduleSelectedStaffKey = keepStaffSelected
        ? normalizeScheduleStaffKey(staff.staff_key || staff.name)
        : "";
      renderScheduleBoard();
      setScheduleStatus(`${staff.name} · ${formatScheduleDayLabel(toSafeDate(isoDate))} ${formatBranchLabel(branch)} 배정을 삭제했습니다.`, "success");
      return;
    }

    const dropStatus = getScheduleDropStatus(staff, branch, isoDate, names, getBoardAssignments());
    if (!dropStatus.allowed) {
      if (dropStatus.type === "unavailable") {
        const date = toSafeDate(isoDate);
        const confirmed = window.confirm(
          `${staff.name}님은 ${formatScheduleDayLabel(date)}에 ${dropStatus.label}로 등록되어 있습니다.\n그래도 직접 배정할까요?`
        );
        if (!confirmed) return;
      } else {
        renderScheduleBoard();
        setScheduleStatus(`${staff.name}: ${dropStatus.label}`, "error");
        return;
      }
    }

    textarea.value = [...names, staff.name].join("\n");
    state.scheduleSelectedCellKey = keepCellSelected ? cellKey : "";
    state.scheduleSelectedStaffKey = keepStaffSelected
      ? normalizeScheduleStaffKey(staff.staff_key || staff.name)
      : "";
    renderScheduleBoard();
    setScheduleStatus(`${staff.name} · ${formatScheduleDayLabel(toSafeDate(isoDate))} ${formatBranchLabel(branch)} 배정 완료`, "success");
  }

  function selectScheduleCell(cellKey) {
    if (!getScheduleTextarea(cellKey)) return;
    state.scheduleSelectedCellKey = state.scheduleSelectedCellKey === cellKey ? "" : cellKey;
    state.scheduleSelectedStaffKey = "";
    renderScheduleBoard();
  }

  function removeScheduleStaffFromCell(cellKey, name) {
    const textarea = getScheduleTextarea(cellKey);
    if (!textarea) return;
    const nameKey = normalizeScheduleStaffKey(name);
    const nextNames = getCurrentNames(textarea).filter((item) => normalizeScheduleStaffKey(item) !== nameKey);
    textarea.value = nextNames.join("\n");
    removeScheduleShiftNote(cellKey, name);
    renderScheduleBoard();
    setScheduleStatus(`${name} 배정을 삭제했습니다.`, "");
  }

  function isScheduleStaffAssignedToCell(staff, cellKey) {
    const textarea = getScheduleTextarea(cellKey);
    if (!staff || !textarea) return false;
    const staffKeys = new Set([
      normalizeScheduleStaffKey(staff.staff_key || staff.name),
      normalizeScheduleStaffKey(staff.name)
    ]);
    return getCurrentNames(textarea).some((name) => staffKeys.has(normalizeScheduleStaffKey(name)));
  }

  function openScheduleNoteModal(cellKey, name) {
    const [branch, isoDate] = String(cellKey || "").split("|");
    const date = toSafeDate(isoDate);
    if (!branch || !date || !name) return;
    state.scheduleNoteTarget = { cellKey, name };
    refs.scheduleNoteMeta.textContent = `${formatScheduleDayLabel(date)} · ${formatBranchLabel(branch)} · ${name}`;
    refs.scheduleNoteInput.value = getScheduleShiftNote(cellKey, name);
    refs.scheduleNoteModal.setAttribute("aria-hidden", "false");
    refs.scheduleNoteModal.classList.add("is-open");
    window.setTimeout(() => {
      refs.scheduleNoteInput.focus();
      refs.scheduleNoteInput.select();
    }, 0);
  }

  function closeScheduleNoteModal() {
    state.scheduleNoteTarget = null;
    refs.scheduleNoteModal.setAttribute("aria-hidden", "true");
    refs.scheduleNoteModal.classList.remove("is-open");
    refs.scheduleNoteForm.reset();
  }

  function saveScheduleNote(event) {
    event.preventDefault();
    const target = state.scheduleNoteTarget;
    if (!target) return;
    setScheduleShiftNote(target.cellKey, target.name, refs.scheduleNoteInput.value);
    renderScheduleBoard();
    closeScheduleNoteModal();
    setScheduleStatus("근무 메모를 저장했습니다. 확정하면 함께 저장됩니다.", "success");
  }

  function clearScheduleNoteLongPress() {
    window.clearTimeout(state.scheduleNotePressTimer);
    state.scheduleNotePressTimer = null;
    state.scheduleNotePressStart = null;
  }

  function startScheduleNoteLongPress(cellKey, name, event) {
    clearScheduleNoteLongPress();
    state.scheduleNotePressStart = { x: event.clientX, y: event.clientY };
    state.scheduleNotePressTimer = window.setTimeout(() => {
      state.scheduleNoteSuppressClickUntil = Date.now() + 450;
      openScheduleNoteModal(cellKey, name);
      clearScheduleNoteLongPress();
    }, 460);
  }

  function cancelScheduleNoteLongPressOnMove(event) {
    if (!state.scheduleNotePressStart) return;
    const distance = Math.hypot(
      event.clientX - state.scheduleNotePressStart.x,
      event.clientY - state.scheduleNotePressStart.y
    );
    if (distance > 10) clearScheduleNoteLongPress();
  }


  function getStaffIdentity(name, staffPool = getScheduleStaffPool()) {
    const normalized = normalizeScheduleStaffKey(name);
    const staff = staffPool.find((item) => normalizeScheduleStaffKey(item.name) === normalized || normalizeScheduleStaffKey(item.staff_key) === normalized);
    return staff ? normalizeScheduleStaffKey(staff.staff_key || staff.name) : normalized;
  }

  function getBoardAssignments() {
    const staffPool = getScheduleStaffPool();
    const byStaff = new Map();
    const byDate = new Map();
    refs.scheduleBoard.querySelectorAll("[data-schedule-cell]").forEach((textarea) => {
      const [branch, isoDate] = String(textarea.dataset.scheduleCell || "").split("|");
      if (!branch || !isoDate) return;
      getCurrentNames(textarea).forEach((name) => {
        const staffId = getStaffIdentity(name, staffPool);
        const staffRows = byStaff.get(staffId) || [];
        staffRows.push({ branch, isoDate, name });
        byStaff.set(staffId, staffRows);

        const dateSet = byDate.get(isoDate) || new Set();
        dateSet.add(staffId);
        byDate.set(isoDate, dateSet);
      });
    });
    return { byStaff, byDate };
  }

  function getTargetCountForCell(cellKey, date) {
    const input = Array.from(refs.scheduleBoard.querySelectorAll("[data-schedule-target]"))
      .find((item) => item.dataset.scheduleTarget === cellKey);
    const value = Number.parseInt(input?.value || "", 10);
    return Number.isFinite(value) ? Math.max(0, value) : getDefaultServerCount(date);
  }

  function getScheduleShortfalls() {
    const shortfalls = [];
    refs.scheduleBoard.querySelectorAll("[data-schedule-cell]").forEach((textarea) => {
      const [branch, isoDate] = String(textarea.dataset.scheduleCell || "").split("|");
      const date = toSafeDate(isoDate);
      if (!branch || !date) return;
      const target = getTargetCountForCell(textarea.dataset.scheduleCell, date);
      const missing = Math.max(0, target - getCurrentNames(textarea).length);
      if (missing) shortfalls.push({ branch, date, missing });
    });
    return shortfalls;
  }

  function seededShuffle(items = []) {
    return items
      .map((item) => ({ item, roll: Math.random() }))
      .sort((a, b) => a.roll - b.roll)
      .map(({ item }) => item);
  }

  function scoreScheduleCandidate(staff, branch, isoDate, context) {
    const staffId = normalizeScheduleStaffKey(staff.staff_key || staff.name);
    const date = toSafeDate(isoDate);
    const dayState = getScheduleStaffDateState(staff, isoDate);
    const currentDays = new Set((context.byStaff.get(staffId) || []).map((item) => item.isoDate));
    let score = Math.random() * 0.2;

    if (currentDays.size === 0) score += 80;
    else if (currentDays.size === 1) score += 60;
    else score += Math.max(0, 24 - currentDays.size * 4);

    if (dayState?.type === "preferred") score += dayState.source === "explicit" ? 32 : 24;
    if (normalizeBranchScope(staff.preferred_branch) === branch) score += 40;

    const workStyle = staff.work_style || "";
    const hasAdjacentDay = Array.from(currentDays).some((dateValue) => {
      const assignedDate = toSafeDate(dateValue);
      if (!assignedDate || !date) return false;
      return Math.abs((assignedDate.getTime() - date.getTime()) / 86400000) === 1;
    });
    const hasGapDay = Array.from(currentDays).every((dateValue) => {
      const assignedDate = toSafeDate(dateValue);
      if (!assignedDate || !date) return true;
      return Math.abs((assignedDate.getTime() - date.getTime()) / 86400000) > 1;
    });

    if (workStyle.includes("몰") || workStyle.includes("cluster") || workStyle.includes("together")) {
      score += hasAdjacentDay ? 12 : 0;
    }
    if (workStyle.includes("띄") || workStyle.includes("spread") || workStyle.includes("space")) {
      score += hasGapDay ? 12 : -8;
    }

    if (workStyle.includes("\uBAB0")) {
      score += hasAdjacentDay ? 12 : 0;
    }
    if (workStyle.includes("\uB760")) {
      score += hasGapDay ? 12 : -8;
    }

    return score;
  }

  function getScheduleBranchPreferenceTier(staff, branch) {
    const preferredBranch = normalizeBranchScope(staff?.preferred_branch);
    if (!preferredBranch || preferredBranch === "both") return 1;
    return preferredBranch === branch ? 2 : 0;
  }

  function getCandidatesForCell(branch, isoDate, existingNames = [], context = getBoardAssignments()) {
    const existingKeys = new Set(existingNames.map(normalizeScheduleStaffKey));
    const pool = getScheduleStaffPool();
    const alreadyWorkingThisDate = context.byDate.get(isoDate) || new Set();

    return seededShuffle(pool)
      .map((staff) => {
        const availability = getAvailabilityForStaff(staff, isoDate);
        const dayState = getScheduleStaffDateState(staff, isoDate);
        const staffId = normalizeScheduleStaffKey(staff.staff_key || staff.name);
        const currentShiftDays = new Set((context.byStaff.get(staffId) || []).map((item) => item.isoDate)).size;
        const branchPreferenceTier = getScheduleBranchPreferenceTier(staff, branch);
        return {
          ...staff,
          availability,
          dayState,
          staffId,
          currentShiftDays,
          isFixedPreferredWeekday: dayState?.type === "preferred" && dayState.source === "fixed",
          branchPreferenceTier,
          isPreferredBranchMatch: branchPreferenceTier === 2,
          isNonPreferredBranch: branchPreferenceTier === 0,
          score: scoreScheduleCandidate(staff, branch, isoDate, context)
        };
      })
      .filter((staff) => branchMatchesStaff(staff, branch))
      .filter((staff) => !existingKeys.has(normalizeScheduleStaffKey(staff.name)) && !existingKeys.has(normalizeScheduleStaffKey(staff.staff_key)))
      .filter((staff) => !alreadyWorkingThisDate.has(staff.staffId))
      .filter((staff) => !isStaffUnavailableOnDate(staff, isoDate))
      .filter((staff) => {
        const maxWeeklyShifts = normalizeMaxWeeklyShifts(staff.max_weekly_shifts);
        if (!maxWeeklyShifts) return true;
        const currentDays = new Set((context.byStaff.get(staff.staffId) || []).map((item) => item.isoDate));
        // This is a ceiling only; ranking below still favours the lowest assigned-day count.
        return currentDays.size < maxWeeklyShifts;
      })
      .sort((a, b) => (
        Number(a.isNonPreferredBranch) - Number(b.isNonPreferredBranch) ||
        a.currentShiftDays - b.currentShiftDays ||
        Number(b.isFixedPreferredWeekday) - Number(a.isFixedPreferredWeekday) ||
        Number(b.isPreferredBranchMatch) - Number(a.isPreferredBranchMatch) ||
        b.score - a.score
      ));
  }

  function autoFillSchedule() {
    const pool = getScheduleStaffPool();
    if (!pool.length) {
      setScheduleStatus("서버 목록이 없어서 자동배정을 할 수 없습니다.", "error");
      return;
    }

    let added = 0;
    let context = getBoardAssignments();
    refs.scheduleBoard.querySelectorAll("[data-schedule-cell]").forEach((textarea) => {
      const [branch, isoDate] = String(textarea.dataset.scheduleCell || "").split("|");
      const date = toSafeDate(isoDate);
      if (!branch || !isoDate || !date) return;

      const names = getCurrentNames(textarea);
      const target = getTargetCountForCell(textarea.dataset.scheduleCell, date);
      const needed = Math.max(0, target - names.length);
      if (!needed) return;

      const candidates = getCandidatesForCell(branch, isoDate, names, context);
      const selected = candidates.slice(0, needed).map((staff) => staff.name);
      if (!selected.length) return;

      textarea.value = [...names, ...selected].join("\n");
      added += selected.length;
      context = getBoardAssignments();
    });

    renderScheduleBoard();
    setScheduleStatus(added ? `빈자리 ${added}개를 자동배정했습니다.` : "채울 수 있는 빈자리가 없습니다.", added ? "success" : "");
  }

  function autoFillScheduleV2() {
    const pool = getScheduleStaffPool();
    if (!pool.length) {
      setScheduleStatus("서버 목록이 없어서 자동배정을 할 수 없습니다.", "error");
      return;
    }

    const fillOpenSlots = ({ fixedPreferredOnly = false, context = getBoardAssignments() } = {}) => {
      let added = 0;
      let nextContext = context;

      refs.scheduleBoard.querySelectorAll("[data-schedule-cell]").forEach((textarea) => {
        const [branch, isoDate] = String(textarea.dataset.scheduleCell || "").split("|");
        const date = toSafeDate(isoDate);
        if (!branch || !isoDate || !date) return;

        const names = getCurrentNames(textarea);
        const target = getTargetCountForCell(textarea.dataset.scheduleCell, date);
        const needed = Math.max(0, target - names.length);
        if (!needed) return;

        const candidates = getCandidatesForCell(branch, isoDate, names, nextContext);
        const eligible = fixedPreferredOnly
          ? candidates.filter((staff) => staff.isFixedPreferredWeekday)
          : candidates;
        const selected = eligible.slice(0, needed).map((staff) => staff.name);
        if (!selected.length) return;

        textarea.value = [...names, ...selected].join("\n");
        added += selected.length;
        nextContext = getBoardAssignments();
      });

      return { added, context: nextContext };
    };

    // First reserve eligible open slots for fixed preferred weekdays.
    // The regular pass then balances all remaining shifts across the staff pool.
    const fixedPass = fillOpenSlots({ fixedPreferredOnly: true });
    const regularPass = fillOpenSlots({ context: fixedPass.context });
    const added = fixedPass.added + regularPass.added;

    const finalContext = getBoardAssignments();
    const shortfalls = getScheduleShortfalls();
    const underTwo = pool
      .filter((staff) => {
        const staffId = normalizeScheduleStaffKey(staff.staff_key || staff.name);
        const days = new Set((finalContext.byStaff.get(staffId) || []).map((item) => item.isoDate));
        return days.size > 0 && days.size < 2;
      })
      .map((staff) => staff.name);
    const baseMessage = added ? `빈자리 ${added}개를 자동배정했습니다.` : "필요 인원이 이미 모두 채워져 있습니다.";
    const fixedSuffix = fixedPass.added ? ` 고정 희망 ${fixedPass.added}개를 우선 반영했습니다.` : "";
    const suffix = underTwo.length ? ` 2일 미만: ${underTwo.slice(0, 5).join(", ")}` : "";
    const shortfallSuffix = shortfalls.length
      ? ` 미충족: ${shortfalls.slice(0, 3).map((item) => `${formatScheduleDayLabel(item.date)} ${formatBranchLabel(item.branch)} ${item.missing}명`).join(", ")}`
      : " 필요 인원을 모두 채웠습니다.";
    renderScheduleBoard();
    setScheduleStatus(`${baseMessage}${fixedSuffix}${suffix}${shortfallSuffix}`, shortfalls.length ? "error" : "success");
  }

  async function ensureScheduleWeek(access) {
    const existing = await access.client
      .from(access.weeks)
      .select("id,week_start,status,note")
      .eq("week_start", state.scheduleWeekStart)
      .maybeSingle();

    if (existing.error) throw existing.error;
    if (existing.data?.id) {
      const updated = await access.client
        .from(access.weeks)
        .update({ status: "published" })
        .eq("id", existing.data.id)
        .select("id,week_start,status,note")
        .single();
      if (updated.error) throw updated.error;
      return updated.data;
    }

    const inserted = await access.client
      .from(access.weeks)
      .insert({ week_start: state.scheduleWeekStart, status: "published" })
      .select("id,week_start,status,note")
      .single();
    if (inserted.error) throw inserted.error;
    return inserted.data;
  }

  async function saveScheduleWeek() {
    const access = getScheduleAccess();
    if (!access) {
      setScheduleStatus("REF 또는 관리자 로그인이 필요합니다.", "error");
      return;
    }

    state.scheduleWeekStart = getScheduleWeekStart();
    refs.scheduleWeekStart.value = state.scheduleWeekStart;
    const conflicts = findSameDayDoubleBookings();
    if (conflicts.length) {
      setScheduleStatus(`같은 날 두 지점 배정이 있습니다: ${conflicts.slice(0, 3).join(", ")}`, "error");
      return;
    }
    setScheduleStatus("스케줄을 저장하는 중...");

    try {
      const week = await ensureScheduleWeek(access);
      const deleteResult = await access.client
        .from(access.shifts)
        .delete()
        .eq("week_id", week.id);
      if (deleteResult.error) throw deleteResult.error;

      const rows = collectScheduleRows(week.id);
      if (rows.length) {
        const insertResult = await access.client
          .from(access.shifts)
          .insert(rows);
        if (insertResult.error) throw insertResult.error;
      }

      state.scheduleWeek = week;
      state.scheduleWeeks = [
        ...state.scheduleWeeks.filter((item) => item.week_start !== week.week_start),
        week
      ];
      state.scheduleShifts = rows;
      renderScheduleBoard();
      setScheduleStatus("스케줄을 확정했습니다.", "success");
    } catch (error) {
      window.ehwaReportError?.("schedule-save", error);
      setScheduleStatus(error.message || "스케줄 저장에 실패했습니다.", "error");
    }
  }

  async function resetScheduleWeek() {
    const access = getScheduleAccess();
    if (!access) {
      setScheduleStatus("REF 또는 관리자 로그인이 필요합니다.", "error");
      return;
    }

    state.scheduleWeekStart = getScheduleWeekStart();
    refs.scheduleWeekStart.value = state.scheduleWeekStart;
    const ok = window.confirm("해당 주간 스케줄을 초기화할까요? 저장된 서버 배정이 모두 지워집니다.");
    if (!ok) return;

    setScheduleStatus("주간 스케줄을 초기화하는 중...");

    try {
      if (state.scheduleWeek?.id) {
        const deleteResult = await access.client
          .from(access.shifts)
          .delete()
          .eq("week_id", state.scheduleWeek.id);
        if (deleteResult.error) throw deleteResult.error;

        const updateResult = await access.client
          .from(access.weeks)
          .update({ status: "draft" })
          .eq("id", state.scheduleWeek.id)
          .select("id,week_start,status,note")
          .single();
        if (updateResult.error) throw updateResult.error;

        state.scheduleWeek = updateResult.data;
        state.scheduleWeeks = [
          ...state.scheduleWeeks.filter((item) => item.week_start !== updateResult.data.week_start),
          updateResult.data
        ];
      }

      state.scheduleShifts = [];
      state.scheduleShiftNotes = new Map();
      refs.scheduleBoard.querySelectorAll("[data-schedule-cell]").forEach((textarea) => {
        textarea.value = "";
      });
      renderScheduleBoard();
      setScheduleStatus("해당 주간을 초기화했습니다.", "success");
    } catch (error) {
      window.ehwaReportError?.("schedule-save", error);
      setScheduleStatus(error.message || "주간 초기화에 실패했습니다.", "error");
    }
  }

  function setActiveTab(tabName) {
    if (!canAccessTab(tabName)) tabName = "reservations";
    if (state.activeTab === "schedule" && tabName !== "schedule") {
      // Do not let an in-flight background request overwrite an in-progress board.
      state.scheduleFetchToken += 1;
    }
    if (state.activeTab === "calendar" && tabName !== "calendar") {
      state.calendarFetchToken += 1;
    }
    const enteringReservations = tabName === "reservations" && state.activeTab !== tabName;
    state.activeTab = tabName;
    setStaffGroupOpen(false);
    document.querySelectorAll("[data-admin-tab]").forEach((button) => {
      button.classList.toggle("is-active", button.dataset.adminTab === tabName);
      button.setAttribute("aria-pressed", button.dataset.adminTab === tabName ? "true" : "false");
    });
    refs.staffGroupToggle.classList.toggle("is-active", !!refs.staffGroupOptions.querySelector(".is-active"));
    byId("statusAdminPanel").classList.toggle("is-active", tabName === "status");
    branchStatus.setActive(tabName === "status");
    byId("reservationsAdminPanel").classList.toggle("is-active", tabName === "reservations");
    byId("staffAdminPanel").classList.toggle("is-active", tabName === "staff");
    byId("calendarAdminPanel").classList.toggle("is-active", tabName === "calendar");
    byId("menuAdminPanel").classList.toggle("is-active", tabName === "menu");
    byId("scheduleAdminPanel").classList.toggle("is-active", tabName === "schedule");
    if (enteringReservations) void fetchReservations();
    if (tabName === "menu") void refreshMenuSession();
    if (tabName === "staff") void fetchEmployees();
    if (tabName === "calendar" && !state.calendarDataLoaded) void fetchStaffCalendarData();
    if (tabName === "schedule") {
      if (state.scheduleDataLoaded) void fetchScheduleCalendarEvents();
      else void fetchScheduleData();
    }
  }

  function bindEvents() {
    document.querySelectorAll("[data-admin-tab]").forEach((button) => {
      button.addEventListener("click", () => {
        setActiveTab(button.dataset.adminTab);
        if (refs.staffGroup.contains(button)) refs.staffGroupToggle.focus({ preventScroll: true });
      });
    });
    refs.staffGroupToggle.addEventListener("click", () => setStaffGroupOpen(refs.staffGroupOptions.hidden));
    const dismissStaffGroup = (event) => {
      if (!refs.staffGroupOptions.hidden && !refs.staffGroup.contains(event.target)) setStaffGroupOpen(false);
    };
    document.addEventListener("click", dismissStaffGroup);
    document.addEventListener("focusin", dismissStaffGroup);

    refs.kingAccessButton.addEventListener("click", () => openKingAccessModal());
    refs.kingAccessClose.addEventListener("click", closeKingAccessModal);
    refs.kingAccessModal.addEventListener("click", (event) => {
      if (event.target === refs.kingAccessModal) closeKingAccessModal();
    });
    refs.kingRefLoginForm.addEventListener("submit", (event) => void signInKingRef(event));
    refs.kingAdminLoginForm.addEventListener("submit", (event) => void signInKingAdmin(event));
    refs.kingAccessLogoutBtn.addEventListener("click", () => void signOutKingAccess());

    ReservationUI.onServiceDayChange((today, previous) => {
      if (state.reservationDate === previous) state.reservationDate = today;
      if (hasAdminAccess() || hasActiveRefSession()) renderReservations();
      else renderReservationDayChips();
    });
    refs.reservationDayChips.addEventListener("click", (event) => {
      const button = event.target.closest("[data-reservation-date]");
      if (!button) return;
      state.reservationTrash = false;
      state.reservationDate = button.dataset.reservationDate;
      renderReservations();
    });
    refs.reservationBranchChips.addEventListener("click", (event) => {
      const button = event.target.closest("[data-reservation-branch]");
      if (!button) return;
      state.trashLimit = TRASH_PAGE_SIZE;
      state.reservationBranch = button.dataset.reservationBranch;
      renderReservations();
    });
    byId("reservationCreateBtn").addEventListener("click", () => {
      if (!requireReservationAdmin() || state.reservationSaving) return;
      const today = ReservationUI.businessDate();
      openReservationEditor({
        branchKey: state.reservationBranch === "all" ? "" : state.reservationBranch,
        date: state.reservationDate === "all" || state.reservationDate < today ? today : state.reservationDate,
        time: "6:00 PM"
      }, createPhoneReservation);
    });
    refs.reservationRefreshBtn.addEventListener("click", () => void fetchReservations());
    refs.reservationUnansweredBtn.addEventListener("click", () => {
      state.reservationUnanswered = !state.reservationUnanswered;
      renderReservations();
    });
    refs.reservationTrashBtn.addEventListener("click", () => {
      if (!requireReservationAdmin()) return;
      state.reservationUnanswered = false;
      state.reservationTrash = !state.reservationTrash;
      state.trashLimit = TRASH_PAGE_SIZE;
      renderReservations();
      if (state.reservationTrash) void fetchReservations();
    });
    for (const dialog of [refs.reservationRemoveDialog, refs.reservationEditor]) {
      dialog.addEventListener("cancel", (event) => {
        if (state.reservationSaving) event.preventDefault();
      });
      dialog.addEventListener("close", () => {
        state.reservationDialogItem = null;
        if (state.resumeReservationAlert) renderReservationAlert(true);
      });
    }
    refs.reservationRemoveCancel.addEventListener("click", () => refs.reservationRemoveDialog.close());
    refs.reservationRemoveConfirm.addEventListener("click", () => {
      void saveReservationStatus(state.reservationDialogItem, "remove", refs.reservationRemoveConfirm);
    });
    refs.reservationAlertsBtn.addEventListener("click", () => renderReservationAlert(true));
    refs.reservationList.addEventListener("click", handleReservationClick);
    refs.reservationAlertDetails.addEventListener("click", handleReservationClick);
    refs.reservationAlertLater.addEventListener("click", () => refs.reservationAlert.close());
    refs.reservationConfirmBtn.addEventListener("click", () => {
      void saveReservationStatus(state.reservationAlerts[0], "confirm", refs.reservationConfirmBtn);
    });
    byId("staffCalendarRefreshBtn").addEventListener("click", () => void fetchStaffCalendarData());
    refs.employeeAddBtn.addEventListener("click", openNewEmployeeEditor);
    refs.employeeRefreshBtn.addEventListener("click", () => void fetchEmployees());
    refs.employeeShowInactiveBtn.addEventListener("click", () => {
      state.employeeShowInactive = !state.employeeShowInactive;
      renderEmployees();
    });
    refs.accessRequestList.addEventListener("click", (event) => {
      const editButton = event.target.closest("[data-edit-access-request]");
      if (editButton) {
        openEmployeeEditorFromRequest(editButton.dataset.editAccessRequest);
        return;
      }
      const button = event.target.closest("[data-delete-access-request]");
      if (!button) return;
      void deleteAccessRequest(button.dataset.deleteAccessRequest);
    });
    refs.employeeList.addEventListener("click", (event) => {
      const button = event.target.closest("[data-edit-employee]");
      if (!button) return;
      openEmployeeEditor(button.dataset.editEmployee);
    });
    refs.staffCalendarStaffList.addEventListener("click", (event) => {
      const button = event.target.closest("[data-staff-calendar]");
      if (!button) return;
      const staff = getStaffCalendarByKey(button.dataset.staffCalendar);
      if (!staff) return;
      state.calendarSelectedStaffKey = normalizeScheduleStaffKey(staff.staff_key || staff.name);
      renderStaffCalendar();
    });
    refs.staffCalendarPrevBtn.addEventListener("click", () => {
      const cursor = state.calendarCursor instanceof Date ? state.calendarCursor : new Date();
      state.calendarCursor = new Date(cursor.getFullYear(), cursor.getMonth() - 1, 1);
      renderStaffCalendar();
    });
    refs.staffCalendarNextBtn.addEventListener("click", () => {
      const cursor = state.calendarCursor instanceof Date ? state.calendarCursor : new Date();
      state.calendarCursor = new Date(cursor.getFullYear(), cursor.getMonth() + 1, 1);
      renderStaffCalendar();
    });
    refs.staffCalendarGrid.addEventListener("click", (event) => {
      const button = event.target.closest("[data-staff-calendar-date]");
      if (!button) return;
      state.calendarSelectedDate = button.dataset.staffCalendarDate;
      renderStaffCalendar();
    });
    refs.employeeEditorClose.addEventListener("click", closeEmployeeEditor);
    refs.employeeEditorCancel.addEventListener("click", closeEmployeeEditor);
    refs.employeeEditorModal.addEventListener("click", (event) => {
      if (event.target === refs.employeeEditorModal) closeEmployeeEditor();
    });
    refs.employeeEditorForm.addEventListener("submit", (event) => void saveEmployeeEditor(event));
    refs.scheduleNoteClose.addEventListener("click", closeScheduleNoteModal);
    refs.scheduleNoteCancel.addEventListener("click", closeScheduleNoteModal);
    refs.scheduleNoteModal.addEventListener("click", (event) => {
      if (event.target === refs.scheduleNoteModal) closeScheduleNoteModal();
    });
    refs.scheduleNoteForm.addEventListener("submit", saveScheduleNote);
    refs.scheduleLoadBtn.addEventListener("click", () => void fetchScheduleData());
    refs.scheduleAutoFillBtn.addEventListener("click", autoFillScheduleV2);
    refs.scheduleDetailToggleBtn.addEventListener("click", () => {
      state.scheduleDetailsOpen = !state.scheduleDetailsOpen;
      renderScheduleBoard();
    });
    refs.scheduleCopyImageBtn.addEventListener("click", () => void copyScheduleImageToClipboard());
    refs.scheduleResetBtn.addEventListener("click", () => void resetScheduleWeek());
    refs.schedulePublishBtn.addEventListener("click", () => void saveScheduleWeek());
    refs.scheduleCalendarEventForm.addEventListener("submit", (event) => void saveScheduleCalendarEvent(event));
    refs.scheduleCalendarEventDate.addEventListener("change", () => {
      const date = toSafeDate(refs.scheduleCalendarEventDate.value);
      if (!date) return;
      state.scheduleMonthSelectedDate = formatInputDate(date);
      state.scheduleMonthCursor = startOfMonth(date);
      renderScheduleMonthCalendar();
    });
    refs.scheduleCalendarEventList.addEventListener("click", (event) => {
      const button = event.target.closest("[data-delete-schedule-calendar-event]");
      if (button) void deleteScheduleCalendarEvent(button.dataset.deleteScheduleCalendarEvent);
    });
    refs.scheduleStaffList.addEventListener("click", (event) => {
      const button = event.target.closest("[data-schedule-staff]");
      if (!button) return;
      if (Date.now() < state.scheduleNoteSuppressClickUntil) return;
      const staff = getScheduleStaffByKey(button.dataset.scheduleStaff);
      if (staff) selectScheduleStaff(staff);
    });
    refs.scheduleStaffList.addEventListener("pointerdown", (event) => {
      const button = event.target.closest("[data-schedule-staff]");
      const cellKey = state.scheduleSelectedCellKey;
      if (!button || !cellKey) return;
      const staff = getScheduleStaffByKey(button.dataset.scheduleStaff);
      if (!isScheduleStaffAssignedToCell(staff, cellKey)) return;
      startScheduleNoteLongPress(cellKey, staff.name, event);
    });
    refs.scheduleStaffList.addEventListener("pointermove", cancelScheduleNoteLongPressOnMove);
    ["pointerup", "pointercancel", "pointerleave"].forEach((eventName) => {
      refs.scheduleStaffList.addEventListener(eventName, clearScheduleNoteLongPress);
    });
    refs.scheduleStaffList.addEventListener("contextmenu", (event) => {
      if (state.scheduleSelectedCellKey && event.target.closest("[data-schedule-staff]")) event.preventDefault();
    });
    refs.scheduleBoard.addEventListener("click", (event) => {
      const removeButton = event.target.closest("[data-remove-schedule-assignment]");
      if (removeButton) {
        if (Date.now() < state.scheduleNoteSuppressClickUntil) return;
        if (!state.scheduleSelectedCellKey && !getSelectedScheduleStaff()) return;
        removeScheduleStaffFromCell(removeButton.dataset.removeScheduleAssignment, removeButton.dataset.scheduleName);
        return;
      }
      const cellButton = event.target.closest("[data-schedule-select-cell]");
      if (cellButton) {
        const staff = getSelectedScheduleStaff();
        if (staff) assignScheduleStaffToCell(staff, cellButton.dataset.scheduleSelectCell);
        else selectScheduleCell(cellButton.dataset.scheduleSelectCell);
        return;
      }
      const zone = event.target.closest("[data-schedule-dropzone]");
      if (!zone) return;
      const staff = getSelectedScheduleStaff();
      if (!staff) {
        selectScheduleCell(zone.dataset.scheduleDropzone);
        return;
      }
      assignScheduleStaffToCell(staff, zone.dataset.scheduleDropzone);
    });
    refs.scheduleBoard.addEventListener("pointerdown", (event) => {
      const assignment = event.target.closest("[data-schedule-note-cell]");
      if (!assignment) return;
      startScheduleNoteLongPress(assignment.dataset.scheduleNoteCell, assignment.dataset.scheduleName, event);
    });
    refs.scheduleBoard.addEventListener("pointermove", cancelScheduleNoteLongPressOnMove);
    ["pointerup", "pointercancel", "pointerleave"].forEach((eventName) => {
      refs.scheduleBoard.addEventListener(eventName, clearScheduleNoteLongPress);
    });
    refs.scheduleBoard.addEventListener("contextmenu", (event) => {
      if (event.target.closest("[data-schedule-note-cell]")) event.preventDefault();
    });
    refs.scheduleBoard.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      const zone = event.target.closest("[data-schedule-dropzone]");
      if (!zone) return;
      event.preventDefault();
      const staff = getSelectedScheduleStaff();
      if (!staff) {
        selectScheduleCell(zone.dataset.scheduleDropzone);
        return;
      }
      assignScheduleStaffToCell(staff, zone.dataset.scheduleDropzone);
    });
    refs.scheduleMonthPrevBtn.addEventListener("click", () => {
      const cursor = state.scheduleMonthCursor instanceof Date
        ? state.scheduleMonthCursor
        : toSafeDate(state.scheduleWeekStart) || new Date();
      state.scheduleMonthCursor = new Date(cursor.getFullYear(), cursor.getMonth() - 1, 1);
      renderScheduleMonthCalendar();
    });
    refs.scheduleMonthNextBtn.addEventListener("click", () => {
      const cursor = state.scheduleMonthCursor instanceof Date
        ? state.scheduleMonthCursor
        : toSafeDate(state.scheduleWeekStart) || new Date();
      state.scheduleMonthCursor = new Date(cursor.getFullYear(), cursor.getMonth() + 1, 1);
      renderScheduleMonthCalendar();
    });
    refs.scheduleMonthGrid.addEventListener("click", (event) => {
      const button = event.target.closest("[data-schedule-month-date]");
      if (!button) return;
      const date = toSafeDate(button.dataset.scheduleMonthDate);
      if (!date) return;
      refs.scheduleCalendarEventDate.value = formatInputDate(date);
      state.scheduleMonthSelectedDate = formatInputDate(date);
      const weekStart = startOfWeek(date);
      state.scheduleWeekStart = formatInputDate(weekStart);
      state.scheduleWeekWindowStart = formatInputDate(addWeeks(weekStart, -1));
      state.scheduleMonthCursor = startOfMonth(date);
      refs.scheduleWeekStart.value = state.scheduleWeekStart;
      renderScheduleWeekChips();
      void fetchScheduleData();
    });
    refs.scheduleWeekStart.addEventListener("change", () => {
      state.scheduleWeekStart = getScheduleWeekStart();
      state.scheduleMonthCursor = startOfMonth(toSafeDate(state.scheduleWeekStart) || new Date());
      refs.scheduleWeekStart.value = state.scheduleWeekStart;
      void fetchScheduleData();
    });
    refs.scheduleWeekPrevBtn.addEventListener("click", () => {
      const current = toSafeDate(state.scheduleWeekWindowStart) || startOfWeek(new Date());
      state.scheduleWeekWindowStart = formatInputDate(addWeeks(current, -3));
      const options = getScheduleWeekOptions();
      state.scheduleWeekStart = options[1]?.weekStart || options[0]?.weekStart || state.scheduleWeekStart;
      state.scheduleMonthCursor = startOfMonth(toSafeDate(state.scheduleWeekStart) || new Date());
      refs.scheduleWeekStart.value = state.scheduleWeekStart;
      renderScheduleWeekChips();
      if (state.activeTab === "schedule") void fetchScheduleData();
    });
    refs.scheduleWeekNextBtn.addEventListener("click", () => {
      const current = toSafeDate(state.scheduleWeekWindowStart) || startOfWeek(new Date());
      state.scheduleWeekWindowStart = formatInputDate(addWeeks(current, 3));
      const options = getScheduleWeekOptions();
      state.scheduleWeekStart = options[1]?.weekStart || options[0]?.weekStart || state.scheduleWeekStart;
      state.scheduleMonthCursor = startOfMonth(toSafeDate(state.scheduleWeekStart) || new Date());
      refs.scheduleWeekStart.value = state.scheduleWeekStart;
      renderScheduleWeekChips();
      if (state.activeTab === "schedule") void fetchScheduleData();
    });
    refs.scheduleWeekChips.addEventListener("click", (event) => {
      const button = event.target.closest("[data-schedule-week]");
      if (!button) return;
      state.scheduleWeekStart = button.dataset.scheduleWeek;
      state.scheduleMonthCursor = startOfMonth(toSafeDate(state.scheduleWeekStart) || new Date());
      refs.scheduleWeekStart.value = state.scheduleWeekStart;
      renderScheduleBoard();
      void fetchScheduleData();
    });

    refs.menuSignInBtn.addEventListener("click", () => void signInMenuAdmin());
    refs.menuAdminPassword.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        void signInMenuAdmin();
      }
    });
    const more = refs.menuWorkspace.querySelector(".menu-more");
    document.addEventListener("click", event => {
      if (!event.target.closest(".menu-more summary")) more.open = false;
    });
    refs.menuSignOutBtn.addEventListener("click", () => void signOutMenuAdmin());
    refs.menuRefreshBtn.addEventListener("click", () => void fetchMenuItems());
    refs.menuAddBtn.addEventListener("click", () => openMenuEditor());
    refs.menuSearchInput.addEventListener("input", (event) => {
      state.menuSearch = event.target.value;
      if (state.menuMode === "manage") renderOrderPanel();
      else renderComparisonPanel();
    });
    refs.menuCategoryFilter.addEventListener("change", (event) => {
      state.menuCategory = event.target.value;
      renderMenu();
    });
    byId("menuCompareFilter").addEventListener("change", renderMenu);
    byId("menuUniqueBtn").addEventListener("click", () => {
      state.menuUnique = !state.menuUnique;
      byId("menuCompareFilter").value = "all";
      renderMenu();
    });
    refs.menuBranchFilter.addEventListener("change", () => {
      state.menuBranch = refs.menuBranchFilter.value;
      setMenuStatus();
      renderMenu();
    });
    refs.menuModeTabs.addEventListener("click", (event) => {
      const button = event.target.closest("[data-menu-mode]");
      if (!button) return;
      state.menuMode = button.dataset.menuMode;
      setMenuStatus();
      renderMenu();
    });
    refs.menuCategoryChips.addEventListener("click", (event) => {
      const button = event.target.closest("[data-menu-category]");
      if (!button) return;
      state.menuCategory = button.dataset.menuCategory;
      renderMenu();
    });
    refs.menuList.addEventListener("click", (event) => {
      const editButton = event.target.closest("[data-menu-edit]");
      if (editButton) {
        const item = getMenuById(editButton.dataset.menuEdit);
        openMenuEditor(item, editButton.dataset.branch || state.menuBranch);
      }
      const create = event.target.closest("[data-menu-create]");
      if (create) {
        openMenuEditor(null, create.dataset.branch, getMenuById(create.dataset.menuCreate));
      }
    });
    byId("menuNewBranch").addEventListener("change", event => {
      state.menuEditor.branch = event.target.value;
      setMenuEditorBranch();
    });
    byId("menuEditFlavor").addEventListener("change", syncMenuOrderFields);
    refs.menuOrderChips.addEventListener("click", (event) => {
      const button = event.target.closest("[data-order-view]");
      if (!button) return;
      state.menuOrderView = button.dataset.orderView || "all";
      setMenuStatus();
      renderOrderPanel();
      refs.menuOrderChips.querySelector('[aria-pressed="true"]').scrollIntoView({ block: "nearest", inline: "nearest" });
      if (refs.menuOrderPanel.getBoundingClientRect().top < 0) {
        refs.menuOrderPanel.scrollIntoView({ block: "start" });
      }
    });
    byId("menuStartOrder").addEventListener("click", () => {
      state.menuSorting = true;
      state.menuSearch = refs.menuSearchInput.value = "";
      setMenuStatus();
      renderMenu();
      refs.menuOrderPanel.scrollIntoView({ block: "start" });
    });
    byId("menuCancelOrder").addEventListener("click", () => {
      state.menuSorting = false;
      setMenuStatus();
      renderMenu();
    });
    refs.menuOrderList.addEventListener("click", moveOrderRow);
    refs.menuCategoryOrderList.addEventListener("click", moveOrderRow);
    refs.menuCategoryOrderBtn.addEventListener("click", openCategoryOrderModal);
    refs.menuSaveCategoryOrderBtn.addEventListener("click", () => void saveCategoryOrder());
    refs.menuSaveMenuOrderBtn.addEventListener("click", () => void saveMenuOrder());

    byId("menuCopyDetails").addEventListener("click", () => {
      const { peer } = state.menuEditor;
      if (!peer) return;
      byId("menuEditPrice").value = peer.price ?? "";
      byId("menuEditDescription").value = peer.description ?? "";
      refreshEditorPreview();
      byId("menuEditorStatus").textContent = "가격과 설명을 가져왔습니다. 확인 후 저장하세요.";
    });
    refs.menuEditorForm.addEventListener("input", refreshEditorPreview);
    refs.menuEditorForm.addEventListener("keydown", event => {
      if (event.key !== "Enter" || !event.target.matches("[data-token-custom]")) return;
      event.preventDefault();
      event.target.closest("[data-token-group]").querySelector("[data-token-add]").click();
    });
    refs.menuEditorForm.addEventListener("click", (event) => {
      if (handleTokenPickerClick(event)) refreshEditorPreview();
    });
    refs.menuEditorForm.addEventListener("submit", (event) => void saveMenuEditor(event));
    refs.menuDeleteBtn.addEventListener("click", () => void deleteMenuItem());
    refs.menuEditorClose.addEventListener("click", closeMenuEditor);
    refs.menuEditorCancel.addEventListener("click", closeMenuEditor);
    refs.menuEditorModal.addEventListener("click", (event) => {
      if (event.target === refs.menuEditorModal) closeMenuEditor();
    });
    refs.menuCategoryOrderClose.addEventListener("click", closeCategoryOrderModal);
    refs.menuCategoryOrderCancel.addEventListener("click", closeCategoryOrderModal);
    refs.menuCategoryOrderModal.addEventListener("click", (event) => {
      if (event.target === refs.menuCategoryOrderModal) closeCategoryOrderModal();
    });

    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && !refs.staffGroupOptions.hidden) {
        setStaffGroupOpen(false);
        refs.staffGroupToggle.focus({ preventScroll: true });
      }
      if (event.key === "Escape" && refs.kingAccessModal.classList.contains("is-open")) {
        closeKingAccessModal();
      }
      if (event.key === "Escape" && refs.menuEditorModal.classList.contains("is-open")) {
        closeMenuEditor();
      }
      if (event.key === "Escape" && refs.menuCategoryOrderModal.classList.contains("is-open")) {
        closeCategoryOrderModal();
      }
    });
  }

  function bootstrap() {
    cacheRefs();
    restoreRefSession();
    refs.todayHeading.textContent = new Intl.DateTimeFormat("ko-KR", {
      weekday: "long",
      month: "long",
      day: "numeric",
      year: "numeric"
    }).format(new Date());
    state.scheduleWeekStart = formatInputDate(addWeeks(startOfWeek(new Date()), 1));
    state.scheduleWeekWindowStart = formatInputDate(startOfWeek(new Date()));
    state.scheduleMonthSelectedDate = formatInputDate(new Date());
    state.scheduleMonthCursor = startOfMonth(toSafeDate(state.scheduleWeekStart) || new Date());
    state.scheduleStaff = FALLBACK_SERVER_REFS.map(normalizeStaffRef).filter(Boolean);
    state.scheduleUsingFallbackStaff = false;
    refs.scheduleWeekStart.value = state.scheduleWeekStart;
    refs.scheduleCalendarEventDate.value = formatInputDate(new Date());
    bindEvents();
    renderReservationDayChips();
    renderReservationBranchChips();
    renderReservationMetrics([]);
    renderEmployees();
    renderScheduleBoard();
    updateMenuAuthView();
    updateAccessNavigation();
    setActiveTab("reservations");
    if (window.location.hash === "#login") openKingAccessModal(true);
    if (supabaseClient) {
      supabaseClient.auth.onAuthStateChange((_event, session) => {
        state.menuSession = session;
        updateMenuAuthView();
        clearUnavailableAccessData();
        updateAccessNavigation();
      });
      void refreshMenuSession();
    } else {
      setMenuAuthStatus("Supabase 클라이언트를 불러오지 못했습니다.", "error");
    }
    void fetchReservations();
  }

  bootstrap();
})();
