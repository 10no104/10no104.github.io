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

  function getCellText(cell) {
    if (!cell) return "";
    if (typeof cell.f === "string" && cell.f.trim()) return cell.f.trim();
    return (cell.v ?? "").toString().trim();
  }

  function parseGvizText(text = "") {
    return JSON.parse(
      text.trim().replace("/*O_o*/", "").replace("google.visualization.Query.setResponse(", "").slice(0, -2)
    );
  }

  function normalizeReservation(cells = [], index = 0, sheetConfig) {
    const values = cells.map(getCellText);
    const status = (values[7] || "active").toLowerCase();
    return {
      key: `${sheetConfig.key}-${index + 2}`,
      rowNumber: index + 2,
      sheetName: sheetConfig.name,
      branch: sheetConfig.label,
      branchKey: sheetConfig.key,
      smsBranch: sheetConfig.smsBranch,
      timestamp: values[0] || "",
      date: values[1] || "",
      time: values[2] || "",
      people: values[3] || "",
      name: values[4] || "",
      phone: values[5] || "",
      notes: values[6] || "",
      status,
      alertStatus: (values[8] || (status === "pending" ? "pending" : "confirmed")).toLowerCase(),
      alertType: (values[9] || "").toLowerCase(),
      tableAssignment: values[10] || "",
      replied: values[11] === "replied"
    };
  }

  function needsReservationConfirmation(item) {
    return item.alertStatus === "pending"
      && (item.status === "pending" || item.status === "active")
      && (!item.alertType || item.alertType === "new");
  }

  function buildReservationSmsMessage(item) {
    const greeting = item.name ? `Hi ${item.name},` : "Hi,";
    const date = toSafeDate(item.date);
    const dateLabel = date
      ? new Intl.DateTimeFormat("en-US", { weekday: "short", month: "long", day: "numeric", year: "numeric" }).format(date)
      : item.date;
    const when = [dateLabel, item.time].filter(Boolean).join(" at ");
    return `${greeting} this is EHWA ${item.smsBranch}. We're reaching out to confirm your reservation${when ? ` for ${when}` : ""}. If any adjustments are needed, please let us know.\n\n\nPlease reply "YES" to confirm your reservation. Your reservation will only be confirmed once we receive your reply.`;
  }

  function renderReservationContact(item, text) {
    const digits = item.phone.replace(/\D/g, "");
    if (!digits) return '<div class="reservation-notes">전화번호 없음</div>';
    const number = digits.length === 10 ? `+1${digits}` : `+${digits}`;
    const sms = encodeURIComponent(text || buildReservationSmsMessage(item));
    return `
      <div class="reservation-contact">
        <strong>${escapeHtml(item.phone)}</strong>
        <div class="reservation-contact-actions">
          <a class="pill-btn" href="tel:${number}">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 3h3l2 5-2.5 2.5a15 15 0 0 0 6 6L16 14l5 2v3a2 2 0 0 1-2 2C10 21 3 14 3 5a2 2 0 0 1 2-2Z"/></svg>전화
          </a>
          <a class="pill-btn" href="sms:${number}?&amp;body=${sms}">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 4h12a3 3 0 0 1 3 3v8a3 3 0 0 1-3 3H9l-6 4V7a3 3 0 0 1 3-3Z"/><path d="M8 9h8M8 13h5"/></svg>메시지
          </a>
        </div>
        <button class="pill-btn reservation-reply" type="button" data-reply="${item.key}"
          aria-pressed="${item.replied}" aria-label="${escapeHtml(item.name || "손님")} 문자 답장 받음">
          <span aria-hidden="true">${item.replied ? "✓" : ""}</span>${item.replied ? "답장 받음" : "답장 대기"}
        </button>
      </div>
    `;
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
            ${!inAlert && needsReservationConfirmation(item) ? `<button class="status-badge reservation-pending" type="button" data-pending="${item.key}">확인 대기</button>` : ""}
          </div>
        </div>
        <div class="reservation-focus">
          <div class="reservation-pill-row">
            <div class="reservation-time-pill">${escapeHtml(item.time || "-")}</div>
            <div class="reservation-guests-pill">${escapeHtml(item.people || "-")}</div>
          </div>
          <h4 class="reservation-name-box">${escapeHtml(item.name || "손님")}</h4>
        </div>
        ${removed
          ? `<div class="reservation-archived-phone">${escapeHtml(item.phone || "전화번호 없음")}${item.replied ? " · ✓ 답장 받음" : ""}</div>`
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
  function shiftReservationDate(value, time, direction) {
    const date = toSafeDate(value);
    if (!date) return "";
    const offset = NEXT_DAY_TIMES.includes(time.toUpperCase()) ? direction : 0;
    return formatInputDate(addDays(date, offset));
  }

  function reservationSnapshot(item) {
    return JSON.stringify([item.date, item.time, item.people, item.name, item.phone, item.notes]);
  }

  async function writeReservation({ item, operation, edits, scriptUrl, readRows, accessToken, source }) {
    const reply = operation === "reply";
    const action = { reply: "replyStatus", confirm: "alertStatus", remove: "status", restore: "status", edit: "update" }[operation];
    const status = operation === "remove" || (edits && item.status === "removed") ? "removed" : "active";
    const changes = reply
      ? { replyStatus: item.replied ? "waiting" : "replied" }
      : { ...edits, status, expectedStatus: item.status, alertStatus: "confirmed", alertType: "" };
    const body = new URLSearchParams({
      action, source, sheetName: item.sheetName, rowNumber: item.rowNumber,
      snapshot: reservationSnapshot(item), accessToken, ...changes
    });
    // The cross-origin form response is opaque. Only the sheet can confirm success.
    await fetch(scriptUrl, {
      method: "POST", mode: "no-cors", body, signal: AbortSignal.timeout(20000)
    });
    for (const delay of [0, 1200, 2500]) {
      if (delay) await new Promise((resolve) => window.setTimeout(resolve, delay));
      const rows = await readRows();
      const saved = rows.find((row) => row.key === item.key);
      const sameRow = saved && saved.timestamp === item.timestamp;
      const same = sameRow && reservationSnapshot(saved) === reservationSnapshot(item);
      const applied = sameRow && reservationSnapshot(saved) === reservationSnapshot({ ...item, ...edits }) && (reply
        ? saved.replied !== item.replied
        : saved.status === status && saved.alertStatus === "confirmed" && !saved.alertType);
      if (!applied && same && saved.status === item.status && saved.alertStatus === item.alertStatus
          && saved.alertType === item.alertType) continue;
      return { rows, applied };
    }
    throw new Error("Save not reflected in sheet");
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

  function updatePreview() {
    const actual = shiftReservationDate(day.value, time.value, 1);
    const label = document.createElement("strong");
    label.textContent = `${actual} ${time.value}`;
    const note = booking.status === "removed" ? " · 휴지통에 유지"
      : booking.alertStatus === "pending" ? " · 저장 시 예약 확인" : "";
    preview.replaceChildren(actual === day.value ? "예약 일시 " : "예약 일시 (다음 날) ", label, note);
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
    const today = new Date();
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
    const today = formatInputDate(new Date());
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
    const branch = document.getElementById("reservationEditBranch");
    branch.className = `status-badge ${item.branchKey}`;
    branch.textContent = item.branch;
    document.getElementById("reservationEditGuest").textContent = item.name || "손님";
    time.textContent = time.value = item.time || RESERVATION_TIMES[0];
    setGuests(parseGuestCount(item.people) || 4);
    selectDate(shiftReservationDate(item.date, item.time, -1) || formatInputDate(new Date()));
    form.elements.notes.value = item.notes;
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
    parseGvizText, normalizeReservation, needsReservationConfirmation, renderReservationCard,
    reservationSnapshot, writeReservation, openReservationEditor
  };
})();
