// King passes all items for one branch. QR passes only its available items.
const MenuFlavors = (() => {
  // Keep the configured order for ties, and put missing prices last.
  function byPrice(a, b) {
    const price = item => item.price == null || item.price === "" ? Infinity : Number(item.price);
    return price(a) - price(b);
  }

  function coverOf(members) {
    const selected = members.find(item => item.flavor_group?.cover);
    return selected?.is_available === false
      ? members.find(item => item.is_available !== false)
      : selected;
  }

  function groups(items) {
    const byId = new Map();
    for (const item of items) {
      const id = item.flavor_group?.id;
      if (!id) continue;
      if (!byId.has(id)) byId.set(id, []);
      byId.get(id).push(item);
    }
    return Array.from(byId.values(), members => {
      members.sort((a, b) => a.flavor_group.position - b.flavor_group.position || a.id - b.id);
      const { id, nameKo, nameEn, romanizedName, translationEn, description } = members[0].flavor_group;
      const sort = members[0].flavor_group.sort === "manual" ? "manual" : "price";
      if (sort === "price") members.sort(byPrice);
      return { id, nameKo, nameEn, romanizedName, translationEn, description, members, sort, cover: coverOf(members) };
    });
  }

  function collapse(items, build) {
    const families = new Map(groups(items).filter(group => group.members.length > 1)
      .map(group => [group.id, group]));
    const shown = new Set();
    return items.flatMap(item => {
      const group = families.get(item.flavor_group?.id);
      if (!group) return [item];
      if (shown.has(group.id)) return [];
      shown.add(group.id);
      return [build(group, item)];
    });
  }

  function membership(group, position, item = null) {
    const { id, nameKo, nameEn, description } = group;
    const value = { id, nameKo, nameEn, description, position };
    if (group.romanizedName?.trim()) value.romanizedName = group.romanizedName.trim();
    if (group.translationEn?.trim()) value.translationEn = group.translationEn.trim();
    if (group.sort === "manual") value.sort = "manual";
    // Store the flag on the flavor itself. A branch split can change its row ID.
    if (item && group.cover === item) value.cover = true;
    return value;
  }

  function edits(original, draft) {
    const updates = [];
    for (const item of original?.members || []) {
      if (!draft.members.includes(item)) updates.push({ item, value: null });
    }
    draft.members.forEach((item, index) => {
      const value = membership(draft, index + 1, item);
      const keys = new Set([...Object.keys(value), ...Object.keys(item.flavor_group || {})]);
      if ([...keys].some(key => item.flavor_group?.[key] !== value[key])) {
        updates.push({ item, value });
      }
    });
    return updates;
  }

  return { groups, collapse, membership, edits, byPrice, coverOf };
})();

if (typeof module !== "undefined") module.exports = MenuFlavors;
