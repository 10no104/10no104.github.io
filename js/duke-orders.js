// Read Queen's adjusted quantities. Never infer a kitchen state from payment or guest count.
const DukeOrders = (() => {
  const OPEN = new Set(["new", "acknowledged", "preparing", "ready"]);
  const SERVED = new Set(["served", "completed"]);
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
    const cookingType = entry.cooking_type || item.cookingType;
    const fried = cookingType ? fryerLabel(cookingType)
      : fryerLabel(label) || tags.some(fryerLabel) || (!topping && fryerLabel(category))
        || (!tteok && !/볶음|stir[ -]?fr|fried rice/i.test(label + " " + names)
          && /튀김|까스|돈카츠|가라아게|후라이드|파닭|fried chicken|french fries|\b(deep[ -]fried|tempura|karaage|padak|tonkatsu)\b/i.test(names));
    const method = !drink && fried ? "fry" : "other";
    return { drink, method };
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

  function line(item, menu, completed) {
    const quantity = Number(item.quantity);
    if (!Number.isFinite(quantity) || quantity <= 0 || item.status === "canceled") return null;
    const served = completed || SERVED.has(item.status) ? quantity
      : Math.min(quantity, Math.max(0, Number(item.servedQuantity) || 0));
    const entry = menu.get(menuId(item)) || {};
    const options = (Array.isArray(item.customizations) ? item.customizations : []).map(optionText).filter(Boolean);
    return {
      quantity, served, menuId: menuId(item),
      en: clean(item.nameEn), ko: clean(item.nameKo),
      ...classify(item, typeof entry === "string" ? { category: entry } : entry),
      options, note: clean(item.note)
    };
  }

  function service(orders, snapshot, sessions, menu, branch) {
    const parties = new Map(snapshot.parties
      .filter(p => p.status === "ACTIVE" && (!p.branch || p.branch === branch))
      .map(p => [Number(p.id), []]));
    for (const table of snapshot.party_tables) {
      if (!table.left_at && table.table_code) parties.get(Number(table.party_id))?.push(table.table_code);
    }
    const active = sessions.filter(s => s.status === "active" && (!s.branch || s.branch === branch));
    const pending = [];
    const served = [];
    for (const row of orders) {
      const completed = SERVED.has(row.status);
      if (row.branch !== branch || row.kind !== "order" || !(OPEN.has(row.status) || completed)) continue;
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
      const ticket = {
        id: Number(row.id), at, note: clean(row.note),
        tableKey: partyId ? "party-" + partyId : "table-" + clean(row.table_code),
        joined: parties.get(partyId)?.length > 1,
        table: parties.get(partyId)?.join(" + ") || clean(row.table_code) || "—",
        status: row.status === "new" ? "new" : "confirmed"
      };
      // Rebuild both lists from Queen's current quantities, including after an
      // undo. Only unserved portions contribute to kitchen timers and alerts.
      const waiting = [];
      const done = [];
      for (const item of Array.isArray(row.items) ? row.items : []) {
        const parsed = item && line(item, menu, completed);
        if (!parsed) continue;
        const { quantity, served: count, ...details } = parsed;
        if (quantity > count) waiting.push({ ...details, quantity: quantity - count });
        if (count) done.push({ ...details, quantity: count });
      }
      if (waiting.length) pending.push({ ...ticket, items: waiting });
      if (done.length) served.push({ ...ticket, items: done, status: "served" });
    }
    const oldestFirst = (a, b) => a.at - b.at || a.id - b.id;
    return { pending: pending.sort(oldestFirst), served: served.sort(oldestFirst) };
  }

  const tickets = (...args) => service(...args).pending;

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
      if (!groups.has(key)) groups.set(key, { orders: [], left: 0, oldest: null });
      const group = groups.get(key);
      group.orders.push(ticket);
      if (ticket.status === "served") continue;
      group.left += ticket.items.reduce((sum, item) => sum + item.quantity, 0);
      group.oldest = Math.min(group.oldest ?? ticket.at, ticket.at);
    }
    return [...groups.values()];
  }

  // Assign each portion to just one station. A mixed order belongs
  // to both cooks, but the table strip always gets just one entry per party.
  function kitchenBoard(tickets, tableOrders = tickets) {
    const other = [];
    const fry = [];
    for (const ticket of tickets) {
      if (ticket.status === "served") continue;
      const otherItems = ticket.items.filter(item => item.method !== "fry");
      const friedItems = ticket.items.filter(item => item.method === "fry");
      if (otherItems.length) other.push({ ...ticket, items: otherItems });
      if (friedItems.length) fry.push({ ...ticket, items: friedItems });
    }
    const tables = byTable(tableOrders, false).map(group => {
      const waiting = timedDishes(group.orders.filter(t => t.status !== "served"));
      const done = timedDishes(group.orders.filter(t => t.status === "served"));
      return { ...group, dishes: [...waiting, ...done.map(dish => ({ ...dish, served: true }))] };
    });
    return { other: timedDishes(other), fry: timedDishes(fry), tables };
  }

  // Use the ordered menu name, not King’s storefront flavor grouping.
  // Keep each order time even when several tickets have identical preparations.
  // A total is the number of remaining portions, never the number of requests.
  function timedDishes(tickets) {
    const groups = new Map();
    for (const ticket of tickets) {
      for (const item of byDish([ticket])) {
        const key = JSON.stringify([item.drink, item.menuId, item.en, item.ko]);
        if (!groups.has(key)) groups.set(key, {
          name: { en: item.en, ko: item.ko },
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

  // The compact index is authoritative for membership, even after checkout,
  // table merges and missed broadcasts. Adjusted totals may mask the raw status.
  function unchanged(row, stamp, compact) {
    return stamp && row.updated_at === stamp.updated_at && (!compact || (
      row.party_id === stamp.party_id && row.qr_session_id === stamp.qr_session_id
      && row.table_code === stamp.table_code && (row.original_status ?? row.status) === stamp.status
    ));
  }

  async function readOrders(rpc, previous, ids, kitchen) {
    const read = (ids, indexOnly = false) => rpc("get_dining_admin_requests", {
      p_request_ids: ids, p_index_only: indexOnly, p_limit: ids?.length || 1000
    });
    if (!previous) return read(null);
    let rows = previous;
    if (!ids) {
      const index = kitchen ? kitchen.requests : await read(null, true);
      const stamps = new Map(index.map(row => [row.id, row]));
      rows = previous.filter(row => unchanged(row, stamps.get(row.id), kitchen));
      const retained = new Set(rows.map(row => row.id));
      ids = index.filter(row => !retained.has(row.id)).map(row => row.id);
    }
    if (!ids.length) return rows;
    const changed = new Set(ids.map(Number));
    const updates = [];
    for (let i = 0; i < ids.length; i += 100) {
      const batch = ids.slice(i, i + 100);
      const details = await read(batch);
      // Never publish a partial kitchen board as a successful reconciliation.
      if (kitchen) {
        const missing = new Set(batch);
        for (const row of details) {
          if (!missing.delete(row.id) || row.branch !== kitchen.branch || row.kind !== "order"
              || !Array.isArray(row.items)) throw new Error("Invalid kitchen order");
        }
        if (missing.size) throw new Error("Missing kitchen orders");
      }
      updates.push(...details);
    }
    return [...updates, ...rows.filter(row => !changed.has(Number(row.id)))];
  }

  function validKitchen(state, branch) {
    const id = value => Number.isSafeInteger(value) && value > 0;
    const optionalId = value => value === null || id(value);
    const text = value => typeof value === "string" && value.trim().length > 0;
    if (state?.branch !== branch || ![state.parties, state.party_tables, state.sessions, state.requests].every(Array.isArray)) {
      return false;
    }
    const parties = new Set(state.parties.map(p => p?.id));
    return state.parties.every(p => id(p?.id) && p.status === "ACTIVE")
      && state.party_tables.every(t => parties.has(t?.party_id) && text(t.table_code))
      && state.sessions.every(s => id(s?.id) && s.status === "active"
        && text(s.table_code) && Number.isFinite(Date.parse(s.started_at)))
      && state.requests.every(r => id(r?.id) && Number.isFinite(Date.parse(r.updated_at))
        && (r.party_id === null || parties.has(r.party_id)) && optionalId(r.qr_session_id)
        && text(r.table_code) && text(r.status))
      && new Set(state.requests.map(r => r.id)).size === state.requests.length;
  }

  function createKitchenReader(rpc, branch) {
    let mode = "unknown";
    return async (previous, ids = []) => {
      // A signal always forces a detail read, even with the same timestamp.
      const signaled = new Set(ids);
      const cached = ids.length ? previous?.filter(row => !signaled.has(Number(row.id))) : previous;
      if (mode !== "legacy") {
        let state;
        try {
          state = await rpc("get_dining_kitchen_state");
          mode = "compact";
        } catch (error) {
          // A temporary failure must never replace an active board with the
          // legacy 1,000-request window. Only detect an older server at startup.
          if (mode !== "unknown" || previous || error.status !== 404 || error.code !== "PGRST202") throw error;
          mode = "legacy";
        }
        if (mode === "compact") {
          if (!validKitchen(state, branch)) throw new Error("Invalid kitchen state");
          const orders = await readOrders(rpc, cached || [], null, state);
          return { orders, snapshot: state, sessions: state.sessions };
        }
      }
      const [orders, snapshot, sessions] = await Promise.all([
        readOrders(rpc, cached, null),
        rpc("get_dining_admin_snapshot"),
        rpc("get_dining_admin_qr_sessions", { p_session_ids: null, p_limit: 200 })
      ]);
      return { orders, snapshot, sessions };
    };
  }

  return { service, tickets, station, byTable, byDish, timedDishes, kitchenBoard, readOrders, createKitchenReader };
})();

if (typeof module !== "undefined") module.exports = DukeOrders;
