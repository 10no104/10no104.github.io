// Read Queen's adjusted quantities. Never infer a kitchen state from payment or guest count.
const DukeOrders = (() => {
  const OPEN = new Set(["new", "acknowledged", "preparing", "ready"]);
  const clean = value => String(value ?? "").trim();
  const menuId = item => Number(clean(item.menuId ?? item.menu_id).replace(/^menu-/, ""));

  // King stores prep labels such as "Deep-fried" and "Stir-fried" alongside
  // guest categories. Keep the cooking method independent of the dish name.
  const methods = {
    fry: ["Deep-fried", "튀김류", /^(deep fried|fried|fry|튀김류?)$/i],
    wok: ["Stir-fried", "볶음류", /^(stir fry|stir fried|볶음류?)$/i],
    soup: ["Soup", "국물류", /^(soups?|stews?|탕류?|찌개류?|국물류?)$/i],
    pancake: ["Pancakes", "전류", /^(korean pancakes?|pancakes?|전류?)$/i],
    rice: ["Rice", "밥류", /^(rice|밥류?|식사류)$/i],
    noodle: ["Noodles", "면류", /^(noodles?( & pasta)?|pasta|면류?)$/i],
    tteok: ["Tteokbokki", "떡볶이", /^(rice cakes|tteokbokki|떡볶이)$/i],
    drink: ["Drinks", "음료"],
    other: ["Other", "기타"]
  };

  function classify(item, entry) {
    const category = clean(entry.category || item.category || item.menuType).replace(/[-_]/g, " ");
    const label = clean(entry.label || item.label);
    const tags = clean(entry.tags || item.tags).split(",").map(tag => tag.split("|")[0].trim());
    const names = [clean(item.nameKo), clean(item.nameEn)].join(" ");
    const drink = /drink|beverage/i.test(category);
    const topping = /^(toppings?|토핑)$/i.test(label);
    const tteok = !drink && !topping && (/^(rice cakes|tteokbokki)$/i.test(category)
      || /떡볶이|tteokbokki/i.test(names));
    const chicken = !drink && !topping && !tteok && (/^fried chicken$/i.test(category)
      || /치킨(윙)?$/.test(clean(item.nameKo)) || /\bchicken( wings?)?$/i.test(clean(item.nameEn)));
    let method = drink ? "drink" : null;
    for (const value of [entry.cooking_type, item.cookingType, label, ...tags, topping ? "" : category]) {
      if (method || !value) continue;
      const key = clean(value).replace(/[-_]/g, " ");
      method = Object.keys(methods).find(id => methods[id][2]?.test(key));
    }
    if (!method) {
      if (tteok) method = "tteok";
      else if (/볶음|stir[ -]?fri(ed|es)|fried rice/i.test(names)) method = "wok";
      else if (/^fried chicken$/i.test(category) || /튀김|까스|가라아게|후라이드|fried chicken|french fries/i.test(names)) method = "fry";
      else if (/\b(soup|stew)\b/i.test(names)) method = "soup";
      else method = "other";
    }
    const flavor = entry.flavor_group;
    let family;
    if (tteok) family = { id: "tteok", en: "Tteokbokki", ko: "떡볶이" };
    else if (chicken) family = { id: "chicken", en: "Chicken", ko: "치킨" };
    else if (flavor?.id && !topping && (flavor.nameEn || flavor.nameKo)) {
      family = { id: "flavor-" + flavor.id, en: clean(flavor.nameEn), ko: clean(flavor.nameKo) };
    }
    return { drink, method, family };
  }

  // Queen also checks the option IDs. Some menus only supply a label like
  // "Onion" for both additions and removals.
  function optionText(option) {
    if (!option) return "";
    const label = clean(option.label);
    const group = clean(option.groupLabel);
    const fields = [option.groupId, group, option.optionId, label].join(" ");
    if (/remove|without|exclude|omit|no[-\s]|빼|제외|삭제/i.test(fields)) {
      return "Remove: " + (label || group);
    }
    return [group, label].filter(Boolean).join(": ");
  }

  function line(item, menu) {
    const quantity = Number(item.quantity) - Number(item.servedQuantity || 0);
    if (!(quantity > 0) || ["canceled", "completed", "served"].includes(item.status)) return null;
    const entry = menu.get(menuId(item)) || {};
    const options = (Array.isArray(item.customizations) ? item.customizations : []).map(optionText).filter(Boolean);
    return {
      quantity, menuId: menuId(item),
      en: clean(item.nameEn), ko: clean(item.nameKo),
      ...classify(item, typeof entry === "string" ? { category: entry } : entry),
      options, note: clean(item.note)
    };
  }

  function tickets(orders, snapshot, sessions, menu, branch) {
    const parties = new Map(snapshot.parties
      .filter(p => p.status === "ACTIVE" && (!p.branch || p.branch === branch))
      .map(p => [Number(p.id), []]));
    for (const table of snapshot.party_tables) {
      if (!table.left_at && table.table_code) parties.get(Number(table.party_id))?.push(table.table_code);
    }
    const active = sessions.filter(s => s.status === "active" && (!s.branch || s.branch === branch));
    const result = [];
    for (const row of orders) {
      if (row.branch !== branch || row.kind !== "order" || !OPEN.has(row.status)) continue;
      const at = Date.parse(row.created_at);
      const partyId = Number(row.party_id);
      if (partyId) {
        if (!parties.has(partyId)) continue;
      } else {
        // Legacy QR orders must still belong to this seating, even at a reused table.
        const session = row.qr_session_id
          ? active.find(s => Number(s.id) === Number(row.qr_session_id))
          : active.find(s => clean(s.table_code).toLowerCase() === clean(row.table_code).toLowerCase()
            && at >= Date.parse(s.started_at));
        if (!session) continue;
      }
      const items = (Array.isArray(row.items) ? row.items : []).filter(Boolean)
        .map(item => line(item, menu)).filter(Boolean);
      if (!items.length) continue;
      result.push({
        id: Number(row.id), at, items, note: clean(row.note),
        tableKey: partyId ? "party-" + partyId : "table-" + clean(row.table_code),
        joined: parties.get(partyId)?.length > 1,
        table: parties.get(partyId)?.join(" + ") || clean(row.table_code) || "—",
        status: row.status === "new" ? "new" : "confirmed"
      });
    }
    return result.sort((a, b) => a.at - b.at || a.id - b.id);
  }

  function station(tickets, mode) {
    if (mode === "all") return tickets;
    return tickets.map(ticket => ({
      ...ticket, items: ticket.items.filter(item => item.drink === (mode === "drinks"))
    })).filter(ticket => ticket.items.length);
  }

  function byTable(tickets) {
    const groups = new Map();
    for (const ticket of tickets) {
      const key = ticket.status + ":" + ticket.tableKey;
      if (!groups.has(key)) groups.set(key, { orders: [], left: 0, oldest: ticket.at });
      const group = groups.get(key);
      group.orders.push(ticket);
      group.left += ticket.items.reduce((sum, item) => sum + item.quantity, 0);
      group.oldest = Math.min(group.oldest, ticket.at);
    }
    return [...groups.values()];
  }

  // Keep each order time even when several tickets have identical preparations.
  // A total is the number of remaining portions, never the number of requests.
  function timedDishes(tickets) {
    const groups = new Map();
    for (const ticket of tickets) {
      for (const item of byDish([ticket])) {
        const key = item.family?.id || JSON.stringify([item.drink, item.menuId, item.en, item.ko]);
        if (!groups.has(key)) groups.set(key, {
          name: item.family || { en: item.en, ko: item.ko },
          quantity: 0, lines: [], method: item.method
        });
        const group = groups.get(key);
        if (group.method !== item.method) group.method = "other";
        group.quantity += item.quantity;
        group.lines.push({ ticket, item });
      }
    }
    return [...groups.values()];
  }

  function byDish(tickets) {
    const groups = new Map();
    for (const ticket of tickets) {
      for (const item of ticket.items) {
        // Keep different preparations and guest notes apart, even for the same dish.
        const key = JSON.stringify([item.menuId, item.en, item.ko, item.options, item.note, ticket.note]);
        if (!groups.has(key)) groups.set(key, { ...item, quantity: 0,
          orderNote: ticket.note, orders: new Map() });
        const group = groups.get(key);
        group.quantity += item.quantity;
        group.orders.set(ticket, (group.orders.get(ticket) || 0) + item.quantity);
      }
    }
    return [...groups.values()];
  }

  // Broadcasts are invalidation signals. Reconcile missed changes using the same
  // 1,000-request window as Queen, without downloading every closed bill each time.
  async function readOrders(rpc, previous, ids) {
    const read = (ids, indexOnly = false) => rpc("get_dining_admin_requests", {
      p_request_ids: ids, p_index_only: indexOnly, p_limit: ids?.length || 1000
    });
    if (!previous) return read(null);
    let rows = previous;
    if (!ids) {
      const index = await read(null, true);
      const stamps = new Map(index.map(row => [row.id, row.updated_at]));
      rows = previous.filter(row => stamps.has(row.id) && stamps.get(row.id) === row.updated_at);
      const unchanged = new Set(rows.map(row => row.id));
      ids = index.filter(row => !unchanged.has(row.id)).map(row => row.id);
    }
    if (!ids.length) return rows;
    const changed = new Set(ids.map(Number));
    const updates = await read(ids);
    return [...updates, ...rows.filter(row => !changed.has(Number(row.id)))];
  }

  return { tickets, station, byTable, byDish, timedDishes, methods, readOrders };
})();

if (typeof module !== "undefined") module.exports = DukeOrders;
