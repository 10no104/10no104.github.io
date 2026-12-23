// Read Queen's adjusted quantities. Never infer a kitchen state from payment or guest count.
const DukeOrders = (() => {
  const OPEN = new Set(["new", "acknowledged", "preparing", "ready"]);
  const clean = value => String(value ?? "").trim();
  const menuId = item => Number(clean(item.menuId ?? item.menu_id).replace(/^menu-/, ""));

  // Only explicit fryer labels or recognizable fried food should move to
  // the right. "Stir-fried" and "Fried Rice" must stay in Other.
  const fryerLabel = value => /^(deep fried|fried( chicken)?|fry|fryer|튀김류?)$/i
    .test(clean(value).replace(/[-_]/g, " "));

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
    const cookingType = entry.cooking_type || item.cookingType;
    const fried = cookingType ? fryerLabel(cookingType)
      : fryerLabel(label) || tags.some(fryerLabel) || (!topping && fryerLabel(category))
        || (!tteok && !/볶음|stir[ -]?fr|fried rice/i.test(label + " " + names)
          && /튀김|까스|돈카츠|가라아게|후라이드|파닭|fried chicken|french fries|\b(deep[ -]fried|tempura|karaage|padak|tonkatsu)\b/i.test(names));
    const method = !drink && fried ? "fry" : "other";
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

  function byTable(tickets, splitStatus = true) {
    const groups = new Map();
    for (const ticket of tickets) {
      const key = splitStatus ? ticket.status + ":" + ticket.tableKey : ticket.tableKey;
      if (!groups.has(key)) groups.set(key, { orders: [], left: 0, oldest: ticket.at });
      const group = groups.get(key);
      group.orders.push(ticket);
      group.left += ticket.items.reduce((sum, item) => sum + item.quantity, 0);
      group.oldest = Math.min(group.oldest, ticket.at);
    }
    return [...groups.values()];
  }

  // Assign individual portions before grouping flavors. A mixed order belongs
  // to both cooks, but the table strip always gets just one entry per party.
  function kitchenBoard(tickets) {
    const other = [];
    const fry = [];
    for (const ticket of tickets) {
      const otherItems = ticket.items.filter(item => item.method !== "fry");
      const friedItems = ticket.items.filter(item => item.method === "fry");
      if (otherItems.length) other.push({ ...ticket, items: otherItems });
      if (friedItems.length) fry.push({ ...ticket, items: friedItems });
    }
    const tables = byTable(tickets, false).map(group => ({
      ...group, dishes: timedDishes(group.orders)
    }));
    return { other: timedDishes(other), fry: timedDishes(fry), tables };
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

  return { tickets, station, byTable, byDish, timedDishes, kitchenBoard, readOrders };
})();

if (typeof module !== "undefined") module.exports = DukeOrders;
