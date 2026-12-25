// Queen's notes and order editor share one branch menu and its revision.
const queenMenuNotes = (() => {
  const view = document.querySelector('[data-view="notes"]');
  const panel = view.querySelector('[data-note-panel="menu"]');
  const list = document.getElementById("menuNotesList");
  const search = document.getElementById("menuNotesSearch");
  const category = document.getElementById("menuNotesCategory");
  const only = document.getElementById("menuNotesOnly");
  const refresh = document.getElementById("menuNotesRefresh");
  const status = document.getElementById("menuNotesStatus");
  let saveError = "";
  let lastMenu;

  function visible() {
    return !panel.hidden && view.classList.contains("is-active");
  }

  function render() {
    if (!visible() || staffLocked) return;
    const items = state.staffMenuItems;
    const ready = state.staffMenuLoaded && items.every(item => typeof item.sold_out === "boolean");
    const error = saveError || (state.staffMenuError ? "메뉴를 가져오지 못했습니다. 새로고침해 주세요."
      : state.staffMenuLoaded && !ready ? "품절 관리 기능을 사용할 수 없습니다. 잠시 후 새로고침해 주세요." : "");
    document.getElementById("soldOutCount").textContent = ready ? items.filter(item => item.sold_out).length : "—";
    if (lastMenu !== items) {
      const selected = category.value;
      const groups = new Set(items.map(item => item.category || "Uncategorized"));
      category.replaceChildren(new Option("전체 메뉴", "All"),
        ...Array.from(groups, group => new Option(group, group)));
      if (groups.has(selected)) category.value = selected;
      lastMenu = items;
    }
    const onlyOut = only.getAttribute("aria-pressed") === "true";
    const filtered = ready ? DiningMenuSearch.filter(items, search.value, category.value) : [];
    const rows = onlyOut ? filtered.filter(item => item.sold_out) : [...filtered];
    if (!search.value.trim() && !onlyOut) rows.sort((a, b) => Number(b.sold_out) - Number(a.sold_out));
    status.classList.toggle("is-error", Boolean(error));
    status.textContent = error || (!ready ? "메뉴를 불러오는 중…" : rows.length ? ""
      : !items.length ? "등록된 메뉴가 없습니다."
      : search.value.trim() || category.value !== "All" ? "조건에 맞는 메뉴가 없습니다."
      : "현재 품절된 메뉴가 없습니다.");
    const focused = document.activeElement?.dataset?.stockId;
    list.innerHTML = rows.map(item => {
      const name = queenMenuName(item, `Menu ${item.id}`);
      const secondary = state.menuLanguage === "ko" ? item.name_en : item.name_ko;
      const action = item.sold_out ? "품절 해제" : "품절 표시";
      return `<li${item.sold_out ? ' class="is-sold-out"' : ""}>
        <div><strong>${escapeHtml(name)}</strong>
        ${secondary && secondary !== name ? `<small>${escapeHtml(secondary)}</small>` : ""}</div>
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

  function show() {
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

  view.querySelectorAll("[data-note-tab]").forEach(tab => tab.addEventListener("click", () => {
    view.querySelectorAll("[data-note-tab]").forEach(other => other.setAttribute("aria-pressed", String(other === tab)));
    view.querySelectorAll("[data-note-panel]").forEach(section => {
      section.hidden = section.dataset.notePanel !== tab.dataset.noteTab;
    });
    show();
  }));
  search.addEventListener("input", render);
  category.addEventListener("change", render);
  only.addEventListener("click", () => {
    only.setAttribute("aria-pressed", String(only.getAttribute("aria-pressed") !== "true"));
    render();
  });
  refresh.addEventListener("click", show);
  list.addEventListener("click", event => save(event.target.closest("[data-stock-id]")));

  function openingReview(items) {
    const review = document.createElement("section");
    review.className = "opening-menu";
    review.innerHTML = `<h4 lang="ko">지난 영업일에 재료가 없던 메뉴입니다. 오늘은 가능한가요?</h4>
      <p>Which items are back in stock today?</p>
      ${items.map(item => `<fieldset>
        <legend>${escapeHtml(queenMenuName(item))}</legend>
        <label><input type="radio" name="${item.id}" value="yes" required>Available · 가능</label>
        <label><input type="radio" name="${item.id}" value="no" required>Still out · 품절</label>
      </fieldset>`).join("")}`;
    return review;
  }

  return { visible, render, show, setBusy, openingReview };
})();
