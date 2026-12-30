// Shared by Queen reservations and the dining floor. Escape and backdrop taps
// always cancel. Each message owns its result, even above another open dialog.
function queenMessage(title, message, action = "", fields = null) {
  const dialog = document.createElement("dialog");
  dialog.className = "order-dialog queen-message";
  dialog.setAttribute("aria-label", title);
  dialog.innerHTML = `<form method="dialog">
    <h3 autofocus tabindex="-1"></h3>
    <p></p>
    <div class="dialog-actions">
      <button type="button" data-dismiss>Cancel</button>
      <button type="submit" value="accept" class="is-primary"></button>
    </div>
  </form>`;
  dialog.querySelector("h3").textContent = title;
  dialog.querySelector("p").textContent = message;
  if (fields) dialog.querySelector(".dialog-actions").before(fields);
  dialog.querySelector(".is-primary").textContent = action || "OK";
  if (!action) dialog.querySelector("[data-dismiss]").remove();
  dialog.addEventListener("click", event => {
    if (event.target === dialog || event.target.closest("[data-dismiss]")) dialog.close();
  });
  return new Promise(resolve => {
    dialog.addEventListener("close", () => {
      dialog.remove();
      resolve(dialog.returnValue === "accept");
    }, { once: true });
    document.body.append(dialog);
    dialog.showModal();
  });
}

