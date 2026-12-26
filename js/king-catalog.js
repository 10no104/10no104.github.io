const KingCatalog = (() => {
  function create({ escapeHtml: esc, numberBadge, formatPrice, formatBranchLabel, fallback,
    openMenuEditor, flavorPanel, saveBranchChanges, setMenuStatus, renderMenu }) {
    const el = id => document.getElementById(id);
    const list = el("menuCatalog");
    const dialog = el("menuQuickDialog");
    let context, draft;

    function identity(item) {
      return `${numberBadge(context.numbers.get(item.id)?.number)}${esc(item.name_ko || item.name_en || "이름 없음")}`;
    }

    function menuRow(item) {
      const name = esc(item.name_ko || item.name_en);
      const membership = item.flavor_group ? "묶음에서 빼기" : "묶음에 추가";
      const subtitle = KingMenu.guestSummary(item);
      const peer = item.commonPeer;
      const differences = peer ? KingMenu.differences(item, peer).filter(key => key !== "flavor_group").map(key => KingMenu.fields[key]) : [];
      if (peer && item.image_url !== peer.image_url) differences.push("사진");
      if (item.commonGroupConflict) differences.push("묶음");
      return `<div class="catalog-item" data-catalog-item="${item.id}">
        <img src="${esc(item.image_url || fallback)}" loading="lazy" alt="" />
        <div class="catalog-copy">
          <div class="catalog-name">${identity(item)}${item.is_available ? "" : ' <small>숨김</small>'}</div>
          <button type="button" class="catalog-names" data-quick-edit="name" aria-label="${name} 손님용 영문명·번역 수정">${esc(subtitle || "영문명·번역 추가")}</button>
          <div class="catalog-subtitle">${esc([item.category, item.label].filter(Boolean).join(" · "))}</div>
          ${differences.length ? `<div class="catalog-common-note">지점별 ${differences.join("·")} 다름</div>` : ""}
        </div>
        <button type="button" class="catalog-price" data-quick-edit="price" aria-label="${name} 가격 수정">${esc(formatPrice(item.price))}</button>
        <button type="button" class="catalog-description" data-quick-edit aria-label="${name} 설명 수정">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m16 4 4 4M4 20l5-1L21 7a2.8 2.8 0 0 0-4-4L5 15Z"/></svg>
          <span>${esc(item.description || "설명 추가")}</span>
        </button>
        <div class="catalog-buttons">
          <button type="button" class="catalog-action" data-edit-item aria-label="${name} 메뉴 편집">편집</button>
          ${item.commonGroupConflict ? '<span class="catalog-common-note">묶음은 지점별 편집</span>' :
            `<button type="button" class="catalog-link" data-membership aria-label="${name} ${membership}">${membership}</button>`}
        </div>
      </div>`;
    }

    function card({ item, group, members }) {
      // A one-item group remains editable even though guests see a single dish.
      const family = group || item.flavor_group;
      if (!family) return menuRow(item);
      const title = esc(family.nameKo);
      const english = KingMenu.guestSummary(family);
      return `<section class="catalog-group" data-family="${esc(family.id)}">
        <header>
          <div>
            <h5><span class="catalog-group-label">묶음</span>${title} <small>${members.length}개</small></h5>
            ${english ? `<p>${esc(english)}</p>` : ""}
            ${family.description ? `<p>${esc(family.description)}</p>` : ""}
          </div>
          ${item.commonGroupPartial || item.commonGroupConflict
            ? '<small class="catalog-common-note">지점마다 구성이 달라 묶음은 각 지점에서 편집하세요.</small>'
            : `<div class="catalog-group-actions">
            <button class="catalog-link" type="button" data-edit-group aria-label="${title} 묶음 편집">묶음 편집</button>
            <button class="catalog-action" type="button" data-add-member aria-label="${title}에 기존 메뉴 추가">＋ 메뉴 넣기</button>
          </div>`}
        </header>
        ${members.map(menuRow).join("")}
      </section>`;
    }

    function render(rows, branch, items, numbers) {
      context = { branch, items, numbers };
      list.innerHTML = rows.map(card).join("") || '<p class="empty-state">표시할 메뉴가 없습니다.</p>';
    }

    function openGroup(options) {
      flavorPanel.openForMenu(context.branch, context.items, context.numbers, options);
    }

    function quickEdit(item, membership, focus) {
      const { branch, items, numbers } = context;
      const adding = membership && !item.flavor_group;
      const groups = adding ? MenuFlavors.groups(items.filter(row => row.category === item.category && !row.commonGroupConflict)) : [];
      el("quickMenuTitle").textContent = !membership ? "메뉴 빠른 수정" : adding ? "묶음에 추가" : "묶음에서 빼기";
      el("quickMenuItem").innerHTML = `<small>${formatBranchLabel(branch)} · ${esc(item.category)}</small>
        <strong>${identity(item)}</strong>`;
      el("quickMenuDetails").hidden = membership;
      const display = el("quickMenuRomanizedName");
      const translation = el("quickMenuTranslationEn");
      const description = el("quickMenuDescription");
      const price = el("quickMenuPrice");
      display.value = item.romanized_name ?? "";
      display.placeholder = `기본값 · ${item.name_en || item.name_ko}`;
      translation.value = item.translation_en ?? "";
      description.value = item.description ?? "";
      price.value = item.price ?? "";
      price.disabled = membership;
      draft = { item, branch, membership, groups, display: display.value, translation: translation.value,
        description: description.value, price: price.value };
      el("quickMenuMembership").hidden = !adding;
      el("quickMenuGroup").innerHTML = groups.map(group => {
        const range = numbers.get(group.members[0].id)?.range || "";
        return `<option value="${esc(group.id)}">${range} ${esc(group.nameKo)} (${group.members.length}개)</option>`;
      }).join("") || "<option>같은 카테고리에 묶음이 없습니다</option>";
      el("quickMenuGroup").disabled = !groups.length;
      el("menuQuickSave").hidden = adding && !groups.length;
      el("menuQuickSave").textContent = !membership ? "저장" : adding ? "묶음에 추가" : "단일 메뉴로 분리";
      if (branch === "both" && !membership) el("menuQuickSave").textContent = "두 지점 저장";
      el("quickMenuHint").textContent = !membership
        ? "선택한 지점의 이 메뉴에만 적용됩니다."
        : adding ? "묶어도 각 메뉴의 이름, 가격, 설명과 사진은 그대로 유지됩니다."
          : `‘${item.flavor_group.nameKo}’ 묶음에서만 빠집니다. 메뉴와 사진, 가격, 설명은 그대로 남습니다.`;
      if (branch === "both") {
        const peer = item.commonPeer;
        const differs = peer.price !== item.price || peer.description !== item.description
          || peer.romanized_name !== item.romanized_name || peer.translation_en !== item.translation_en;
        const other = differs ? `\n다운타운 기준으로 표시 중 · 업타운 ${[KingMenu.guestSummary(peer),
          formatPrice(peer.price), peer.description || "설명 없음"].filter(Boolean).join(" · ")}` : "";
        el("quickMenuHint").textContent = membership
          ? "두 지점 모두에 적용됩니다. " + el("quickMenuHint").textContent
          : "수정한 항목만 두 지점에 함께 저장됩니다." + other;
      }
      el("quickMenuStatus").textContent = "";
      dialog.showModal();
      if (!membership) (focus === "name" ? display : focus === "price" ? price : description).focus();
      else if (adding) el(groups.length ? "quickMenuGroup" : "quickCreateGroup").focus();
    }

    list.addEventListener("error", event => {
      const image = event.target;
      if (image.tagName === "IMG" && image.getAttribute("src") !== fallback) image.src = fallback;
    }, true);
    list.addEventListener("click", event => {
      const button = event.target.closest("button");
      if (!button) return;
      const row = button.closest("[data-catalog-item]");
      if (!row) {
        openGroup({ groupId: button.closest("[data-family]").dataset.family, add: button.hasAttribute("data-add-member") });
        return;
      }
      const item = context.items.find(entry => String(entry.id) === row.dataset.catalogItem);
      if (button.hasAttribute("data-edit-item")) openMenuEditor(item, context.branch);
      else quickEdit(item, button.hasAttribute("data-membership"), button.dataset.quickEdit);
    });
    el("menuCreateGroup").addEventListener("click", () => openGroup({}));
    el("quickCreateGroup").addEventListener("click", () => {
      const { item } = draft;
      dialog.close();
      openGroup({ item, add: true });
    });
    dialog.querySelectorAll("[data-quick-close]").forEach(button => button.addEventListener("click", () => dialog.close()));
    dialog.addEventListener("cancel", event => { if (dialog.inert) event.preventDefault(); });
    el("menuQuickForm").addEventListener("submit", async event => {
      event.preventDefault();
      const { branch, item, membership, groups } = draft;
      const status = el("quickMenuStatus");
      try {
        const group = item.flavor_group ? null : groups.find(entry => entry.id === el("quickMenuGroup").value);
        const display = el("quickMenuRomanizedName").value;
        const translation = el("quickMenuTranslationEn").value;
        const description = el("quickMenuDescription").value;
        const price = el("quickMenuPrice");
        const fields = {};
        if (display !== draft.display) fields.romanized_name = display.trim() || null;
        if (translation !== draft.translation) fields.translation_en = translation.trim() || null;
        if (description !== draft.description) fields.description = description.trim() || null;
        if (price.value !== draft.price) fields.price = price.value === "" ? null : price.valueAsNumber;
        const change = membership ? KingMenu.membershipChange(item, group, MenuFlavors) : KingMenu.change(item, fields);
        if (!change) {
          dialog.close();
          return;
        }
        status.textContent = "저장 중…";
        await saveBranchChanges(branch, [change]);
        dialog.close();
        renderMenu();
        const action = !membership ? "수정했습니다" : group ? "묶음에 추가했습니다" : "단일 메뉴로 분리했습니다";
        setMenuStatus(`${formatBranchLabel(branch)} · ${item.name_ko} 메뉴를 ${action}.`, "success");
      } catch (error) {
        status.textContent = error.message;
      }
    });
    return { render, clear() { dialog.close(); context = draft = null; list.replaceChildren(); } };
  }
  return { create };
})();
