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

  function shiftRow(shift = {}) {
    const row = document.createElement("div");
    row.className = "qc-shift";
    row.innerHTML = `
      <label>서버 이름<input type="text" data-name maxlength="80" autocomplete="off" placeholder="Server"></label>
      <label>출근<input type="time" data-start></label>
      <label>퇴근<input type="time" data-end></label>
      <button type="button" data-remove aria-label="근무자 삭제">×</button>`;
    row.querySelector("[data-name]").value = shift.name || "";
    row.querySelector("[data-start]").value = clock(shift.start);
    row.querySelector("[data-end]").value = clock(shift.end);
    return row;
  }

  function readShifts(container, final) {
    const rows = [];
    for (const row of container.children) {
      const [who, from, to] = row.querySelectorAll("input");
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

  async function show(day) {
    let review = day.close_review;
    if (!canPrepareClosing(day) || !validReview(review)) {
      return queenMessage("마감 정보를 불러오지 못했습니다", "새로고침 후 다시 시도해 주세요.");
    }
    const dialog = document.createElement("dialog");
    dialog.className = "queen-close";
    dialog.setAttribute("aria-labelledby", "qc-title");
    dialog.innerHTML = `
      <header>
        <div><small></small><h2 id="qc-title" tabindex="-1" autofocus>마감 준비 · Close day</h2></div>
        <button type="button" data-back aria-label="돌아가기">×</button>
      </header>
      <div class="qc-body">
        <div class="qc-floor"><strong></strong><button type="button" data-refresh>새로고침</button></div>
        <details class="qc-handover" hidden><summary>지난 근무 인수인계</summary><p></p></details>
        <div class="qc-notes">
          <label>필요한 것 · Restock<textarea data-needs rows="3" maxlength="4000"
            placeholder="부족한 재고, 발주할 물품과 수량"></textarea></label>
          <label>특이사항 · 인수인계<textarea data-notes rows="3" maxlength="4000"
            placeholder="분실물, 다음 서버에게 전할 내용"></textarea></label>
        </div>
        <section>
          <div class="qc-line"><h3>근무 서버</h3><button type="button" data-add>＋ 서버 추가</button></div>
          <div class="qc-shifts"></div>
          <div class="qc-time">
            <label>마감 시간<input type="time" data-close></label>
            <button type="button" data-now>지금</button>
            <p>비워 두면 마감 확정 시각으로 기록돼요.<br>토론토 기준 00:00~05:59는 다음 날이에요.</p>
          </div>
        </section>
        <div class="qc-review"></div>
      </div>
      <footer>
        <p role="status" aria-live="polite"></p>
        <div class="qc-actions">
          <button type="button" data-save>임시 저장</button>
          <button type="button" data-final>마감 확정</button>
        </div>
      </footer>`;
    const el = selector => dialog.querySelector(selector);
    const needs = el("[data-needs]");
    const notes = el("[data-notes]");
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
      final.disabled = busy || conflict || !review.clear_floor;
      save.disabled = busy || conflict;
    }
    function displayReview() {
      el(".qc-floor").classList.toggle("qc-blocked", !review.clear_floor);
      const where = review.tables.join(", ") || "테이블 또는 QR";
      el(".qc-floor strong").textContent = review.clear_floor ? "모든 테이블 종료 완료"
        : where + " 사용 중 · 종료 후 마감 가능";
      el(".qc-review").innerHTML = `
        <details ${review.voids.length ? "open" : ""}>
          <summary>오늘 Void <b>${review.voids.length}건</b></summary>
          ${review.voids.length ? `<ul>${review.voids.map(entry => `
            <li><small>${clock(entry.at)} · ${escapeHtml(entry.table || "—")}</small>
              <strong>${escapeHtml(queenMenuName(entry))} × ${Number(entry.quantity)}</strong>
              <span>${escapeHtml(entry.reason || "사유 미기재")}</span></li>`).join("")}</ul>` : "<p>Void 내역이 없습니다.</p>"}
        </details>
        <details ${review.sold_out.length ? "open" : ""}>
          <summary>현재 품절 <b>${review.sold_out.length}개</b></summary>
          <p>${review.sold_out.map(item => escapeHtml(queenMenuName(item))).join(" · ") || "품절 메뉴가 없습니다."}</p>
        </details>`;
    }
    function fill() {
      const report = review.report;
      needs.value = report?.needs || "";
      notes.value = report?.notes || "";
      time.value = clock(report?.closed_at);
      const rows = report?.shifts.length ? report.shifts : [{}];
      shifts.replaceChildren(...rows.map(shiftRow));
      dirty = conflict = false;
      refresh.textContent = "새로고침";
      message(report ? clock(report.updated_at) + " 임시 저장됨 · 이어서 수정할 수 있어요."
        : "임시 저장하면 영업 중에도 다시 열어 수정할 수 있어요.");
    }
    const prior = day.handover;
    if (prior?.needs || prior?.notes) {
      el(".qc-handover").hidden = false;
      el(".qc-handover summary").textContent += " · " + prior.business_date;
      el(".qc-handover p").textContent = [prior.needs && "필요한 것\n" + prior.needs,
        prior.notes && "특이사항\n" + prior.notes].filter(Boolean).join("\n\n");
    }
    el("header small").textContent = branchLabel + " · " + day.business_date;
    displayReview();
    fill();
    updateControls();

    function changed() {
      dirty = true;
      if (!conflict) message("저장 전 · 계속 영업하려면 임시 저장을 눌러 주세요.");
    }
    dialog.addEventListener("input", changed);
    el("[data-add]").onclick = () => {
      if (shifts.children.length >= 50) return;
      const row = shiftRow();
      shifts.append(row);
      row.querySelector("input").focus();
      updateControls();
    };
    shifts.onclick = event => {
      if (!event.target.closest("[data-remove]")) return;
      event.target.closest(".qc-shift").remove();
      changed();
      updateControls();
    };
    el("[data-now]").onclick = () => {
      time.value = clock(Date.now());
      changed();
    };
    async function dismiss() {
      if (busy || staffLocked) return;
      if (!dirty || await queenMessage("작성한 내용을 지울까요?", "저장하려면 취소하고 임시 저장을 눌러 주세요.", "저장 없이 나가기")) dialog.close();
    }
    el("[data-back]").onclick = dismiss;
    dialog.oncancel = event => { event.preventDefault(); void dismiss(); };

    function failed(error) {
      const reason = error?.rpcReason || error?.message || "";
      if (/DAY_REPORT_CHANGED/.test(reason)) {
        conflict = true;
        refresh.textContent = "최신본 열기";
        message("다른 기기에서 저장했어요. 입력 내용은 남아 있어요. 필요한 내용을 복사한 뒤 최신본을 열어 주세요.", true);
      } else if (/BUSINESS_DAY_TABLES_(ACTIVE|CHANGED)/.test(reason)) {
        review.clear_floor = false;
        review.tables = [];
        displayReview();
        message("열린 테이블이나 QR이 있어요. 임시 저장 후 테이블을 확인해 주세요.", true);
      } else if (/BUSINESS_DAY_BALANCE_REMAINING/.test(reason)) {
        message("결제 내역 확인이 필요합니다. 임시 저장 후 확인해 주세요.", true);
      } else if (/INVALID_SHIFT_TIME/.test(reason)) {
        message("출퇴근 시간과 마감 시간을 확인해 주세요.", true);
      } else if (/BUSINESS_DATE_CHANGED/.test(reason)) {
        conflict = true;
        message("영업일이 바뀌었거나 이미 마감됐어요. 입력 내용을 복사하고 영업일을 확인해 주세요.", true);
      } else {
        message("저장 상태를 확인할 수 없어요. 연결을 확인하고 새로고침해 주세요.", true);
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
          "현재 입력한 내용은 다른 기기에서 저장한 내용으로 바뀝니다.", "최신본 열기")) {
          return failed(new Error("DAY_REPORT_CHANGED"));
        }
        review = latest.close_review;
        if (newer) fill();
        else if (!conflict) message("테이블과 Void, 품절 목록을 새로고침했습니다.");
        displayReview();
      } catch (error) {
        failed(error);
      } finally {
        busy = false;
        updateControls();
      }
    };
    async function submit(finalize) {
      if (busy || staffLocked || conflict || (finalize && !review.clear_floor)) return;
      const rows = readShifts(shifts, finalize);
      if (!rows) return message("서버 이름과 출퇴근 시간을 확인해 주세요. 퇴근은 출근보다 늦어야 해요.", true);
      if (Array.from(dialog.querySelectorAll("input")).some(field => !field.validity.valid)) {
        return message("입력한 시간을 확인해 주세요.", true);
      }
      busy = true;
      updateControls();
      message(finalize ? "마감 중…" : "임시 저장 중…");
      const revision = review.report?.revision || 0;
      try {
        const result = await callQueenDiningRpc("save_queen_closing", {
          p_branch: QR_STORE, p_business_day_id: day.id, p_revision: revision, p_finalize: finalize,
          p_report: { needs: needs.value, notes: notes.value, closed_at: time.value, shifts: rows }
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
      if (!staffLocked) await queenMessage("마감 완료 · " + day.business_date, branchLabel + " 영업을 마감했습니다.");
    } else {
      await refreshBusinessDay();
    }
  }

  return { show };
})();
