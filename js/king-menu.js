// The public menu and QR order pages both read "both" plus the selected branch.
const KingMenu = (() => {
  const branches = ["downtown", "uptown"];
  const fields = {
    price: "가격", description: "설명", category: "카테고리", label: "세부 분류",
    name_ko: "한국어 이름", name_en: "영어 이름", romanized_name: "로마자",
    tags: "태그", ingredient: "재료", is_available: "노출", flavor_group: "QR 맛 묶음"
  };

  function includes(item, branch) {
    return item.branches === "both" || item.branches === branch;
  }

  function key(value) {
    return String(value ?? "").normalize("NFKC").trim().toLowerCase().replace(/\s+/g, " ");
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

  function differences(a, b) {
    if (!a || !b) return [];
    return Object.keys(fields).filter(field => {
      if (field === "flavor_group") {
        return ["nameKo", "nameEn", "description", "position", "sort", "cover"].some(key =>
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

  return { branches, fields, includes, compare, differences, change };
})();

if (typeof module !== "undefined") module.exports = KingMenu;
