// The public menu and QR order pages both read "both" plus the selected branch.
const KingMenu = (() => {
  const branches = ["downtown", "uptown"];
  const fields = {
    price: "가격", description: "설명", category: "카테고리", label: "세부 분류",
    name_ko: "한국어 이름", name_en: "기본 영문명", romanized_name: "손님용 영문명", translation_en: "영어 번역",
    tags: "태그", ingredient: "재료", is_available: "노출", flavor_group: "메뉴 묶음"
  };

  function includes(item, branch) {
    return item.branches === "both" || item.branches === branch;
  }

  // Match the guest menu's order before it collapses flavors into cards.
  function compareOrder(field) {
    const rank = item => Number(item[field] ?? item.sort_order ?? 0);
    return (a, b) => rank(a) - rank(b) || a.id - b.id;
  }

  function orderAnchor(members, field) {
    const sorted = [...members].sort(compareOrder(field));
    return sorted.find(item => item.is_available !== false) || sorted[0];
  }

  function groupOrder(members) {
    const all = orderAnchor(members, "all_sort_order");
    return {
      sort_order: orderAnchor(members, "sort_order").sort_order,
      all_sort_order: all.all_sort_order ?? all.sort_order
    };
  }

  // The caller supplies one branch, including hidden items. Keep the entire
  // group together even when only one flavor is currently visible to guests.
  function orderRows(items, view, flavors) {
    const all = view === "all";
    const field = all ? "all_sort_order" : "sort_order";
    const scope = all ? items : items.filter(item => item.category === view);
    const compare = compareOrder(field);
    return flavors.collapse(scope, group => ({
      item: orderAnchor(group.members, field), group, members: group.members
    })).map(row => row.group ? row : { item: row, members: [row] })
      .sort((a, b) => compare(a.item, b.item));
  }

  // A group takes one sortable slot, but every real dish gets its own display
  // number. Use the full category, including hidden flavors, before filtering.
  function numberRows(rows, categoryIndex, numbers = new Map()) {
    let next = (categoryIndex + 1) * 1000 + 1;
    for (const { members } of rows) {
      const range = members.length === 1 ? String(next) : `${next}–${next + members.length - 1}`;
      for (const member of members) numbers.set(member.id, { number: next++, range });
    }
    return numbers;
  }

  function menuNumbers(items, categories, flavors) {
    const numbers = new Map();
    categories.forEach((category, index) => {
      numberRows(orderRows(items, category, flavors), index, numbers);
    });
    return numbers;
  }

  // Only moving category tabs should reassign category ranges. Older menus
  // can have arbitrary sort values, so keep the category's first visible rank.
  function categoryBase(rows) {
    const visible = rows.filter(row => row.item.is_available !== false);
    const anchors = visible.length ? visible : rows;
    const first = Math.min(...anchors.map(row => row.item.sort_order ?? 0));
    return first - (rows.indexOf(anchors[0]) + 1) * 10;
  }

  function orderChanges(rows, field, base) {
    if (base == null) base = field === "sort_order" && rows.length ? categoryBase(rows) : 0;
    return rows.flatMap(({ members }, index) => {
      const rank = base + (index + 1) * 10;
      return members.map(item => {
        const fields = { [field]: rank };
        // Preserve the effective All position when it still falls back to category order.
        if (field === "sort_order" && item.all_sort_order == null && item.sort_order !== rank) {
          fields.all_sort_order = item.sort_order ?? 0;
        }
        return change(item, fields);
      });
    }).filter(Boolean);
  }

  function key(value) {
    return String(value ?? "").normalize("NFKC").trim().toLowerCase().replace(/\s+/g, " ");
  }

  // Guest labels never replace the original name used for tickets and pairing.
  function guestNames(item) {
    const display = (item.romanized_name ?? item.romanizedName ?? "").trim()
      || (item.name_en ?? item.nameEn ?? "").trim();
    const translation = (item.translation_en ?? item.translationEn ?? "").trim();
    const normalize = text => (text || "").normalize("NFKD").toLowerCase().replace(/\p{M}/gu, "")
      .replace(/&/g, " and ").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
    const title = normalize(display || item.name_ko || item.nameKo);
    const meaning = normalize(translation);
    const body = normalize(item.description);
    return {
      display, translation: meaning && meaning !== title ? translation : "",
      description: body && body !== title && body !== meaning ? item.description : ""
    };
  }

  function guestSummary(item) {
    const { display, translation } = guestNames(item);
    return [display, translation].filter(Boolean).join(" · ");
  }

  function searchKey(text) {
    return key(text).normalize("NFD").replace(/[\u0300-\u036f\s-]+/g, "").normalize("NFC");
  }

  function matchesItem(item, needle) {
    const group = item.flavor_group;
    return [item.category, item.label, item.name_ko, item.name_en, item.romanized_name, item.translation_en,
      item.description, item.tags, item.ingredient, group?.nameKo, group?.nameEn,
      group?.romanizedName, group?.translationEn, group?.description]
      .some(value => searchKey(value).includes(needle));
  }

  // Search the complete branch cards so a matching flavor keeps its siblings and number.
  function filterRows(rows, query, numbers) {
    const needle = searchKey(query);
    if (!needle) return rows;
    return rows.filter(({ members }) => members.some(member =>
      String(numbers?.get(member.id)?.number ?? "").startsWith(needle)
      || matchesItem(member, needle) || (member.commonPeer && matchesItem(member.commonPeer, needle))));
  }

  function membershipChange(item, group, flavors) {
    if (item?.id == null) throw new Error("묶음을 변경할 메뉴를 선택하세요.");
    if (group === null) return change(item, { flavor_group: null });
    if (!group?.id || !group.members?.length) throw new Error("메뉴를 추가할 묶음을 선택하세요.");
    if (item.flavor_group?.id === group.id) return null;
    if (group.members.some(member => member.category !== item.category)) {
      throw new Error("같은 카테고리의 메뉴만 묶을 수 있습니다.");
    }
    const position = Math.max(...group.members.map(member => member.flavor_group.position)) + 1;
    return change(item, {
      flavor_group: flavors.membership(group, position),
      ...groupOrder(group.members)
    });
  }

  function sameName(a, b) {
    return ["name_ko", "name_en"].some(field => key(a[field]) && key(a[field]) === key(b[field]));
  }

  function candidate(item, others) {
    const matches = others.filter(other => sameName(item, other));
    if (matches.length <= 1) return matches[0];
    const exact = matches.filter(other =>
      key(item.category) === key(other.category) && key(item.label) === key(other.label)
    );
    return exact.length === 1 ? exact[0] : null;
  }

  function compare(items) {
    const downtown = items.filter(item => includes(item, "downtown"));
    const uptown = items.filter(item => includes(item, "uptown"));
    const paired = new Set();
    const rows = downtown.map(item => {
      // A shared record always pairs with itself. Require mutual unique matches
      // for split records so two similarly named dishes never share a target.
      const other = item.branches === "both" ? item : candidate(item, uptown);
      if (other && (item === other || (other.branches !== "both" && candidate(other, downtown) === item))) {
        paired.add(other);
        return { downtown: item, uptown: other };
      }
      return { downtown: item, ambiguous: other !== undefined };
    });
    for (const item of uptown) {
      if (!paired.has(item)) rows.push({ uptown: item, ambiguous: candidate(item, downtown) !== undefined });
    }
    return rows;
  }

  // Keep the original comparison rows as edit targets. Only the previews are
  // collapsed, using the same available items and branch scope as QR ordering.
  function comparisonCards(items, visible, flavors) {
    const rows = compare(items);
    const rank = new Map(visible.map((item, index) => [item, index]));
    const owner = new Map(rows.map(row => [row, { rows: [row], downtown: [], uptown: [] }]));
    const families = [];

    // A group on one side can correspond to several singles on the other.
    function join(list) {
      const card = owner.get(list[0]);
      for (const row of list) {
        const other = owner.get(row);
        if (other === card) continue;
        card.rows.push(...other.rows);
        for (const child of other.rows) owner.set(child, card);
      }
    }

    for (const branch of branches) {
      const byItem = new Map(rows.filter(row => row[branch]).map(row => [row[branch], row]));
      const available = items.filter(item => includes(item, branch) && item.is_available);
      const previews = flavors.collapse(available, group => {
        const children = group.members.map(member => byItem.get(member));
        join(children);
        const cover = group.cover || group.members[0];
        const prices = group.members.map(item => item.price).filter(price => price != null && price !== "");
        const tags = group.members.map(item => String(item.tags || "").split(",").map(tag => tag.trim()).filter(Boolean));
        const ingredient = group.members[0].ingredient || "";
        return {
          branches: branch, group, children,
          category: group.members[0].category, label: group.members[0].label,
          name_ko: group.nameKo, name_en: group.nameEn, description: group.description,
          romanized_name: group.romanizedName, translation_en: group.translationEn,
          tags: tags[0].filter(tag => tags.every(list => list.includes(tag))).join(","),
          ingredient: group.members.every(item => (item.ingredient || "") === ingredient) ? ingredient : "",
          price: prices.length ? Math.min(...prices) : null,
          image_url: cover.image_url, is_available: true
        };
      });
      families.push(...previews.filter(item => item.group));
    }

    // Branch copies may keep a group ID, or be created independently by name.
    const ids = new Map();
    const matched = new Set();
    for (const family of families) {
      const first = family.children[0];
      if (ids.has(family.group.id)) {
        join([ids.get(family.group.id), first]);
        matched.add(family.group.id);
      } else ids.set(family.group.id, first);
    }
    const unpaired = families.filter(family => !matched.has(family.group.id));
    for (const { downtown, uptown } of compare(unpaired)) {
      if (downtown && uptown) {
        join([downtown.children[0], uptown.children[0]]);
      }
    }

    const grouped = { downtown: new Set(), uptown: new Set() };
    for (const family of families) {
      owner.get(family.children[0])[family.branches].push(family);
      for (const item of family.group.members) grouped[family.branches].add(item);
    }
    const cards = [...new Set(owner.values())];
    for (const card of cards) {
      card.rank = Infinity;
      card.grouped = card.rows.length > 1;
      for (const row of card.rows) {
        for (const branch of branches) {
          const item = row[branch];
          if (!item) continue;
          card.rank = Math.min(card.rank, rank.get(item) ?? Infinity);
          if (!grouped[branch].has(item)) card[branch].push(item);
        }
      }
      if (!card.grouped) continue;
      // Keep configured flavor order in the expanded comparison as well.
      const ordered = branches.flatMap(branch => card[branch].flatMap(item => item.children || []));
      const order = new Map([...new Set(ordered)].map((row, i) => [row, i]));
      card.rows.sort((a, b) => (order.get(a) ?? Infinity) - (order.get(b) ?? Infinity));
    }
    return cards.filter(card => Number.isFinite(card.rank)).sort((a, b) => a.rank - b.rank);
  }

  function differences(a, b) {
    if (!a || !b) return [];
    return Object.keys(fields).filter(field => {
      if (field === "flavor_group") {
        return ["nameKo", "nameEn", "romanizedName", "translationEn", "description", "position", "sort", "cover"].some(key =>
          (a.flavor_group?.[key] ?? "") !== (b.flavor_group?.[key] ?? ""));
      }
      if (field === "ingredient" || field === "tags") {
        const tokens = value => key(value).split(",").map(key).filter(Boolean).sort().join(",");
        return tokens(a[field]) !== tokens(b[field]);
      }
      return String(a[field] ?? "").trim() !== String(b[field] ?? "").trim();
    });
  }

  function change(item, values) {
    if (!item) return { fields: values };
    const fields = Object.fromEntries(Object.entries(values).filter(([field, value]) =>
      (item[field] ?? null) !== value
    ));
    if (!Object.keys(fields).length) return null;
    return { id: item.id, updated_at: item.updated_at, fields };
  }

  return { branches, fields, includes, compare, comparisonCards, differences, change, guestNames, guestSummary, searchKey, matchesItem,
    compareOrder, groupOrder, orderRows, orderChanges, numberRows, menuNumbers, filterRows, membershipChange };
})();

if (typeof module !== "undefined") module.exports = KingMenu;