// Queen keeps its quick-add form, table picker, and branch-specific alerts.
function bindQueenReservations({ state, branch, staffToken, currentToken, renewToken, onDenied, sync, selectDate, editTable, remove, pending, refresh, reset }) {
  const list = document.getElementById("reservationList");
  const editor = document.getElementById("reservationEditor");
  const editError = document.getElementById("reservationEditError");
  const adminLink = document.getElementById("queenKingLogin");
  let adminToken = "";
  let saving = false;

  const dashboard = ReservationAPI.dashboard(branch);
  let stopWatch;
  let nextExpiryCheck = 0;
  let firstExpiry = 0;

  function watch(client) {
    stopWatch?.();
    stopWatch = ReservationAPI.watch(client, [branch], () => {
      dashboard.invalidate();
      refresh();
    });
  }

  // Branch Queen shares the King password session. Dining Queen supplies
  // the authenticated, branch-restricted client when its PIN gate opens.
  if (!staffToken && window.supabase) {
    const client = window.supabase.createClient(ReservationAPI.url, ReservationAPI.apikey);
    client.auth.onAuthStateChange((event, session) => {
      const next = session?.access_token || "";
      if (event === "TOKEN_REFRESHED" && next && adminToken) {
        adminToken = next;
        return;
      }
      if (next === adminToken && next) return;
      adminToken = next;
      adminLink.hidden = Boolean(adminToken);
      stopWatch?.();
      stopWatch = null;
      dashboard.clear();
      setTimeout(() => {
        if (next !== adminToken) return;
        reset();
        if (next) {
          watch(client);
          void refresh();
        }
      }, 0);
    });
  }

  function stop() {
    stopWatch?.();
    stopWatch = null;
    dashboard.clear();
    reset();
  }

  async function fetchRows() {
    let accessToken = token();
    if (!accessToken) return [];
    const read = async () => {
      const load = () => dashboard.read(accessToken, null, Boolean(state.trashMode));
      try {
        return await load();
      } catch (error) {
        // Mobile network handoffs can interrupt fetch before any HTTP response.
        // Only replay the list read, never a reservation change.
        if (error.status || !["TypeError", "TimeoutError"].includes(error.name)
            || document.hidden || !navigator.onLine) throw error;
        await new Promise(resolve => setTimeout(resolve, 700));
        if (document.hidden || !navigator.onLine || token() !== accessToken) throw error;
        return load();
      }
    };
    try {
      if (currentToken) accessToken = await currentToken();
      let data;
      try {
        data = await read();
      } catch (error) {
        if (!error.denied) throw error;
        // A background tab may resume with an old token. Only replay this read.
        const next = token() !== accessToken ? token()
          : error.status === 401 && renewToken ? await renewToken() : null;
        if (!next || next === accessToken) throw error;
        accessToken = next;
        data = await read();
      }
      state.tableOptions = data.tables;
      firstExpiry = data.expiryCheckAt;
      return data.rows;
    } catch (error) {
      // Only the final failure is actionable. An initial 401 or lost connection
      // that recovered during this read should not be counted as a failed load.
      if (token()) window.ehwaReportError?.("reservation-dashboard", error);
      if (error.denied && token() === accessToken) {
        if (onDenied) onDenied();
        else stop();
        if (adminLink) adminLink.hidden = false;
      }
      throw error;
    }
  }

  async function expire() {
    if (Date.now() < firstExpiry || Date.now() < nextExpiryCheck || saving || !token()) return;
    nextExpiryCheck = Date.now() + 60000;
    try {
      const result = await ReservationAPI.staff(branch, "expire", {}, currentToken ? await currentToken() : token());
      if (result.changed) sync(await fetchRows());
    } catch (error) {
      console.error("Reservation expiry check failed", error);
    }
  }

  async function commit(action, item, fields = {}) {
    if (saving || !requireAccess()) return false;
    saving = true;
    try {
      const result = await ReservationAPI.staff(branch, action, {
        ...fields, id: item?.id, version: item?.version
      }, currentToken ? await currentToken() : token());
      if (!result.saved) throw new Error("Save failed");
      // A confirmed write is complete even if the following dashboard read fails.
      try {
        sync(await fetchRows());
      } catch {
        if (token()) {
          dashboard.invalidate();
          queenMessage("예약 저장 완료", "목록을 다시 불러오고 있습니다. 같은 예약을 다시 저장하지 마세요.");
        }
      }
      return true;
    } catch (error) {
      if (error.message === "changed") {
        queenMessage("예약 안내", "예약이 변경되었습니다. 최신 내용을 확인해 주세요.");
        try { sync(await fetchRows()); } catch { /* The next refresh will retry. */ }
      } else if (error.message === "duplicate") {
        queenMessage("예약 안내", "이미 같은 예약이 있습니다.");
      } else {
        queenMessage("예약 안내", "저장을 확인하지 못했습니다. 로그인과 입력 내용을 확인해 주세요.");
      }
      return false;
    } finally {
      saving = false;
    }
  }

  function token() {
    return staffToken ? staffToken() : adminToken;
  }

  function requireAccess() {
    if (token()) return true;
    queenMessage("예약 안내", staffToken ? "직원 로그인이 필요합니다." : "King에서 관리자 로그인 후 다시 시도해 주세요.");
    return false;
  }

  function render(item, smsBody) {
    return ReservationUI.renderReservationCard({
      ...item, branch: item.branchKey === "uptown" ? "업타운" : "다운타운"
    }, false, true, smsBody);
  }

  function setBusy(button, busy) {
    saving = busy;
    if (busy) button.setAttribute("aria-busy", "true");
    else button.removeAttribute("aria-busy");
    document.querySelectorAll("#reservationEditor :is(button, input, textarea), #reservationList button")
      .forEach((control) => { control.disabled = busy; });
  }

  async function save(item, operation, button, edits) {
    if (saving || !requireAccess()) return;
    const error = edits ? editError : button.closest("article").querySelector(".reservation-error");
    error.textContent = "";
    setBusy(button, true);
    try {
      const result = await ReservationUI.writeReservation({
        item, operation, edits, readRows: fetchRows, accessToken: currentToken ? await currentToken() : token()
      });
      if (!token()) return;
      if (result.refreshError) {
        dashboard.invalidate();
        if (edits && result.applied) editor.close();
        if (result.applied) queenMessage("예약 저장 완료", "목록을 다시 불러오고 있습니다. 같은 예약을 다시 저장하지 마세요.");
        else queenMessage("예약 안내", "다른 곳에서 변경된 예약입니다. 목록을 새로고침해 주세요.");
        return;
      }
      if (edits) editor.close();
      const saved = result.rows.find((row) => row.key === item.key);
      if (result.applied && saved && edits && !state.trashMode && state.selectedDate) selectDate(saved);
      sync(result.rows);
      if (!result.applied) queenMessage("예약 안내", "예약이 변경되었습니다. 최신 내용을 확인해 주세요.");
    } catch (reason) {
      error.textContent = reason.message === "duplicate" ? "이미 같은 예약이 있습니다." : "저장을 확인하지 못했습니다. 로그인과 연결을 확인한 뒤 다시 시도해 주세요.";
    } finally {
      setBusy(button, false);
    }
  }

  editor.addEventListener("cancel", (event) => {
    if (saving) event.preventDefault();
  });
  list.addEventListener("click", (event) => {
    const button = event.target.closest("button");
    const key = button?.closest("[data-reservation-key]")?.dataset.reservationKey;
    if (!key || saving) return;
    const item = state.reservations.find((row) => row.key === key);
    if (!item) return;
    if (button.hasAttribute("data-pending")) return pending();
    if (button.hasAttribute("data-reply")) {
      return ReservationUI.toggleContactStatus(item, action => save(item, action, button));
    }
    switch (button.dataset.reservationAction) {
      case "edit":
        ReservationUI.openReservationEditor({
          ...item, branch: item.branchKey === "uptown" ? "업타운" : "다운타운"
        }, (edits) => save(item, "edit", document.getElementById("reservationEditSave"), edits));
        break;
      case "release":
      case "restore":
        void save(item, button.dataset.reservationAction, button);
        break;
      case "remove":
        if (requireAccess()) remove(item);
        break;
      case "tables":
        editTable(item);
        break;
    }
  });
  return {
    render, token, requireAccess, fetchRows, commit, expire, watch, stop, isSaving: () => saving,
    hasHistory: dashboard.hasHistory,
    live: () => Boolean(stopWatch?.connected()),
    canSkipPoll: () => token() && stopWatch?.connected() && dashboard.recentlyChecked()
      && (!state.trashMode || dashboard.hasHistory())
  };
}
