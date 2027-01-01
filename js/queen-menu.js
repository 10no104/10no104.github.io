// Queen's notes and order editor share one branch menu and its revision.
const queenMenuNotes = (() => {
  const view = document.querySelector('[data-view="notes"]');
  const toggle = document.getElementById("toggleMenuNotes");
  const panel = document.getElementById("menuNotesPanel");
  const list = document.getElementById("menuNotesList");
  const search = document.getElementById("menuNotesSearch");
  const refresh = document.getElementById("menuNotesRefresh");
  const status = document.getElementById("menuNotesStatus");
  let saveError = "";

  function visible() {
    return view.classList.contains("is-active");
  }

  function render() {
    if (!visible() || staffLocked) return;
    const items = state.staffMenuItems;
    const ready = state.staffMenuLoaded && items.every(item => typeof item.sold_out === "boolean");
    const error = saveError || (state.staffMenuError ? "메뉴 조회 실패. 새로고침해 주세요."
      : state.staffMenuLoaded && !ready ? "품절 상태 확인 실패" : "");
    const soldOut = ready ? items.filter(item => item.sold_out) : [];
    document.getElementById("soldOutCount").textContent = ready ? soldOut.length : "—";
    if (panel.hidden) return;
    // The shared order search returns the whole menu for an empty or punctuation-only query.
    const searching = /[a-z0-9\u1100-\u11ff]/i.test(search.value.normalize("NFKD"));
    const rows = ready && searching ? DiningMenuSearch.filter(items, search.value) : soldOut;
    status.classList.toggle("is-error", Boolean(error));
    status.textContent = error || (!ready ? "불러오는 중…" : rows.length ? ""
      : !items.length ? "등록된 메뉴 없음"
      : searching ? "검색 결과 없음"
      : "품절 없음");
    const focused = document.activeElement?.dataset?.stockId;
    list.innerHTML = rows.map(item => {
      const name = queenMenuName(item, `Menu ${item.id}`);
      const secondary = DiningMenuSearch.secondary(item, name, search.value, state.menuLanguage, true);
      const action = item.sold_out ? "품절 해제" : "품절 추가";
      return `<li${item.sold_out ? ' class="is-sold-out"' : ""}>
        <div><strong>${escapeHtml(name)}</strong>
        ${secondary ? `<small>${escapeHtml(secondary)}</small>` : ""}</div>
        <button type="button" data-stock-id="${item.id}" aria-label="${escapeHtml(name)} ${action}"
          ${state.staffMenuBusy || state.staffMenuError ? "disabled" : ""}>${action}</button>
      </li>`;
    }).join("");
    if (focused) list.querySelector(`[data-stock-id="${focused}"]`)?.focus({ preventScroll: true });
  }

  function setBusy(busy) {
    refresh.disabled = busy;
    list.inert = busy;
    list.setAttribute("aria-busy", String(busy));
  }

  function setExpanded(expanded) {
    panel.hidden = !expanded;
    toggle.setAttribute("aria-expanded", String(expanded));
    if (expanded) render();
  }

  function show() {
    setExpanded(false);
    reload();
  }

  function reload() {
    search.value = "";
    if (!visible() || !staffAppStarted || staffLocked) return;
    saveError = "";
    render();
    void loadDiningStaffMenu({ force: true });
  }

  async function save(button) {
    if (!button || staffLocked || state.staffMenuBusy || state.staffMenuError) return;
    const item = state.staffMenuItems.find(row => row.id === Number(button.dataset.stockId));
    if (!item || typeof item.sold_out !== "boolean") return;
    const soldOut = !item.sold_out;
    const query = search.value;
    saveError = "";
    state.staffMenuBusy = true;
    setBusy(true);
    button.textContent = "저장 중…";
    try {
      const saved = await callQueenDiningRpc("set_queen_menu_sold_out", {
        p_branch: QR_STORE, p_menu_id: item.id, p_sold_out: soldOut, p_business_date: getBusinessDateValue()
      });
      if (staffLocked) return;
      if (saved !== soldOut) throw new Error("Menu status not confirmed");
      item.sold_out = saved;
      if (search.value === query) search.value = "";
      // The last revision no longer describes our local menu.
      state.staffMenuRevision = "";
      state.staffMenuCheckedAt = 0;
      if (saved) state.soldOutMenuIds.add(item.id);
      else state.soldOutMenuIds.delete(item.id);
      renderDiningRequests();
    } catch (error) {
      saveError = /BUSINESS_DATE_CHANGED/.test(error.message) ? "영업일이 바뀌었습니다. 날짜를 확인해 주세요."
        : "저장 여부를 확인하지 못했습니다. 새로고침 후 다시 확인해 주세요.";
    } finally {
      state.staffMenuBusy = false;
      setBusy(false);
      render();
    }
  }

  search.addEventListener("input", render);
  toggle.addEventListener("click", () => setExpanded(panel.hidden));
  refresh.addEventListener("click", reload);
  list.addEventListener("click", event => save(event.target.closest("[data-stock-id]")));

  function openingReview(items) {
    const review = document.createElement("section");
    review.className = "opening-menu";
    review.innerHTML = `<h4>전날 품절 메뉴 <b>${items.length}</b></h4>
      ${items.map(item => `<fieldset>
        <legend>${escapeHtml(queenMenuName(item))}</legend>
        <label><input type="radio" name="${item.id}" value="yes" required>판매 가능</label>
        <label><input type="radio" name="${item.id}" value="no" checked required>품절</label>
      </fieldset>`).join("")}`;
    return review;
  }

  return { visible, render, show, setBusy, openingReview };
})();
