// King passes all items for one branch. QR passes only its available items.
const MenuFlavors = (() => {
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
      const { id, nameKo, nameEn, description } = members[0].flavor_group;
      return { id, nameKo, nameEn, description, members };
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

  function membership(group, position) {
    const { id, nameKo, nameEn, description } = group;
    return { id, nameKo, nameEn, description, position };
  }

  function edits(original, draft) {
    const updates = [];
    for (const item of original?.members || []) {
      if (!draft.members.includes(item)) updates.push({ item, value: null });
    }
    draft.members.forEach((item, index) => {
      const value = membership(draft, index + 1);
      if (Object.keys(value).some(key => item.flavor_group?.[key] !== value[key])) {
        updates.push({ item, value });
      }
    });
    return updates;
  }

  return { groups, collapse, membership, edits };
})();

if (typeof module !== "undefined") module.exports = MenuFlavors;
