const KingFlavors = (() => {
  function create({ escapeHtml: esc, formatPrice, formatBranchLabel, numberBadge, openMenuEditor,
    saveBranchChanges, renderMenu, setMenuStatus, fallback }) {
    const el = id => document.getElementById(id);
    const dialog = el("flavorDialog");
    const list = el("flavorGroupList");
    let branch, items, numbers, groups, original, members, selectedCover;

    const numberOf = item => numbers.get(item.id)?.number;

    function render(selectedBranch, branchItems, menuNumbers) {
      branch = selectedBranch;
      numbers = menuNumbers;
      items = branchItems.sort((a, b) => numberOf(a) - numberOf(b));
      groups = MenuFlavors.groups(items);
      list.innerHTML = groups.map((group, index) => {
        const available = group.members.filter(item => item.is_available);
        return `<article class="flavor-family" data-group-index="${index}">
          <header>
            <div><small>${formatBranchLabel(branch)} · ${esc(group.members[0].category)} · ${available.length} / ${group.members.length}개 노출</small>
              <h3>${numberBadge(numbers.get(group.members[0].id)?.range)}${esc(group.nameKo)} <small>${esc(group.nameEn)}</small></h3>
              <p>${esc(group.description)}</p>
            </div>
            <div class="segmented">
              <button type="button" class="pill-btn" data-group-edit>묶음 편집</button>
              <button type="button" class="pill-btn primary" data-flavor-add>새 맛 추가</button>
            </div>
          </header>
          <div class="flavor-strip">${group.members.map((item, i) => `
            <button class="flavor-tile" type="button" data-flavor-index="${i}">
              <img src="${esc(item.image_url || fallback)}" alt="" loading="lazy" />
              <small>${item === (group.cover || available[0]) ? "대표 사진 · " : ""}${item.is_available ? (item === available[0] ? "기본 선택" : "노출") : "숨김"} · ${esc(formatPrice(item.price))}</small>
              <b>${numberBadge(numberOf(item))}${esc(item.name_ko)}</b>
              <span>${esc(item.name_en)}</span>
              <span>${esc(item.description)}</span>
              <strong>맛 편집</strong>
            </button>`).join("")}</div>
        </article>`;
      }).join("") || '<div class="empty-state">이 지점에는 등록된 묶음이 없습니다.</div>';
    }

    function renderMembers() {
      const manual = el("flavorSort").value === "manual";
      if (!manual) members.sort(MenuFlavors.byPrice);
      el("flavorAutoCover").checked = !selectedCover;
      const category = members[0]?.category;
      const sameMembers = original && members.length === original.members.length
        && members.every(item => original.members.includes(item));
      const firstNumber = sameMembers && numberOf(original.members[0]);
      const candidates = items.filter(item => !members.includes(item)
        && (!item.flavor_group || item.flavor_group.id === original?.id)
        && (!category || item.category === category));
      el("flavorChoice").innerHTML = `<option value="">${category ? esc(category) + " · " : ""}메뉴 선택</option>`
        + candidates.map(item => `<option value="${item.id}">${esc([numberOf(item), item.category, item.label, item.name_ko, item.name_en].filter(Boolean).join(" · "))}</option>`).join("");
      el("flavorMembers").innerHTML = members.map((item, index) => `
        <div class="flavor-member" data-index="${index}">
          <label class="flavor-cover">
            <img src="${esc(item.image_url || fallback)}" alt="" />
            <span>${numberBadge(firstNumber ? firstNumber + index : numberOf(item))}${esc(item.name_ko)} · ${esc(formatPrice(item.price))} ${item.is_available ? "" : "(숨김)"}</span>
            <span class="flavor-cover-pick"><input type="radio" name="flavorCover" value="${index}"
              aria-label="${esc(item.name_ko)} 대표 사진" ${item === selectedCover ? "checked" : ""} /> 대표 사진</span>
          </label>
          ${manual ? `
            <button class="chip-btn" type="button" data-step="-1" aria-label="앞으로" ${index ? "" : "disabled"}>↑</button>
            <button class="chip-btn" type="button" data-step="1" aria-label="뒤로" ${index === members.length - 1 ? "disabled" : ""}>↓</button>
          ` : ""}
          <button class="chip-btn" type="button" data-step="0">빼기</button>
        </div>`).join("");
      el("flavorStatus").textContent = members.length === 1 ? "두 번째 맛을 추가하면 손님에게 한 메뉴로 표시됩니다."
        : members.length && !sameMembers ? "현재 메뉴 번호입니다. 저장하면 묶음 순서대로 번호가 다시 매겨집니다." : "";
    }

    function open(group) {
      original = group;
      members = group ? [...group.members] : [];
      selectedCover = members.find(item => item.flavor_group?.cover) || null;
      el("flavorSort").value = group?.sort || "price";
      el("flavorTitle").textContent = formatBranchLabel(branch) + (group ? " · 묶음 편집" : " · 새 묶음 만들기");
      el("flavorKo").value = group?.nameKo || "";
      el("flavorEn").value = group?.nameEn || "";
      el("flavorDescription").value = group?.description || "";
      el("ungroupFlavors").hidden = !group;
      renderMembers();
      dialog.showModal();
      dialog.scrollTop = 0;
    }

    async function save(remove) {
      const status = el("flavorStatus");
      const nameKo = el("flavorKo").value.trim();
      if (!remove && (!nameKo || !members.length)) {
        status.textContent = "묶음 이름과 메뉴를 하나 이상 입력하세요.";
        return;
      }
      const draft = {
        id: original?.id || crypto.randomUUID(), nameKo,
        nameEn: el("flavorEn").value.trim(), description: el("flavorDescription").value.trim(),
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
      const group = groups[button.closest("[data-group-index]").dataset.groupIndex];
      if (button.hasAttribute("data-group-edit")) open(group);
      else if (button.hasAttribute("data-flavor-add")) openMenuEditor(null, branch, null, group);
      else openMenuEditor(group.members[button.dataset.flavorIndex], branch);
    });
    el("newFlavorGroup").addEventListener("click", () => open(null));
    el("flavorSort").addEventListener("change", renderMembers);
    el("flavorForm").addEventListener("change", event => {
      if (event.target.name !== "flavorCover") return;
      selectedCover = event.target.value === "" ? null : members[Number(event.target.value)];
    });
    el("flavorChoice").addEventListener("change", event => {
      const item = items.find(row => String(row.id) === event.target.value);
      if (item) members.push(item);
      renderMembers();
    });
    el("flavorMembers").addEventListener("click", event => {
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
      if (original && window.confirm(`${formatBranchLabel(branch)} ‘${original.nameKo}’ 묶음을 해제할까요? 각 맛은 단일 메뉴로 남습니다.`)) void save(true);
    });
    el("flavorForm").addEventListener("submit", event => {
      event.preventDefault();
      void save(false);
    });
    return { render };
  }
  return { create };
})();
