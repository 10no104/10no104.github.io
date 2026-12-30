// Reservation cards and booking controls used by King and the branch dashboards.
window.ReservationUI = (() => {
  "use strict";

  const NEXT_DAY_TIMES = ["12:00 AM", "12:30 AM", "1:00 AM"];
  const RESERVATION_TIMES = [
    "6:00 PM", "6:30 PM", "7:00 PM", "7:30 PM", "8:00 PM", "8:30 PM",
    "9:00 PM", "9:30 PM", "10:00 PM", "10:30 PM", "11:00 PM", "11:30 PM", ...NEXT_DAY_TIMES
  ];

  function escapeHtml(value = "") {
    return String(value ?? "")
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;")
      .replaceAll("'", "&#39;");
  }

  function formatInputDate(date) {
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, "0");
    const day = String(date.getDate()).padStart(2, "0");
    return `${year}-${month}-${day}`;
  }

  function addDays(date, amount) {
    const next = new Date(date);
    next.setDate(next.getDate() + amount);
    return next;
  }

  function toSafeDate(dateString = "") {
    const match = String(dateString).trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (match) {
      const [, year, month, day] = match;
      return new Date(Number(year), Number(month) - 1, Number(day));
    }
    const parsed = new Date(dateString);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }

  function formatDateLabel(value = "") {
    if (value === "all") return "전체 날짜";
    const date = toSafeDate(value);
    if (!date) return value || "날짜 없음";
    return new Intl.DateTimeFormat("ko-KR", {
      weekday: "short",
      month: "short",
      day: "numeric"
    }).format(date);
  }

  function parseGuestCount(value = "") {
    const count = Number.parseInt(String(value).replace(/\D/g, ""), 10);
    return Number.isFinite(count) ? count : 0;
  }

  function needsReservationConfirmation(item) {
    return item.alertStatus === "pending";
  }

  function alertTitle(item) {
    if (item.alertType === "canceled") return "예약 취소";
    if (item.alertType === "updated") return "예약 변경";
    return "새 예약";
  }

  function changeSummary(item) {
    if (!item?.previous || item.alertType !== "updated") return "";
    const fields = { date: "날짜", time: "시간", people: "인원", name: "이름", phone: "전화번호", notes: "메모" };
    const changes = Object.entries(fields)
      .filter(([key]) => item.previous[key] !== item[key])
      .map(([key, label]) => `<div><b>${label}</b> ${escapeHtml(item.previous[key] || "없음")} → ${escapeHtml(item[key] || "없음")}</div>`);
    return changes.length ? `<div class="reservation-changes">${changes.join("")}</div>` : "";
  }

  function buildReservationSmsMessage(item) {
    const greeting = item.name ? `Hi ${item.name},` : "Hi,";
    const date = toSafeDate(item.date);
    const dateLabel = date
      ? new Intl.DateTimeFormat("en-US", { weekday: "short", month: "long", day: "numeric", year: "numeric" }).format(date)
      : item.date;
    const when = [dateLabel, item.time].filter(Boolean).join(" at ");
    if (item.alertType === "canceled") {
      return `${greeting} this is EHWA ${item.smsBranch}. Your reservation for ${when} has been canceled.`;
    }
    if (item.alertType === "updated") {
      return `${greeting} this is EHWA ${item.smsBranch}. Please reply "YES" to confirm your updated reservation for ${item.people} on ${when}.`;
    }
    return `${greeting} this is EHWA ${item.smsBranch}. We're reaching out to confirm your reservation${when ? ` for ${when}` : ""}. If any adjustments are needed, please let us know.\n\n\nPlease reply "YES" to confirm your reservation. Your reservation will only be confirmed once we receive your reply.`;
  }

  // Keep the normal SMS link for taps and keyboard activation. For a hold,
  // launch on release so mobile browsers see a user gesture and scrolling can cancel it.
  const SMS_HOLD_MS = 500;
  let smsPress;
  let suppressSmsClick = null;

  function clearSmsPress() {
    if (!smsPress) return;
    clearTimeout(smsPress.timer);
    smsPress.link.classList.remove("sms-ready");
    smsPress = null;
  }

  document.addEventListener("pointerdown", event => {
    clearSmsPress();
    suppressSmsClick = null;
    const link = event.target.closest("a[data-sms]");
    if (!link || !event.isPrimary || event.button !== 0) return;
    smsPress = {
      link, id: event.pointerId, x: event.clientX, y: event.clientY, start: event.timeStamp,
      timer: setTimeout(() => link.classList.add("sms-ready"), SMS_HOLD_MS)
    };
  });

  document.addEventListener("pointermove", event => {
    if (!smsPress || smsPress.id !== event.pointerId) return;
    if (Math.hypot(event.clientX - smsPress.x, event.clientY - smsPress.y) > 12) {
      suppressSmsClick = smsPress.link;
      clearSmsPress();
    }
  });

  document.addEventListener("pointerup", event => {
    if (!smsPress || smsPress.id !== event.pointerId) return;
    const { link, start } = smsPress;
    clearSmsPress();
    if (event.timeStamp - start < SMS_HOLD_MS || !link.isConnected) return;
    suppressSmsClick = link;
    if (link.contains(document.elementFromPoint(event.clientX, event.clientY))) {
      window.location.assign(link.dataset.sms);
    }
  });

  // Some browsers synthesize a click after pointerup, even after opening Messages.
  document.addEventListener("click", event => {
    if (event.detail && suppressSmsClick?.contains(event.target)) {
      event.preventDefault();
      suppressSmsClick = null;
    }
  }, true);
  document.addEventListener("contextmenu", event => {
    if (event.target.closest("a[data-sms]") && event.pointerType !== "mouse") event.preventDefault();
  });
  document.addEventListener("pointercancel", clearSmsPress);
  document.addEventListener("visibilitychange", clearSmsPress);
  window.addEventListener("blur", clearSmsPress);

  function messageLink(item, text, compact = false) {
    const digits = item.phone.replace(/\D/g, "");
    if (!digits) return "";
    const number = digits.length === 10 ? `+1${digits}` : `+${digits}`;
    const sms = encodeURIComponent(item.alertType === "updated" || item.alertType === "canceled" ? buildReservationSmsMessage(item) : text || buildReservationSmsMessage(item));
    const icon = compact ? '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 4h12a3 3 0 0 1 3 3v8a3 3 0 0 1-3 3H9l-6 4V7a3 3 0 0 1 3-3Z"/><path d="M8 9h8M8 13h5"/></svg>' : "";
    return `<a class="pill-btn" href="sms:${number}?&amp;body=${sms}" data-sms="sms:${number}" draggable="false"
      title="길게 누르면 문구 없이 대화 열기">${icon}<span>${compact ? "메시지" : "문자 보내기"}</span></a>`;
  }

  const toronto = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Toronto", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", hourCycle: "h23"
  });

  // Before 03:00 the previous evening is still in service. At closing the
  // filters advance to tonight, but replies aren't overdue until 17:00.
  function torontoDateSince(hour, now) {
    const parts = Object.fromEntries(toronto.formatToParts(now).map(p => [p.type, Number(p.value)]));
    return new Date(Date.UTC(parts.year, parts.month - 1, parts.day - (parts.hour < hour ? 1 : 0)))
      .toISOString().slice(0, 10);
  }

  const businessDate = (now = new Date()) => torontoDateSince(3, now);
  const openedThrough = (now = new Date()) => torontoDateSince(17, now);
  const serviceDate = item => shiftReservationDate(item.date, item.time, -1);

  function serviceDays(count) {
    const first = toSafeDate(businessDate());
    return Array.from({ length: count }, (_, i) => formatInputDate(addDays(first, i)));
  }

  const contactLabels = {
    phone: "전화 예약", unsent: "문자 미발송", unknown: "발송 미확인",
    waiting: "답장 대기", overdue: "답장 없음", replied: "✓ 답장 받음"
  };

  function contactStatus(item) {
    if (item.phoneBooking) return "phone";
    if (item.replied) return "replied";
    if (item.messageSent === false) return "unsent";
    return item.messageSent === true ? "waiting" : "unknown";
  }

  function contactLabel(status, overdue) {
    if (!overdue) return contactLabels[status];
    const detail = status === "waiting" ? "발송 완료" : contactLabels[status];
    return `<span>${contactLabels.overdue}<small>${detail}</small></span>`;
  }

  const contactSteps = {
    unknown: { action: "message_sent", title: "문자 발송 완료로 변경" },
    unsent: { action: "message_sent", title: "문자 발송 완료로 변경" },
    waiting: { action: "message_replied", title: "답장 받음으로 변경" },
    replied: { action: "message_unsent", title: "문자 미발송으로 되돌리기" }
  };

  function toggleContactStatus(item, save) {
    const next = contactSteps[contactStatus(item)];
    if (next && item.status !== "removed") return save(next.action);
  }

  function renderContactStatus(item) {
    if (item.status === "removed") return "";
    const status = contactStatus(item);
    if (status === "phone") {
      return '<span class="pill-btn reservation-reply" data-contact="phone">전화 예약</span>';
    }
    const service = serviceDate(item);
    const overdue = status !== "replied" && service && service <= openedThrough();
    return `<button class="pill-btn reservation-reply" type="button" data-reply="${escapeHtml(item.key)}"
      data-contact="${status}" data-service="${service}" ${overdue ? "data-overdue" : ""}
      title="${contactSteps[status].title}">${contactLabel(status, overdue)}</button>`;
  }

  // A quiet dashboard reuses the same rows. Update the badge without replacing
  // the card or interrupting an SMS long press, even if the DB revision is unchanged.
  let displayedDay = businessDate();
  const dayListeners = new Set();
  function refreshContactDay() {
    const today = businessDate();
    if (today !== displayedDay) {
      const previous = displayedDay;
      displayedDay = today;
      dayListeners.forEach(listener => listener(today, previous));
    }
    const opened = openedThrough();
    for (const button of document.querySelectorAll('[data-reply]:not([data-overdue], [data-contact="replied"])')) {
      if (!button.dataset.service || button.dataset.service > opened) continue;
      button.setAttribute("data-overdue", "");
      button.innerHTML = contactLabel(button.dataset.contact, true);
    }
  }
  if (!document.currentScript?.hasAttribute("data-manual-refresh")) {
    window.setInterval(refreshContactDay, 60000);
    document.addEventListener("visibilitychange", refreshContactDay);
  }

  function renderReservationContact(item, text) {
    const digits = item.phone.replace(/\D/g, "");
    if (!digits) return `<div class="reservation-contact">전화번호 없음${renderContactStatus(item)}</div>`;
    const number = digits.length === 10 ? `+1${digits}` : `+${digits}`;
    return `
      <div class="reservation-contact">
        <strong>${escapeHtml(item.phone)}</strong>
        <div class="reservation-contact-actions">
          <a class="pill-btn" href="tel:${number}">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 3h3l2 5-2.5 2.5a15 15 0 0 0 6 6L16 14l5 2v3a2 2 0 0 1-2 2C10 21 3 14 3 5a2 2 0 0 1 2-2Z"/></svg>전화
          </a>
          ${messageLink(item, text, true)}
        </div>
        ${renderContactStatus(item)}
      </div>
    `;
  }

  function renderReviewQueue(items, list) {
    const held = items.filter(item => item.reviewReason);
    if (!held.length) return "";
    const reasons = { form: "자동 입력 의심", party: "대규모 인원", links: "링크 확인", promotion: "광고성 문구" };
    const open = list.querySelector(".reservation-review")?.open;
    return `<details class="reservation-review"${open ? " open" : ""}>
      <summary>예약 검토 ${held.length}건 · 알림 보류</summary>
      ${held.map(item => `<article class="reservation-card" data-reservation-key="${item.key}">
        <strong>${escapeHtml(item.branch)} · ${escapeHtml(reasons[item.reviewReason] || "내용 확인")}</strong>
        <div>${escapeHtml(item.date)} · ${escapeHtml(item.time)} · ${escapeHtml(item.people)}</div>
        <div>${escapeHtml(item.name)} · ${escapeHtml(item.phone)}</div>
        <div class="reservation-notes">${escapeHtml(item.notes || "메모 없음")}</div>
        <div class="reservation-actions">
          <button class="pill-btn primary" type="button" data-reservation-action="release">확인 대기로 이동</button>
          <button class="pill-btn" type="button" data-reservation-action="remove">휴지통으로</button>
        </div>
        <div class="reservation-error" role="alert"></div>
      </article>`).join("")}
    </details>`;
  }

  function renderReservationCard(item, inAlert = false, tables = false, text = "") {
    const large = parseGuestCount(item.people) >= 8;
    const removed = item.status === "removed";
    const date = removed ? item.date : formatDateLabel(item.date);
    return `
      <article class="reservation-card ${escapeHtml(item.branchKey)}" data-reservation-key="${item.key}">
        <div class="reservation-top">
          <p>${escapeHtml(date || "날짜 없음")}</p>
          <div class="badge-row">
            <span class="status-badge ${escapeHtml(item.branchKey)}">${escapeHtml(item.branch)}</span>
            ${tables && item.tableAssignment ? `<span class="status-badge booking-table">${escapeHtml(item.tableAssignment.split(/,\s*/).join(" + "))}</span>` : ""}
            ${removed ? '<span class="status-badge hidden">삭제됨</span>' : ""}
            ${large ? '<span class="status-badge large">단체 예약</span>' : ""}
            ${!inAlert && needsReservationConfirmation(item) ? `<button class="status-badge reservation-pending" type="button" data-pending="${item.key}">${alertTitle(item)} · 확인 대기</button>` : ""}
          </div>
        </div>
        <div class="reservation-focus">
          <div class="reservation-pill-row">
            <div class="reservation-time-pill">${escapeHtml(item.time || "-")}</div>
            <div class="reservation-guests-pill">${escapeHtml(item.people || "-")}</div>
          </div>
          <h4 class="reservation-name-box">${escapeHtml(item.name || "손님")}</h4>
        </div>
        ${changeSummary(item)}
        ${removed && item.alertType !== "canceled"
          ? `<div class="reservation-archived-phone">${escapeHtml(item.phone || "전화번호 없음")}${item.phoneBooking ? " · 전화 예약" : item.replied ? " · ✓ 답장 받음" : ""}</div>`
          : renderReservationContact(item, text)}
        <div class="reservation-footer">
          <div class="reservation-notes">${escapeHtml(item.notes || "메모 없음")}</div>
          ${inAlert ? "" : `<div class="reservation-actions">
            <button class="pill-btn reservation-change" type="button" data-reservation-action="edit"
              aria-label="${escapeHtml(item.name || "손님")} 예약 수정">
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m15 5 4 4M4 16 17 3a2 2 0 0 1 3 0l1 1a2 2 0 0 1 0 3L8 20l-5 1Z"/></svg>
              수정
            </button>
            ${tables ? `<button class="pill-btn reservation-change" type="button" data-reservation-action="tables"
              aria-label="${escapeHtml(item.name || "손님")} 테이블 배정">
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 4h16v16H4zM4 10h16M10 4v16"/></svg>테이블
            </button>` : ""}
            <button class="pill-btn reservation-change" type="button" data-reservation-action="${removed ? "restore" : "remove"}"
              aria-label="${escapeHtml(item.name || "손님")} 예약 ${removed ? "복구" : "삭제"}">
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="${removed
                ? "M3 10h11a6 6 0 0 1 0 12h-3M9 4l-6 6 6 6"
                : "M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7m4-7v7"}"/></svg>
              ${removed ? "복구" : "삭제"}
            </button>
          </div>`}
        </div>
        ${inAlert ? "" : '<div class="reservation-error" role="alert"></div>'}
      </article>
    `;
  }

  // Queen displays the service day but stores the calendar date after midnight.
  function shiftReservationDate(value, time = "", direction) {
    const date = toSafeDate(value);
    if (!date) return "";
    const offset = /^(?:12|0?[12]):[0-5]\d\s*AM$/i.test(String(time).trim()) ? direction : 0;
    return formatInputDate(addDays(date, offset));
  }

  async function writeReservation({ item, operation, edits, readRows, accessToken }) {
    let applied = true;
    try {
      await ReservationAPI.staff(item.branchKey, operation, { id: item.id, version: item.version, ...edits }, accessToken);
    } catch (error) {
      if (error.message !== "changed") throw error;
      applied = false;
    }
    // A successful mutation remains successful even if the list is unreachable.
    try {
      return { rows: await readRows(), applied };
    } catch (refreshError) {
      return { refreshError, applied };
    }
  }

  // Use the same date shortcuts and bottom-sheet pickers as Queen's quick-add form.
  document.body.insertAdjacentHTML("beforeend", `
    <dialog class="reservation-alert booking-editor" id="reservationEditor" aria-labelledby="reservationEditorTitle">
      <div class="booking-editor-head">
        <h3 id="reservationEditorTitle">예약 수정</h3>
        <span class="status-badge" id="reservationEditBranch"></span>
        <button type="button" class="booking-close" id="reservationEditClose" aria-label="닫기">×</button>
      </div>
      <form id="reservationEditForm">
        <strong id="reservationEditGuest"></strong>
        <fieldset id="reservationPhoneFields" hidden disabled>
          <label>지점
            <select name="location" required>
              <option value="">지점 선택</option>
              <option value="downtown">다운타운</option>
              <option value="uptown">업타운</option>
            </select>
          </label>
          <div class="booking-pair">
            <label>이름<input name="guestName" required maxlength="120" pattern=".*\\S.*"></label>
            <label>전화번호<input name="phone" type="tel" required maxlength="40" pattern=".*[0-9].*"></label>
          </div>
        </fieldset>
        <div>
          <span class="booking-field-label" id="reservationDatePrompt">영업일</span>
          <div class="booking-dates" role="group" aria-labelledby="reservationDatePrompt"></div>
          <input type="hidden" name="date" id="reservationEditDate">
        </div>
        <div class="booking-pair">
          <div>
            <label class="booking-field-label" for="reservationEditTime">시간</label>
            <button id="reservationEditTime" type="button" class="booking-trigger" aria-haspopup="dialog"></button>
          </div>
          <div>
            <label class="booking-field-label" for="reservationEditPeople">인원</label>
            <button id="reservationEditPeople" type="button" class="booking-trigger" aria-haspopup="dialog"></button>
            <input type="number" id="reservationCustomPeople" min="2" step="1" inputmode="numeric" aria-label="인원 직접 입력" placeholder="인원 입력" hidden>
          </div>
        </div>
        <div id="reservationEditPreview" aria-live="polite"></div>
        <div>
          <label class="booking-field-label" for="reservationEditNotes">메모</label>
          <textarea id="reservationEditNotes" name="notes" rows="3" placeholder="요청 사항이나 기념일을 입력하세요"></textarea>
        </div>
        <div class="reservation-error" id="reservationEditError" role="alert"></div>
        <div class="reservation-alert-actions">
          <button class="pill-btn" id="reservationEditCancel" type="button">취소</button>
          <button class="pill-btn primary" id="reservationEditSave" type="submit">변경 사항 저장</button>
        </div>
      </form>
    </dialog>
    <dialog id="reservationPicker" class="booking-picker" aria-labelledby="reservationPickerTitle">
      <div class="booking-editor-head">
        <h3 id="reservationPickerTitle"></h3>
        <button class="booking-close" type="button" aria-label="닫기">×</button>
      </div>
      <div class="booking-options"></div>
    </dialog>`);

  const editor = document.getElementById("reservationEditor");
  const form = document.getElementById("reservationEditForm");
  const error = document.getElementById("reservationEditError");
  const picker = document.getElementById("reservationPicker");
  const choices = picker.querySelector(".booking-options");
  const dates = form.querySelector(".booking-dates");
  const time = document.getElementById("reservationEditTime");
  const guests = document.getElementById("reservationEditPeople");
  const custom = document.getElementById("reservationCustomPeople");
  const preview = document.getElementById("reservationEditPreview");
  const day = form.elements.date;
  let booking;
  let saveEdits;

  const savedTime = new Intl.DateTimeFormat("sv-SE", {
    timeZone: "America/Toronto", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23"
  });

  function addSavedTime(title, value) {
    const instant = value && new Date(value);
    if (!instant || !Number.isFinite(instant.getTime())) return;
    const row = document.createElement("div");
    row.className = "booking-saved-time";
    const stamp = document.createElement("time");
    stamp.dateTime = instant.toISOString();
    stamp.textContent = savedTime.format(instant);
    row.append(title, stamp);
    preview.append(row);
  }

  function updatePreview() {
    const actual = shiftReservationDate(day.value, time.value, 1);
    if (booking.id) {
      preview.replaceChildren();
      addSavedTime("예약 생성", booking.timestamp);
      addSavedTime("마지막 수정", booking.detailsEditedAt);
      if (!preview.childElementCount) preview.textContent = "생성 시각 미확인";
      const hints = [];
      if (actual !== day.value) hints.push(`다음 날 ${actual} 방문`);
      if (booking.status === "removed") hints.push("휴지통에 유지");
      else if (booking.alertStatus === "pending") hints.push("저장 시 예약 확인");
      if (hints.length) preview.append(hints.join(" · "));
      return;
    }
    const label = document.createElement("strong");
    label.textContent = `${actual} ${time.value}`;
    preview.replaceChildren(actual === day.value ? "예약 일시 " : "예약 일시 (다음 날) ", label);
  }

  function option(label, onClick, selected = false) {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = label;
    button.setAttribute("aria-pressed", String(selected));
    button.addEventListener("click", onClick);
    return button;
  }

  function selectDate(value) {
    day.value = value;
    dates.replaceChildren();
    const today = toSafeDate(businessDate());
    let customDate = true;
    for (let i = 0; i < 5; i++) {
      const date = addDays(today, i);
      const key = formatInputDate(date);
      if (value === key) customDate = false;
      const label = i ? date.toLocaleDateString("ko-KR", { weekday: "short" }) : "오늘";
      const chip = option(label, () => selectDate(key), value === key);
      const number = document.createElement("strong");
      number.textContent = `${date.getMonth() + 1}월 ${date.getDate()}일`;
      chip.appendChild(number);
      dates.appendChild(chip);
    }
    const more = option(customDate ? "선택한 날짜" : "다른 날짜", () => {
      showPicker("영업일 선택");
      renderMonth(toSafeDate(day.value) || today);
    }, customDate);
    const moreLabel = document.createElement("strong");
    moreLabel.textContent = customDate ? formatDateLabel(value) : "달력 보기";
    more.appendChild(moreLabel);
    dates.appendChild(more);
    updatePreview();
  }

  function renderMonth(date) {
    const first = new Date(date.getFullYear(), date.getMonth(), 1);
    const next = new Date(date.getFullYear(), date.getMonth() + 1, 1);
    const today = businessDate();
    const bar = document.createElement("div");
    bar.className = "booking-month";
    const prevButton = option("‹", () => renderMonth(addDays(first, -1)));
    prevButton.setAttribute("aria-label", "이전 달");
    const nextButton = option("›", () => renderMonth(next));
    nextButton.setAttribute("aria-label", "다음 달");
    bar.append(prevButton, first.toLocaleDateString("ko-KR", { year: "numeric", month: "long" }), nextButton);
    const grid = document.createElement("div");
    grid.className = "booking-calendar";
    for (const weekday of "일월화수목금토") {
      const header = document.createElement("span");
      header.textContent = weekday;
      grid.appendChild(header);
    }
    for (let d = first; d < next; d = addDays(d, 1)) {
      const key = formatInputDate(d);
      const button = option(String(d.getDate()), () => {
        picker.close();
        selectDate(key);
      }, key === day.value);
      button.setAttribute("aria-label", key);
      button.disabled = key < today;
      if (d === first) button.style.gridColumnStart = first.getDay() + 1;
      grid.appendChild(button);
    }
    choices.replaceChildren(bar, grid);
  }

  function showPicker(title) {
    document.getElementById("reservationPickerTitle").textContent = title;
    choices.replaceChildren();
    picker.showModal();
  }

  time.addEventListener("click", () => {
    showPicker("시간 선택");
    for (const value of RESERVATION_TIMES) {
      choices.appendChild(option(value, () => {
        time.textContent = time.value = value;
        picker.close();
        updatePreview();
      }, value === time.value));
    }
  });

  function setGuests(count) {
    guests.value = String(count);
    guests.textContent = `${count}명`;
    guests.hidden = false;
    custom.hidden = true;
    custom.required = false;
    custom.value = "";
  }

  guests.addEventListener("click", () => {
    showPicker("인원 선택");
    for (let count = 2; count <= 8; count++) {
      choices.appendChild(option(`${count}명`, () => {
        setGuests(count);
        picker.close();
      }, Number(guests.value) === count));
    }
    choices.appendChild(option("직접 입력", () => {
      picker.close();
      guests.hidden = true;
      custom.hidden = false;
      custom.required = true;
      custom.focus();
    }, Number(guests.value) > 8));
  });
  custom.addEventListener("blur", () => {
    if (!custom.value) setGuests(guests.value);
    else if (custom.validity.valid) setGuests(custom.valueAsNumber);
  });

  function openReservationEditor(item, onSave) {
    booking = item;
    saveEdits = onSave;
    const creating = !item.id;
    const fields = document.getElementById("reservationPhoneFields");
    fields.hidden = fields.disabled = !creating;
    form.elements.location.value = item.branchKey || "";
    form.elements.guestName.value = form.elements.phone.value = "";
    document.getElementById("reservationEditorTitle").textContent = creating ? "전화 예약 추가" : "예약 수정";
    document.getElementById("reservationEditSave").textContent = creating ? "예약 추가" : "변경 사항 저장";
    const branch = document.getElementById("reservationEditBranch");
    branch.hidden = creating;
    branch.className = `status-badge ${item.branchKey}`;
    branch.textContent = item.branch;
    const guest = document.getElementById("reservationEditGuest");
    guest.hidden = creating;
    guest.textContent = item.name || "손님";
    time.textContent = time.value = item.time || RESERVATION_TIMES[0];
    setGuests(parseGuestCount(item.people) || 4);
    selectDate(serviceDate(item) || businessDate());
    form.elements.notes.value = item.notes || "";
    error.textContent = "";
    editor.showModal();
    editor.scrollTop = 0;
  }

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const count = custom.hidden ? Number(guests.value) : custom.valueAsNumber;
    const edits = {
      date: shiftReservationDate(day.value, time.value, 1),
      time: time.value,
      people: count === parseGuestCount(booking.people) ? booking.people : `${count} guests`,
      notes: form.elements.notes.value.trim()
    };
    if (!booking.id) {
      edits.name = form.elements.guestName.value.trim();
      edits.phone = form.elements.phone.value.trim();
      return saveEdits(edits, form.elements.location.value);
    }
    if (Object.keys(edits).every((field) => edits[field] === booking[field])) {
      editor.close();
      return;
    }
    saveEdits(edits);
  });

  document.getElementById("reservationEditCancel").addEventListener("click", () => editor.close());
  document.getElementById("reservationEditClose").addEventListener("click", () => editor.close());
  picker.querySelector(".booking-close").addEventListener("click", () => picker.close());
  for (const dialog of [editor, picker]) {
    dialog.addEventListener("keydown", (event) => {
      if (event.key === "Escape") event.stopPropagation();
    });
    dialog.addEventListener("click", (event) => {
      if (event.target !== dialog || dialog.querySelector("[aria-busy]")) return;
      const bounds = dialog.getBoundingClientRect();
      if (event.clientX < bounds.left || event.clientX > bounds.right ||
          event.clientY < bounds.top || event.clientY > bounds.bottom) dialog.close();
    });
  }

  return {
    escapeHtml, formatInputDate, addDays, toSafeDate, formatDateLabel, parseGuestCount,
    messageLink, changeSummary, alertTitle, needsReservationConfirmation, renderReservationCard,
    writeReservation, openReservationEditor, renderReviewQueue, contactStatus, toggleContactStatus,
    businessDate, serviceDate, serviceDays, refreshContactDay, onServiceDayChange: listener => dayListeners.add(listener),
    calendarDate: (date, time) => shiftReservationDate(date, time, 1)
  };
})();
