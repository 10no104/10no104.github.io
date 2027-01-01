// Drafts live with the branch ledger. Never put names, shifts or notes in browser storage.
const QueenClosing = (() => {
  "use strict";
  const toronto = new Intl.DateTimeFormat("en-GB", {
    timeZone: "America/Toronto", hourCycle: "h23", hour: "2-digit", minute: "2-digit"
  });
  const clock = value => value ? toronto.format(new Date(value)) : "";
  const minute = value => {
    const [hour, min] = value.split(":").map(Number);
    return (hour < 6 ? hour + 24 : hour) * 60 + min;
  };

  const digits = value => String(value).padStart(2, "0");
  // The short list follows service hours. Keep the ledger cutoff at 06:00.
  const serviceTime = value => minute(value) >= 17 * 60 + 30 && minute(value) <= 28 * 60;
  function timeField(key, label) {
    return `<label>${label}<button type="button" class="qc-time-field" data-${key}
      data-label="${label}" aria-haspopup="dialog">
      <svg aria-hidden="true" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6">
        <circle cx="10" cy="10" r="8"/><path d="M10 5v5l3 2" stroke-linecap="round"/>
      </svg><span></span><small>익일</small></button></label>`;
  }

  function setTime(field, value) {
    const next = value && minute(value) >= 1440;
    field.value = value;
    field.querySelector("span").textContent = value || "선택";
    field.querySelector("small").hidden = !next;
    field.setAttribute("aria-label", [field.dataset.label, next ? "다음 날" : "", value || "선택"].filter(Boolean).join(" "));
  }

  // Keep edits inside the picker until the operator explicitly applies or clears them.
  function pickTime(field, businessDate) {
    const picker = document.createElement("dialog");
    picker.className = "qc-clock";
    picker.lang = "ko";
    picker.setAttribute("aria-labelledby", "qc-clock-title");
    const name = field.closest(".qc-shift")?.querySelector("[data-name]").value.trim();
    const hours = Array.from({ length: 24 }, (_, index) => (index + 6) % 24);
    const minutes = Array.from({ length: 12 }, (_, index) => index * 5);
    picker.innerHTML = `
      <header>
        <div><h2 id="qc-clock-title" tabindex="-1" autofocus></h2>
          <small aria-live="polite"></small></div>
        <button type="button" data-clock-now>지금</button>
      </header>
      <div class="qc-clock-body">
        <div class="qc-clock-display" aria-live="polite" aria-atomic="true">
          <button type="button" data-unit="hour"><b></b>시</button>
          <span aria-hidden="true">:</span>
          <button type="button" data-unit="minute"><b></b>분</button>
        </div>
        <div class="qc-hours" role="group" aria-label="시 선택">
          ${hours.map(h => `<button type="button" data-hour="${h}"
            aria-label="${h < 6 ? "다음 날 " : ""}${h}시">${digits(h)}</button>`).join("")}
        </div>
        <div class="qc-minutes" role="group" aria-label="분 선택" hidden>
          ${minutes.map(m => `<button type="button" data-minute="${m}" aria-label="${m}분">${digits(m)}</button>`).join("")}
          <button type="button" data-clock-step="-1" aria-label="1분 빼기">− 1분</button>
          <button type="button" data-clock-step="1" aria-label="1분 더하기">＋ 1분</button>
        </div>
      </div>
      <footer>
        <button type="button" data-clock-range>전체 시간</button>
        <button type="button" data-clock-clear>지우기</button>
        <button type="button" data-clock-cancel>취소</button>
        <button type="button" data-clock-apply>적용</button>
      </footer>`;
    const el = selector => picker.querySelector(selector);
    el("h2").textContent = field.dataset.label + (name ? " · " + name : "");
    el("[data-clock-clear]").disabled = !field.value;
    const now = clock(Date.now());
    const initial = field.value || ("start" in field.dataset ? "17:30" : serviceTime(now) ? now : "03:00");
    let [hour, min] = initial.split(":").map(Number);
    let full = !serviceTime(initial);
    let unit = "hour";
    function render() {
      const date = new Date(businessDate + "T00:00:00Z");
      if (hour < 6) date.setUTCDate(date.getUTCDate() + 1);
      el("small").textContent = date.toISOString().slice(0, 10) + (hour < 6 ? " · 다음 날" : "") + " · 토론토";
      el('[data-unit="hour"] b').textContent = digits(hour);
      el('[data-unit="minute"] b').textContent = digits(min);
      el(".qc-hours").hidden = unit !== "hour";
      el(".qc-minutes").hidden = unit !== "minute";
      el("[data-clock-range]").textContent = full ? "영업 시간" : "전체 시간";
      for (const button of picker.querySelectorAll("[data-unit],[data-hour],[data-minute]")) {
        const data = button.dataset;
        const selected = data.unit === unit || Number(data.hour) === hour || Number(data.minute) === min;
        button.setAttribute("aria-pressed", String(selected));
        if (data.unit) continue;
        if ("hour" in data) {
          button.hidden = !full && Number(data.hour) > 4 && Number(data.hour) < 17;
        } else {
          button.hidden = !full && Number(data.minute) % 15 !== 0;
          button.disabled = !full && !serviceTime(hour + ":" + data.minute);
        }
        button.tabIndex = -1;
      }
      for (const grid of picker.querySelectorAll(".qc-hours,.qc-minutes")) {
        const options = [...grid.querySelectorAll(":is([data-hour],[data-minute]):not([hidden]):enabled")];
        const target = options.find(option => option.getAttribute("aria-pressed") === "true") || options[0];
        if (target) target.tabIndex = 0;
      }
      el('[data-clock-step="-1"]').disabled = !full && minute(hour + ":" + min) <= 17 * 60 + 30;
      el('[data-clock-step="1"]').disabled = !full && minute(hour + ":" + min) >= 28 * 60;
    }
    // One tab stop per grid. Move focus without changing the time until Enter or Space.
    picker.onkeydown = event => {
      const cell = event.target.closest("[data-hour],[data-minute]");
      if (!cell) return;
      const columns = cell.hasAttribute("data-hour") ? 6 : 4;
      const step = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -columns, ArrowDown: columns }[event.key];
      if (!step) return;
      event.preventDefault();
      const cells = [...cell.parentElement.querySelectorAll(":is([data-hour],[data-minute]):not([hidden]):enabled")];
      const next = cells[(cells.indexOf(cell) + step + cells.length) % cells.length];
      cell.tabIndex = -1;
      next.tabIndex = 0;
      next.focus();
    };
    picker.onclick = event => {
      if (event.target === picker) {
        const box = picker.getBoundingClientRect();
        if (event.clientX < box.left || event.clientX > box.right ||
            event.clientY < box.top || event.clientY > box.bottom) picker.close();
        return;
      }
      const data = event.target.closest("button")?.dataset;
      if (!data || staffLocked) return;
      if ("clockCancel" in data) return picker.close();
      if ("clockClear" in data) return picker.close("clear");
      if ("clockApply" in data) return picker.close("apply");
      if ("clockRange" in data) {
        full = !full;
        if (!full) unit = "hour";
      }
      if ("clockNow" in data) {
        const current = clock(Date.now());
        [hour, min] = current.split(":").map(Number);
        if (!serviceTime(current)) full = true;
      }
      if (data.unit) unit = data.unit;
      if (data.hour) {
        hour = Number(data.hour);
        if (!full && hour === 17 && min < 30) min = 30;
        if (!full && hour === 4) min = 0;
        unit = "minute";
      }
      if (data.minute) min = Number(data.minute);
      if (data.clockStep) {
        const total = (hour * 60 + min + Number(data.clockStep) + 1440) % 1440;
        hour = Math.floor(total / 60);
        min = total % 60;
      }
      render();
      if (data.hour) el('[data-unit="minute"]').focus({ preventScroll: true });
    };
    picker.onclose = () => {
      picker.remove();
      if (staffLocked || !field.isConnected || !picker.returnValue) return;
      const next = picker.returnValue === "clear" ? "" : digits(hour) + ":" + digits(min);
      if (field.value === next) return;
      setTime(field, next);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    };
    render();
    document.body.append(picker);
    picker.showModal();
  }

  function setServer(field, name) {
    field.value = name;
    field.textContent = name || "서버 선택";
    field.setAttribute("aria-label", name ? "서버 변경 · " + name : "서버 선택");
  }

  function pickServer(field, servers, onCancel) {
    const picker = document.createElement("dialog");
    picker.className = "qc-roster";
    picker.lang = "ko";
    picker.setAttribute("aria-labelledby", "qc-roster-title");
    picker.innerHTML = `
      <header>
        <h2 id="qc-roster-title" tabindex="-1" autofocus>서버 선택</h2>
        <button type="button" data-roster-cancel>취소</button>
      </header>
      <div class="qc-server-list"></div>`;
    const list = picker.querySelector(".qc-server-list");
    for (const name of servers) {
      const option = document.createElement("button");
      option.type = "button";
      option.dataset.server = "";
      option.textContent = name;
      option.setAttribute("aria-pressed", String(name === field.value));
      option.onclick = () => picker.close(name);
      list.append(option);
    }
    if (!list.children.length) list.textContent = "등록된 서버 없음";
    picker.querySelector("[data-roster-cancel]").onclick = () => picker.close();
    picker.onclick = event => { if (event.target === picker) picker.close(); };
    picker.onclose = () => {
      picker.remove();
      if (staffLocked || !field.isConnected) return;
      if (!picker.returnValue) return onCancel?.();
      if (picker.returnValue !== field.value) {
        setServer(field, picker.returnValue);
        field.dispatchEvent(new Event("input", { bubbles: true }));
      }
      field.focus();
    };
    document.body.append(picker);
    picker.showModal();
  }

  function shiftRow(shift = {}) {
    const row = document.createElement("div");
    row.className = "qc-shift";
    row.innerHTML = `
      <label>이름<button type="button" data-name aria-haspopup="dialog"></button></label>
      ${timeField("start", "출근")}
      ${timeField("end", "퇴근")}
      <button type="button" data-remove aria-label="근무자 삭제">×</button>`;
    // Keep the saved name even if the employee has since left the branch.
    setServer(row.querySelector("[data-name]"), shift.name || "");
    setTime(row.querySelector("[data-start]"), clock(shift.start));
    setTime(row.querySelector("[data-end]"), clock(shift.end));
    return row;
  }

  function readShifts(container, final) {
    const rows = [];
    for (const row of container.children) {
      const [who, from, to] = row.querySelectorAll("[data-name],[data-start],[data-end]");
      const [name, start, end] = [who.value.trim(), from.value, to.value];
      if (!name && !start && !end) continue;
      if (final && (!name || !start || !end || minute(end) <= minute(start))) {
        (!name ? who : !start ? from : to).focus();
        return null;
      }
      rows.push({ name, start, end });
    }
    return rows;
  }

  function validReview(review) {
    return typeof review?.clear_floor === "boolean" && Array.isArray(review.voids)
      && Array.isArray(review.tables) && Array.isArray(review.sold_out)
      && (review.report === null || (Number.isSafeInteger(review.report?.revision)
          && !review.report.recorded_at && Array.isArray(review.report.shifts)));
  }

  const hints = {
    void_notes: "추가 보이드 · 사유", missing: "물품 · 남은 수량", restocked: "채운 물품",
    needs: "필요한 물품 · 전달 사항"
  };

  function voidLines(voids) {
    return voids.map(entry => {
      const item = entry.name_ko?.trim() || entry.name_en?.trim() || "메뉴";
      const count = Number(entry.quantity) > 1 ? " x" + Number(entry.quantity) : "";
      const reason = entry.reason?.trim();
      return [entry.table, item + count, reason && "(" + reason + ")"].filter(Boolean).join(" ");
    }).join("\n");
  }

  function noteSections(values) {
    return Object.entries(closingNoteTitles)
      .filter(([key]) => values[key]?.trim())
      .map(([key, title]) => "- " + title + "\n" + values[key].trim()).join("\n\n");
  }

  // Use the ledger date even after midnight or on a device in another time zone.
  // Build the shared text from an explicit list, never from the entire closing sheet.
  function summaryText(businessDate, voids, values) {
    const date = new Date(businessDate + "T00:00:00Z");
    const weekday = "일월화수목금토"[date.getUTCDay()] + "요일";
    const stamp = (date.getUTCMonth() + 1) + "/" + date.getUTCDate() + " " + weekday;
    const combined = [voidLines(voids), values.void_notes.trim()].filter(Boolean).join("\n");
    return stamp + "\n\n" + noteSections({ ...values, void_notes: combined || "없음" });
  }

  async function show(day, noteKey) {
    let review = day.close_review;
    if (!canPrepareClosing(day) || !validReview(review) || (noteKey && !Object.hasOwn(closingNoteTitles, noteKey))) {
      return queenMessage("마감 조회 실패", "새로고침해 주세요.");
    }
    const dialog = document.createElement("dialog");
    dialog.className = noteKey ? "queen-close qc-editor" : "queen-close";
    dialog.lang = "ko";
    dialog.setAttribute("aria-labelledby", "qc-title");
    const keys = Object.keys(closingNoteTitles);
    const fields = keys.map(key => `
      <label ${noteKey && noteKey !== key ? "hidden" : ""}>
        ${noteKey ? "" : key === "void_notes" ? "추가 보이드" : closingNoteTitles[key]}
        <textarea data-${key.replace("_", "-")} name="${key}" rows="${noteKey ? 6 : 2}" maxlength="4000"
          aria-label="${closingNoteTitles[key]}" placeholder="${hints[key]}"></textarea>
      </label>`).join("");
    dialog.innerHTML = `
      <header>
        <div><small></small><h2 id="qc-title" tabindex="-1" autofocus>${noteKey ? closingNoteTitles[noteKey] : "마감 준비"}</h2></div>
        <button type="button" data-back aria-label="돌아가기">×</button>
      </header>
      <div class="qc-body">
        <div class="qc-floor" ${noteKey ? "hidden" : ""}><strong></strong>
          ${noteKey ? "" : '<button type="button" data-refresh>새로고침</button>'}</div>
        <div class="qc-summary" ${noteKey ? "hidden" : ""}>
          <div class="qc-line">
            <h3>마감 요약</h3>
            <button type="button" data-edit-notes aria-controls="qc-fields" aria-expanded="false">메모 수정</button>
            <button type="button" data-copy aria-live="polite">복사</button>
          </div>
          <pre class="qc-summary-text" tabindex="0" aria-label="복사할 내용"></pre>
        </div>
        <div class="qc-notes" id="qc-fields" ${noteKey ? "" : "hidden"}>${fields}</div>
        <details class="qc-handover" hidden><summary>이전 인수인계</summary><p></p></details>
        <section ${noteKey ? "hidden" : ""}>
          <div class="qc-line"><h3>근무 서버</h3><button type="button" data-add aria-haspopup="dialog">＋ 서버 추가</button></div>
          <div class="qc-shifts"></div>
          <div class="qc-time">
            ${timeField("close", "마감 시간")}
            <button type="button" data-now>지금</button>
            <p>미입력 시 확정 시각</p>
          </div>
        </section>
        <div class="qc-review"></div>
      </div>
      <footer>
        <p role="status" aria-live="polite"></p>
        <div class="qc-actions">
          ${noteKey ? '<button type="button" data-refresh>새로고침</button>' : ""}
          <button type="button" data-save>${noteKey ? "저장" : "임시 저장"}</button>
          <button type="button" data-final ${noteKey ? "hidden" : ""}>마감 확정</button>
        </div>
      </footer>`;
    const el = selector => dialog.querySelector(selector);
    const inputs = Object.fromEntries(keys.map(key => [key, el(`textarea[name="${key}"]`)]));
    const values = () => Object.fromEntries(keys.map(key => [key, inputs[key].value]));
    const preview = el(".qc-summary-text");
    const copy = el("[data-copy]");
    const edit = el("[data-edit-notes]");
    const time = el("[data-close]");
    const shifts = el(".qc-shifts");
    const status = el("[role=status]");
    const final = el("[data-final]");
    const save = el("[data-save]");
    const refresh = el("[data-refresh]");
    let dirty = false;
    let busy = false;
    let outcome = "";
    let conflict = false;
    const message = (text, error = false) => {
      status.textContent = text;
      status.classList.toggle("qc-warning", error);
    };
    function updateControls() {
      el(".qc-body").inert = busy;
      el("[data-back]").disabled = busy;
      el("[data-add]").disabled = shifts.children.length >= 50;
      final.disabled = !!noteKey || busy || conflict || !review.clear_floor;
      save.disabled = busy || conflict;
      refresh.disabled = busy;
    }
    function renderPreview() {
      if (noteKey) return;
      preview.textContent = summaryText(day.business_date, review.voids, values());
      copy.textContent = "복사";
    }
    edit.onclick = () => {
      const fields = el(".qc-notes");
      fields.hidden = !fields.hidden;
      edit.setAttribute("aria-expanded", String(!fields.hidden));
      edit.textContent = fields.hidden ? "메모 수정" : "접기";
      if (!fields.hidden) fields.scrollIntoView({ block: "nearest" });
    };
    copy.onclick = async () => {
      if (busy || staffLocked) return;
      const text = preview.textContent;
      try {
        await navigator.clipboard.writeText(text);
        if (dialog.open && preview.textContent === text) copy.textContent = "복사됨";
      } catch {
        if (!dialog.open || staffLocked) return;
        preview.focus();
        window.getSelection().selectAllChildren(preview);
        let copied = false;
        try { copied = document.execCommand?.("copy"); } catch { /* Leave the text selected for manual copy. */ }
        if (copied) {
          window.getSelection().removeAllRanges();
          copy.textContent = "복사됨";
        } else {
          message("선택된 내용을 길게 눌러 복사하세요.", true);
        }
      }
    };
    function displayReview() {
      renderPreview();
      el(".qc-floor").classList.toggle("qc-blocked", !review.clear_floor);
      const where = review.tables.join(", ") || "테이블 또는 QR";
      el(".qc-floor strong").textContent = review.clear_floor ? "전체 테이블 종료"
        : where + " 종료 필요";
      el(".qc-review").innerHTML = `
        <details ${noteKey === "void_notes" ? "open" : ""}>
          <summary>보이드 내역 <b>${review.voids.length}건</b></summary>
          ${review.voids.length ? `<ul>${review.voids.map(entry => `
            <li><small>${clock(entry.at)} · ${escapeHtml(entry.table || "—")}</small>
              <strong>${escapeHtml(queenMenuName(entry))} × ${Number(entry.quantity)}</strong>
              <span>${escapeHtml(entry.reason || "사유 미기재")}</span></li>`).join("")}</ul>` : "<p>내역 없음</p>"}
        </details>
        <details ${noteKey === "missing" ? "open" : ""}>
          <summary>품절 <b>${review.sold_out.length}개</b></summary>
          <p>${review.sold_out.map(item => escapeHtml(queenMenuName(item))).join(" · ") || "품절 없음"}</p>
        </details>`;
      const reference = el(".qc-review");
      reference.hidden = !!noteKey && !["void_notes", "missing"].includes(noteKey);
      reference.firstElementChild.hidden = noteKey === "missing";
      reference.lastElementChild.hidden = noteKey === "void_notes";
    }
    let savedNeeds;
    function fill() {
      const report = closingNotesForDisplay(review.report);
      for (const key of keys) inputs[key].value = report?.[key] || "";
      savedNeeds = inputs.needs.value;
      setTime(time, clock(report?.closed_at));
      const rows = report?.shifts.length ? report.shifts : [{}];
      shifts.replaceChildren(...rows.map(shiftRow));
      dirty = conflict = false;
      refresh.textContent = "새로고침";
      message(report ? clock(report.updated_at) + " 임시 저장" : "");
    }
    const prior = closingNotesForDisplay(day.handover);
    if (!noteKey && prior && noteSections(prior)) {
      el(".qc-handover").hidden = false;
      el(".qc-handover summary").textContent += " · " + prior.business_date;
      el(".qc-handover p").textContent = noteSections(prior);
    }
    const caption = dayBranch + " · " + day.business_date;
    el("header small").textContent = caption;
    fill();
    displayReview();
    updateControls();

    function changed() {
      dirty = true;
      if (!conflict) message("저장 전");
    }
    dialog.addEventListener("input", event => {
      if (event.target.matches("textarea")) renderPreview();
      changed();
    });
    dialog.addEventListener("click", event => {
      const field = event.target.closest(".qc-time-field");
      if (field && !busy && !staffLocked) pickTime(field, day.business_date);
    });
    el("[data-add]").onclick = () => {
      if (busy || staffLocked || shifts.children.length >= 50) return;
      const blank = shifts.querySelector('[data-name][value=""]');
      if (blank) return pickServer(blank, review.servers || []);
      const row = shiftRow();
      shifts.append(row);
      updateControls();
      pickServer(row.querySelector("[data-name]"), review.servers || [], () => {
        row.remove();
        updateControls();
      });
    };
    shifts.onclick = event => {
      if (busy || staffLocked) return;
      const field = event.target.closest("[data-name]");
      if (field) return pickServer(field, review.servers || []);
      if (!event.target.closest("[data-remove]")) return;
      event.target.closest(".qc-shift").remove();
      changed();
      updateControls();
    };
    el("[data-now]").onclick = () => {
      setTime(time, clock(Date.now()));
      changed();
    };
    async function dismiss() {
      if (busy || staffLocked) return;
      if (!dirty || await queenMessage("저장 없이 나갈까요?", "수정 내용이 사라집니다.", "나가기")) dialog.close();
    }
    el("[data-back]").onclick = dismiss;
    dialog.oncancel = event => { event.preventDefault(); void dismiss(); };

    function failed(error) {
      const reason = error?.rpcReason || error?.message || "";
      if (/DAY_REPORT_CHANGED/.test(reason)) {
        conflict = true;
        refresh.textContent = "최신본 열기";
        message("다른 기기에서 변경됨. 복사 후 최신본을 여세요.", true);
      } else if (/BUSINESS_DAY_TABLES_(ACTIVE|CHANGED)/.test(reason)) {
        review.clear_floor = false;
        review.tables = [];
        displayReview();
        message("테이블과 QR을 먼저 종료하세요.", true);
      } else if (/BUSINESS_DAY_BALANCE_REMAINING/.test(reason)) {
        message("미결제 내역을 확인하세요.", true);
      } else if (/INVALID_SHIFT_TIME/.test(reason)) {
        message("근무·마감 시간 확인 필요", true);
      } else if (/BUSINESS_DATE_CHANGED/.test(reason)) {
        conflict = true;
        message("마감 또는 영업일 변경. 입력 내용을 복사하세요.", true);
      } else {
        message("저장 여부 불명. 새로고침해 주세요.", true);
      }
    }
    refresh.onclick = async () => {
      if (busy || staffLocked) return;
      busy = true;
      updateControls();
      try {
        const latest = await refreshBusinessDay({ review: true });
        if (staffLocked) return;
        if (!latest) throw new Error("Unavailable");
        if (!canPrepareClosing(latest) || latest.id !== day.id) throw new Error("BUSINESS_DATE_CHANGED");
        if (!validReview(latest.close_review)) throw new Error("Unavailable");
        const newer = latest.close_review.report?.revision !== review.report?.revision;
        if (newer && dirty && !await queenMessage("최신 저장본을 열까요?",
          "저장 전 내용이 사라집니다.", "최신본 열기")) {
          return failed(new Error("DAY_REPORT_CHANGED"));
        }
        review = latest.close_review;
        if (newer) fill();
        else if (!conflict) message("새로고침 완료");
        displayReview();
      } catch (error) {
        failed(error);
      } finally {
        busy = false;
        updateControls();
      }
    };
    async function submit(finalize) {
      if (busy || staffLocked || conflict || (finalize && (noteKey || !review.clear_floor))) return;
      const rows = readShifts(shifts, finalize);
      if (!rows) return message("이름과 출퇴근 시간을 확인하세요.", true);
      // The RPC requires both keys. Preserve untouched legacy fields even if
      // together they exceed a single field's limit. Edits replace both.
      const report = { ...values(), notes: "", closed_at: time.value, shifts: rows };
      if (review.report?.notes && report.needs === savedNeeds) {
        report.needs = review.report.needs || "";
        report.notes = review.report.notes;
      } else if (Array.from(report.needs).length > 4000) {
        return message("‘더 있으면 좋은 것’은 4,000자까지 저장할 수 있어요.", true);
      }
      busy = true;
      updateControls();
      message(finalize ? "마감 중…" : "임시 저장 중…");
      const revision = review.report?.revision || 0;
      try {
        const result = await callQueenDiningRpc("save_queen_closing", {
          p_branch: QR_STORE, p_business_day_id: day.id, p_revision: revision, p_finalize: finalize,
          p_report: report
        });
        if (staffLocked) return;
        if (result?.business_day_id !== day.id || result.revision !== revision + 1
            || Boolean(result.recorded_at) !== finalize) throw new Error("Unexpected report");
        outcome = finalize ? "closed" : "saved";
        dialog.close();
      } catch (error) {
        failed(error);
        busy = false;
        updateControls();
      }
    }
    final.onclick = () => submit(true);
    save.onclick = () => submit(false);
    document.body.append(dialog);
    await new Promise(resolve => {
      dialog.addEventListener("close", resolve, { once: true });
      dialog.showModal();
    });
    dialog.remove();
    if (staffLocked || !outcome) return;
    if (outcome === "closed") {
      await Promise.allSettled([refreshBusinessDay(), refreshDiningRequests()]);
      if (!staffLocked) await queenMessage("마감 완료", caption);
    } else {
      await refreshBusinessDay();
    }
  }

  return { show };
})();
