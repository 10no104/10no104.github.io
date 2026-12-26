const KingFlavors = (() => {
  function create({ escapeHtml: esc, formatPrice, formatBranchLabel, numberBadge, openMenuEditor,
    saveBranchChanges, renderMenu, setMenuStatus, fallback, menuNamePreview }) {
    const el = id => document.getElementById(id);
    const dialog = el("flavorDialog");
    const list = el("flavorGroupList");
    const search = el("flavorSearch");
    const choices = el("flavorChoices");
    const memberList = el("flavorMembers");
    let panel, editor, original, members, selectedCover, candidates;

    // Keep the dialog's branch and row references intact across list refreshes.
    function context(branch, branchItems, numbers = new Map()) {
      const items = [...branchItems].sort((a, b) => numbers.get(a.id)?.number - numbers.get(b.id)?.number);
      return { branch, items, numbers, groups: MenuFlavors.groups(items) };
    }

    function render(selectedBranch, branchItems, menuNumbers) {
      panel = context(selectedBranch, branchItems, menuNumbers);
      const { branch, numbers, groups } = panel;
      list.innerHTML = groups.map((group, index) => {
        const available = group.members.filter(item => item.is_available);
        return `<article class="flavor-family" data-group-index="${index}">
          <header>
            <div><small>${esc(formatBranchLabel(branch))} · ${esc(group.members[0].category)} · ${available.length} / ${group.members.length}개 노출</small>
              <h3>${numberBadge(numbers.get(group.members[0].id)?.range)}${esc(group.nameKo)} <small>${esc(KingMenu.guestSummary(group))}</small></h3>
              <p>${esc(group.description)}</p>
            </div>
            ${group.members[0].commonGroupPartial || group.members[0].commonGroupConflict
              ? '<small class="catalog-common-note">지점마다 구성이 달라 묶음은 각 지점에서 편집하세요.</small>'
              : `<div class="segmented">
              <button type="button" class="pill-btn" data-group-edit>묶음 편집</button>
              <button type="button" class="pill-btn" data-add-existing>기존 메뉴 추가</button>
              <button type="button" class="pill-btn primary" data-flavor-add>새 메뉴 추가</button>
            </div>`}
          </header>
          <div class="flavor-strip">${group.members.map((item, i) => `
            <button class="flavor-tile" type="button" data-flavor-index="${i}">
              <img src="${esc(item.image_url || fallback)}" alt="" loading="lazy" />
              <small>${item === (group.cover || available[0]) ? "대표 사진 · " : ""}${item.is_available ? (item === available[0] ? "기본 선택" : "노출") : "숨김"} · ${esc(formatPrice(item.price))}</small>
              <b>${numberBadge(numbers.get(item.id)?.number)}${esc(item.name_ko)}</b>
              <span>${esc(KingMenu.guestSummary(item))}</span>
              <span>${esc(item.description)}</span>
              <strong>메뉴 편집</strong>
            </button>`).join("")}</div>
        </article>`;
      }).join("") || '<div class="empty-state">이 지점에는 등록된 묶음이 없습니다.</div>';
    }

    const numberOf = item => editor.numbers.get(item.id)?.number;
    const nameOf = item => item.name_ko || item.name_en || "이름 없음";

    function renderChoices() {
      const category = members[0]?.category || original?.members[0].category;
      const query = KingMenu.searchKey(search.value).replace(/^#/, "");
      candidates = editor.items.filter(item => {
        if (item.commonGroupConflict || members.includes(item) || (category && item.category !== category)) return false;
        if (item.flavor_group && item.flavor_group.id !== original?.id) return false;
        return !query || String(numberOf(item) ?? "").startsWith(query)
          || KingMenu.matchesItem(item, query) || (item.commonPeer && KingMenu.matchesItem(item.commonPeer, query));
      });
      el("flavorScope").textContent = category ? `${category} · ${candidates.length}개` : "첫 메뉴를 고르면 같은 카테고리만 표시됩니다.";
      choices.innerHTML = candidates.map(item => `
        <button type="button" class="flavor-choice" data-add-flavor="${esc(item.id)}">
          <span>
            <b>${numberBadge(numberOf(item))}${esc(nameOf(item))}</b>
            <small>${esc([KingMenu.guestSummary(item), item.category, item.label, formatPrice(item.price),
              item.is_available ? "" : "숨김"].filter(Boolean).join(" · "))}</small>
          </span>
          <strong>+ 추가</strong>
        </button>
      `).join("") || `<p>${query ? "검색 결과가 없습니다." : "추가할 수 있는 단일 메뉴가 없습니다."}</p>`;
    }

    function renderMembers() {
      const manual = el("flavorSort").value === "manual";
      if (!manual) members.sort(MenuFlavors.byPrice);
      el("flavorAutoCover").checked = !selectedCover;
      const sameMembers = original && members.length === original.members.length
        && members.every(item => original.members.includes(item));
      const firstNumber = sameMembers && numberOf(original.members[0]);
      el("flavorCount").textContent = `${members.length}개`;
      memberList.innerHTML = members.map((item, index) => `
        <div class="flavor-member" data-index="${index}" data-id="${esc(item.id)}">
          <label class="flavor-cover">
            <img src="${esc(item.image_url || fallback)}" alt="" />
            <span>${numberBadge(firstNumber ? firstNumber + index : numberOf(item))}${esc(nameOf(item))} · ${esc(formatPrice(item.price))} ${item.is_available ? "" : "(숨김)"}</span>
            <span class="flavor-cover-pick"><input type="radio" name="flavorCover" value="${index}"
              aria-label="${esc(nameOf(item))} 대표 사진" ${item === selectedCover ? "checked" : ""} /> 대표 사진</span>
          </label>
          ${manual ? `
            <button class="chip-btn" type="button" data-step="-1" aria-label="${esc(nameOf(item))} 위로" ${index ? "" : "disabled"}>↑</button>
            <button class="chip-btn" type="button" data-step="1" aria-label="${esc(nameOf(item))} 아래로" ${index === members.length - 1 ? "disabled" : ""}>↓</button>
          ` : ""}
          <button class="chip-btn" type="button" data-step="0" aria-label="${esc(nameOf(item))} 묶음에서 빼기">빼기</button>
        </div>`).join("") || "<p>함께 묶을 메뉴를 선택하세요.</p>";
      renderChoices();
      el("flavorStatus").textContent = members.length === 1 ? "메뉴가 두 개 이상 노출되면 손님에게 묶음으로 표시됩니다."
        : members.length && !sameMembers ? "현재 메뉴 번호입니다. 저장하면 묶음 순서대로 번호가 다시 매겨집니다." : "";
    }

    function openForMenu(branch, branchItems, menuNumbers, { groupId, item, add } = {}) {
      const source = context(branch, branchItems, menuNumbers);
      const group = source.groups.find(entry => entry.id === groupId);
      const initial = item && source.items.find(row => row.id === item.id && !row.flavor_group);
      if ((groupId && !group) || (!group && item && !initial)) {
        setMenuStatus("이 지점의 메뉴를 다시 불러온 뒤 선택하세요.", "error");
        return;
      }
      open(source, group, initial, add);
    }

    function open(source, group, initial, add) {
      editor = source;
      original = group;
      members = group ? [...group.members] : initial ? [initial] : [];
      selectedCover = members.find(item => item.flavor_group?.cover) || null;
      search.value = "";
      el("flavorSort").value = group?.sort || "price";
      const scope = editor.branch === "both" ? "두 지점" : formatBranchLabel(editor.branch);
      el("flavorTitle").textContent = scope + (group ? ` · ${group.nameKo} 묶음 편집` : " · 새 묶음 만들기");
      el("flavorKo").value = group?.nameKo || "";
      el("flavorEn").value = group?.nameEn || "";
      el("flavorRomanizedName").value = group?.romanizedName || "";
      el("flavorTranslationEn").value = group?.translationEn || "";
      updatePreview();
      el("flavorDescription").value = group?.description || "";
      el("ungroupFlavors").hidden = !group;
      renderMembers();
      dialog.showModal();
      dialog.scrollTop = choices.scrollTop = memberList.scrollTop = 0;
      if (add) {
        search.focus();
        if (group) el("flavorChoiceTitle").scrollIntoView({ block: "start" });
      }
    }

    function readNames() {
      return {
        nameKo: el("flavorKo").value.trim(), nameEn: el("flavorEn").value.trim(),
        romanizedName: el("flavorRomanizedName").value.trim(), translationEn: el("flavorTranslationEn").value.trim()
      };
    }

    function updatePreview() {
      const names = readNames();
      const peer = original?.members[0].commonPeer?.flavor_group;
      const differs = peer && KingMenu.guestSummary(peer) !== KingMenu.guestSummary(original);
      el("flavorNamePreview").innerHTML = menuNamePreview(names) + (differs
        ? `<small>다운타운 기준으로 표시 중 · 업타운 ${esc(KingMenu.guestSummary(peer) || "영문명 없음")}</small>` : "");
    }

    async function save(remove) {
      const { branch } = editor;
      const status = el("flavorStatus");
      const names = readNames();
      if (!remove && (!names.nameKo || !members.length)) {
        status.textContent = "묶음 이름과 메뉴를 하나 이상 입력하세요.";
        return;
      }
      const draft = {
        id: original?.id || crypto.randomUUID(), ...names, description: el("flavorDescription").value.trim(),
        members: remove ? [] : members, cover: selectedCover, sort: el("flavorSort").value
      };
      const order = !remove && KingMenu.groupOrder(original?.members || members);
      const changes = MenuFlavors.edits(original, draft).map(({ item, value }) => {
        const joining = value && !original?.members.includes(item);
        return KingMenu.change(item, { flavor_group: value, ...(joining ? order : {}) });
      });
      status.textContent = "저장 중…";
      try {
        await saveBranchChanges(branch, changes);
        dialog.close();
        renderMenu();
        setMenuStatus(`${formatBranchLabel(branch)} 메뉴 묶음을 ${remove ? "해제" : "저장"}했습니다.`, "success");
      } catch (error) {
        status.textContent = error.message;
      }
    }

    list.addEventListener("click", event => {
      const button = event.target.closest("button");
      if (!button) return;
      const group = panel.groups[button.closest("[data-group-index]").dataset.groupIndex];
      if (button.hasAttribute("data-group-edit")) open(panel, group);
      else if (button.hasAttribute("data-add-existing")) open(panel, group, null, true);
      else if (button.hasAttribute("data-flavor-add")) openMenuEditor(null, panel.branch, null, group);
      else openMenuEditor(group.members[button.dataset.flavorIndex], panel.branch);
    });
    el("newFlavorGroup").addEventListener("click", () => open(panel, null));
    for (const id of ["flavorKo", "flavorEn", "flavorRomanizedName", "flavorTranslationEn"]) {
      el(id).addEventListener("input", updatePreview);
    }
    el("flavorSort").addEventListener("change", renderMembers);
    el("flavorForm").addEventListener("change", event => {
      if (event.target.name !== "flavorCover") return;
      selectedCover = event.target.value === "" ? null : members[Number(event.target.value)];
    });
    search.addEventListener("input", () => {
      choices.scrollTop = 0;
      renderChoices();
    });
    search.addEventListener("keydown", event => {
      if (event.key !== "Enter" || event.isComposing) return;
      event.preventDefault();
      const first = choices.querySelector("button");
      if (candidates.length === 1) first.click();
      else first?.focus();
    });
    choices.addEventListener("click", event => {
      const button = event.target.closest("[data-add-flavor]");
      if (!button) return;
      const item = candidates.find(row => String(row.id) === button.dataset.addFlavor);
      if (!item) return;
      members.push(item);
      if (candidates.length === 1) search.value = "";
      renderMembers();
    });
    memberList.addEventListener("click", event => {
      const button = event.target.closest("[data-step]");
      if (!button) return;
      const index = Number(button.closest("[data-index]").dataset.index);
      const step = Number(button.dataset.step);
      const [item] = members.splice(index, 1);
      if (step) members.splice(index + step, 0, item);
      else if (item === selectedCover) selectedCover = null;
      renderMembers();
    });
    dialog.querySelectorAll("[data-close-flavors]").forEach(button => button.addEventListener("click", () => dialog.close()));
    dialog.addEventListener("cancel", event => { if (dialog.inert) event.preventDefault(); });
    el("ungroupFlavors").addEventListener("click", () => {
      if (original && window.confirm(`${formatBranchLabel(editor.branch)} ‘${original.nameKo}’ 묶음을 해제할까요? 각 메뉴는 그대로 남습니다.`)) void save(true);
    });
    el("flavorForm").addEventListener("submit", event => {
      event.preventDefault();
      void save(false);
    });
    return { render, openForMenu };
  }
  return { create };
})();
