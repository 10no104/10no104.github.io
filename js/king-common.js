// A common menu is a view of the two catalogs, never a third copy of a dish.
const KingCommon = (() => {
  function create(all, menu, flavors) {
    // Do not let e.g. a lone soju and a lone highball match by flavor name.
    const pairs = menu.compare(all).filter(({ downtown, uptown }) => downtown && uptown
      && downtown.category === uptown.category
      && (!downtown.label || !uptown.label || downtown.label === uptown.label));
    const byId = new Map();
    const groups = new Map();
    const groupId = item => item.flavor_group?.id;
    for (const item of all) {
      const id = groupId(item);
      if (!id) continue;
      if (!groups.has(id)) groups.set(id, []);
      groups.get(id).push(item);
    }

    // Track all common dishes that have to move together at either location.
    // A branch-only flavor stays part of its card but never becomes an edit target.
    const blocks = new Map();
    const items = pairs.map(({ downtown, uptown }) => {
      const item = { ...downtown, commonPeer: uptown };
      const copies = downtown === uptown ? [downtown] : [downtown, uptown];
      const entry = { item, copies };
      for (const copy of copies) byId.set(copy.id, entry);
      blocks.set(item, [item]);
      return item;
    });
    for (const branch of menu.branches) {
      for (const group of flavors.groups(all.filter(item => menu.includes(item, branch)))) {
        const related = group.members.map(member => byId.get(member.id)?.item).filter(Boolean);
        const block = [...new Set(related.flatMap(item => blocks.get(item)))];
        for (const item of block) blocks.set(item, block);
      }
    }

    for (const block of new Set(blocks.values())) {
      const ids = new Set(block.flatMap(item => byId.get(item.id).copies.map(groupId)));
      const id = groupId(block[0]);
      const mixed = ids.size > 1;
      const partial = id && groups.get(id).some(member => !byId.has(member.id));
      const header = block.flatMap(item => byId.get(item.id).copies).find(groupId)?.flavor_group;
      block.forEach((item, i) => {
        item.commonGroupConflict = mixed;
        item.commonGroupPartial = Boolean(partial);
        if (mixed) {
          item.flavor_group = block.length === 1 ? null : {
            ...header, id: "common-view-" + block[0].id, sort: "manual", position: i + 1
          };
        }
      });
    }

    // A membership is stored as one JSON object. When a common group is
    // edited, only replace fields that changed in the downtown-based form.
    function scopedFields(fields, entry, copy) {
      const target = fields.flavor_group;
      const members = target && groups.get(target.id);
      if (!members) return fields;
      const joining = !entry || groupId(entry.item) !== target.id;
      const localGroup = branch => members.find(member => menu.includes(member, branch))?.flavor_group;
      const source = joining ? localGroup("downtown") : entry.copies[0].flavor_group;
      const local = joining ? localGroup("uptown") : copy.flavor_group;
      if (!source || !local || source === local || copy?.branches === "downtown") return fields;
      const group = { ...target };
      const keys = ["nameKo", "nameEn", "romanizedName", "translationEn", "description", "sort"];
      if (!joining) keys.push("position", "cover");
      for (const key of keys) {
        if ((source[key] ?? "") !== (target[key] ?? "") || source[key] === local[key]) continue;
        if (!copy || copy.branches === "both") {
          throw new Error("두 지점의 묶음 정보가 달라 메뉴 추가는 각 지점에서 해 주세요.");
        }
        if (local[key] == null) delete group[key];
        else group[key] = local[key];
      }
      return { ...fields, flavor_group: group };
    }

    function changes(edits) {
      return edits.filter(Boolean).flatMap(edit => {
        const entry = byId.get(edit.id);
        if (edit.id != null && (!entry || entry.item.id !== edit.id || entry.item.updated_at !== edit.updated_at)) {
          throw new Error("공통 메뉴가 변경되었습니다. 새로고침 후 다시 시도하세요.");
        }
        const fields = { ...edit.fields };
        const target = fields.flavor_group;
        if ("flavor_group" in fields && entry?.item.commonGroupConflict) {
          throw new Error("묶음 구성이 달라 각 지점에서 변경해 주세요.");
        }
        // Partial groups may have unseen positions occupied by local flavors.
        if (target && (!entry || target.id !== groupId(entry.item)) && groups.has(target.id)) {
          const members = groups.get(target.id);
          if (members.some(member => !byId.has(member.id))) {
            fields.flavor_group = { ...target, position: Math.max(...members.map(member => member.flavor_group.position)) + 1 };
          }
        }
        if (!entry) return [{ fields: scopedFields(fields), branches: "both" }];
        return entry.copies.map(copy => ({
          id: copy.id, updated_at: copy.updated_at, branches: copy.branches,
          ...(edit.remove ? { remove: true } : { fields: scopedFields(fields, entry, copy) })
        }));
      });
    }

    function physicalMembers(row) {
      const members = new Set();
      for (const item of row.members) {
        for (const copy of byId.get(item.id).copies) {
          members.add(copy);
          const siblings = groups.get(groupId(copy)) || [];
          for (const sibling of siblings) {
            if (!byId.has(sibling.id) && (sibling.branches === copy.branches || copy.branches === "both")) {
              members.add(sibling);
            }
          }
        }
      }
      return [...members];
    }

    function needsSync(view) {
      const sequence = branch => {
        const rows = menu.orderRows(all.filter(item => menu.includes(item, branch)), view, flavors);
        return [...new Set(rows.flatMap(row => row.members.map(member => byId.get(member.id)?.item)
          .filter(Boolean).map(item => blocks.get(item)[0].id)))].join(",");
      };
      return sequence("downtown") !== sequence("uptown");
    }

    // Reuse the existing common positions, leaving gaps occupied by local cards.
    // A category move also moves its local dishes, without changing their details.
    function orderChanges(rows, view, base) {
      const field = view === "all" ? "all_sort_order" : "sort_order";
      const rank = item => item[field] ?? item.sort_order ?? 0;
      const slots = rows.map(row => rank(row.item)).sort((a, b) => a - b);
      const planned = rows.map((row, i) => ({ members: physicalMembers(row), slot: slots[i] }));
      if (base != null) {
        const included = new Set(planned.flatMap(row => row.members));
        const local = all.filter(item => !included.has(item) && !byId.has(item.id));
        for (const row of menu.orderRows(local, view, flavors)) {
          planned.push({ members: row.members, slot: rank(row.item) });
        }
        planned.sort((a, b) => a.slot - b.slot);
      }
      let previous = -Infinity;
      const updates = [];
      for (const [index, { members, slot }] of planned.entries()) {
        const next = base == null ? Math.max(slot, previous + 1) : base + (index + 1) * 10;
        previous = next;
        for (const member of members) {
          if (rank(member) === next) continue;
          // A hidden branch-only flavor is not a visible card anchor.
          if (base == null && !byId.has(member.id) && !member.is_available) continue;
          const patch = { [field]: next };
          if (field === "sort_order" && member.all_sort_order == null) {
            patch.all_sort_order = member.sort_order ?? 0;
          }
          updates.push({ ...menu.change(member, patch), branches: member.branches });
        }
      }
      return updates;
    }

    return { items, changes, orderChanges, needsSync };
  }
  return { create };
})();

if (typeof module !== "undefined") module.exports = KingCommon;
