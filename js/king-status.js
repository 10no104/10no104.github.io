const KingStatus = (() => {
  "use strict";

  const statuses = { OPEN: "영업 중", READY: "영업 전", CLOSED: "영업 종료", HISTORY: "영업 기록", EMPTY: "기록 없음" };
  const currency = new Intl.NumberFormat("en-CA", { style: "currency", currency: "CAD" });
  const money = cents => currency.format(cents / 100);
  const clock = new Intl.DateTimeFormat("ko-KR", {
    timeZone: "America/Toronto", hourCycle: "h23", hour: "2-digit", minute: "2-digit", second: "2-digit"
  });
  const eventTime = new Intl.DateTimeFormat("ko-KR", {
    timeZone: "America/Toronto", hourCycle: "h23", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit"
  });
  const calendar = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Toronto", year: "numeric", month: "2-digit", day: "2-digit"
  });

  // Advance a calendar date independently of the device's timezone and daylight saving time.
  function stepDate(value, days) {
    const date = new Date(value + "T00:00:00Z");
    date.setUTCDate(date.getUTCDate() + days);
    return date.toISOString().slice(0, 10);
  }

  function summarize(data, branches) {
    const date = data?.[0]?.business_date;
    const today = data?.[0]?.today || date;
    if (!date || date > today || data.length !== branches.length) throw new Error("Incomplete King branch status");
    const past = date < today;
    const summary = {
      date, today, past, tables: 0, guests: 0, cumulative: 0, sales: 0,
      drink: 0, food: 0, unclassified: 0, voidCount: 0, voidCents: 0, locations: []
    };
    for (const { key } of branches) {
      const row = data.find(item => item.branch === key);
      if (!row || !Object.hasOwn(statuses, row.status) || row.business_date !== date ||
          (row.today || date) !== today || past !== ["HISTORY", "EMPTY"].includes(row.status)) {
        throw new Error("Invalid King branch status");
      }
      const tables = past ? row.party_count : row.active_tables;
      const guests = past ? row.guest_count : row.active_guests;
      const voids = row.voids || [];
      if (![tables, guests, row.paid, row.total].every(Number.isFinite) ||
          !voids.every(v => Number.isFinite(v.amount) && v.amount >= 0 && v.quantity > 0)) {
        throw new Error("Invalid King branch totals");
      }
      // Queen has already applied all adjustments to the bill.
      const total = Math.round(row.total * 100);
      const paid = Math.round(row.paid * 100);
      // Earlier snapshots only populated guest_count for historical dates.
      // Don't display their zero placeholder as today's attendance.
      const split = [row.drink_total, row.food_total, row.unclassified_total];
      const legacy = split.every(value => value === undefined);
      const cumulative = past || !legacy ? row.guest_count : null;
      const [drink, food, unclassified] = split.map(value => legacy ? null : Math.round(value * 100));
      if (!legacy && (!split.every(value => Number.isFinite(value) && value >= 0)
          || drink + food + unclassified !== total || !Number.isSafeInteger(cumulative) || cumulative < 0)) {
        throw new Error("Invalid King sales breakdown or guest count");
      }
      const voidCents = voids.reduce((sum, v) => sum + Math.round(v.amount * 100), 0);
      summary.tables += tables;
      summary.guests += guests;
      summary.sales += total;
      summary.voidCount += voids.length;
      summary.voidCents += voidCents;
      const stats = { cumulative, drink, food, unclassified };
      for (const [field, value] of Object.entries(stats)) {
        summary[field] = value === null || summary[field] === null ? null : summary[field] + value;
      }
      summary.locations.push({
        ...stats, row, tables, guests, total, paid, due: Math.max(0, total - paid), voids, voidCents
      });
    }
    return summary;
  }

  function voidLabel(count, cents) {
    return count + "건 · " + money(cents);
  }

  function renderVoids(card, { voids, voidCents }) {
    const details = card.querySelector(".status-voids");
    card.querySelector(".status-void-empty").hidden = voids.length > 0;
    details.hidden = !voids.length;
    if (!voids.length) details.open = false;
    details.querySelector("span").textContent = voidLabel(voids.length, voidCents);
    details.querySelector("ul").replaceChildren(...voids.map(entry => {
      const item = document.createElement("li");
      const info = document.createElement("div");
      const header = document.createElement("small");
      const name = document.createElement("strong");
      const reason = document.createElement("span");
      const amount = document.createElement("b");
      header.textContent = [eventTime.format(new Date(entry.at)), entry.table, "#" + entry.order_id].filter(Boolean).join(" · ");
      name.textContent = entry.name + " × " + entry.quantity;
      reason.textContent = entry.reason || "사유 미기재";
      amount.textContent = money(Math.round(entry.amount * 100));
      info.append(header, name, reason);
      item.append(info, amount);
      return item;
    }));
  }

  function renderParties(details, row, past) {
    const parties = (past ? row.visits : row.parties) || [];
    details.querySelector("strong").textContent = past ? "방문 내역" : "테이블별 인원";
    details.querySelector("span").textContent = parties.length + "팀";
    details.querySelector("ul").replaceChildren(...parties.map(party => {
      const item = document.createElement("li");
      const count = document.createElement("b");
      const when = past ? eventTime.format(new Date(party.at)) + " · " : "";
      item.textContent = when + (party.tables.join(" + ") || "미배정") + (party.previous_day ? " · 이전 영업일" : "");
      count.textContent = party.guests + "명";
      item.append(count);
      return item;
    }));
  }

  // Express a shift relative to its business date, not the browser's local date.
  function shiftTime(value, businessDate) {
    if (!value) return "미입력";
    const instant = new Date(value);
    const date = calendar.format(instant);
    const time = clock.format(instant).slice(0, 5);
    if (date === businessDate) return time;
    return date === stepDate(businessDate, 1) ? "익일 " + time : eventTime.format(instant);
  }

  function detailRow(title, value, style = "") {
    const row = document.createElement("li");
    row.className = style;
    const label = document.createElement("span");
    const text = document.createElement("b");
    label.textContent = title;
    text.textContent = value;
    row.append(label, text);
    return row;
  }

  // Products already include quantity and price adjustments from the daily ledger.
  // A shot and a bottle of the same spirit must never be added together.
  function productGroups(products) {
    const bucket = (title, unit) => ({ title, unit, items: [], quantity: 0, cents: 0 });
    const bottles = bucket("병 단위 주류", "병");
    const shots = bucket("샷", "샷");
    const drinks = bucket("기타 주류·음료");
    const food = bucket("음식");
    const unknown = bucket("미분류");
    for (const item of products) {
      const category = (item.category || "").trim().toLowerCase();
      let group = food;
      if (/drink|beverage/.test(category)) group = item.unit === "병" ? bottles : item.unit === "샷" ? shots : drinks;
      else if (["", "unassigned", "uncategorized"].includes(category)) group = unknown;
      group.items.push(item);
      group.quantity += item.quantity;
      group.cents += Math.round(item.amount * 100);
    }
    const groups = [bottles, shots, drinks, food, unknown].filter(group => group.items.length);
    for (const group of groups) {
      group.items.sort((a, b) => b.quantity - a.quantity || b.amount - a.amount);
    }
    return groups;
  }

  function renderProducts(card, { products }) {
    const details = card.querySelector(".status-products");
    const list = details.querySelector("ul");
    const summary = details.querySelector("summary span");
    list.replaceChildren();
    details.hidden = !products?.length;
    if (details.hidden) {
      summary.textContent = "";
      details.open = false;
      return;
    }
    const groups = productGroups(products);
    details.querySelector("p").hidden = !products.some(item => /drink|beverage/i.test(item.category));
    const counts = groups.filter(group => group.unit).map(group => group.quantity + group.unit);
    summary.textContent = counts.length ? counts.join(" · ") : products.length + "종";
    for (const { title, unit, items, quantity, cents } of groups) {
      const count = unit ? quantity + unit : items.length + "종";
      list.append(detailRow(title + " · " + count, money(cents), "status-group"));
      for (const item of items) {
        const line = detailRow(item.name || item.name_en || "메뉴", item.quantity + (item.unit || "개"), "status-product");
        const amount = document.createElement("span");
        amount.textContent = money(Math.round(item.amount * 100));
        line.append(amount);
        list.append(line);
      }
    }
  }

  function renderClosing(card, { closing, business_date }) {
    const details = card.querySelector(".status-closing");
    const list = details.querySelector("ul");
    const summary = details.querySelector("summary span");
    list.replaceChildren();
    details.hidden = !closing;
    if (!closing) {
      details.open = false;
      summary.textContent = "";
      return;
    }
    const { closed_at, recorded_at, updated_at, shifts = [] } = closing;
    const close = shiftTime(closed_at, business_date);
    summary.textContent = (recorded_at ? close + " 마감" : "임시 저장") + " · 서버 " + shifts.length + "명";
    const saved = recorded_at || updated_at ? new Date(recorded_at || updated_at) : null;
    list.append(
      detailRow("마감 시간", close),
      detailRow(recorded_at ? "DB 기록 시간" : "임시 저장 시간", saved ? calendar.format(saved) + " " + clock.format(saved) : "—")
    );
    if (shifts.length) {
      list.append(detailRow("서버", "출근 → 퇴근", "status-group"));
      for (const { name, start, end } of shifts) {
        list.append(detailRow(name || "이름 미입력", shiftTime(start, business_date) + " → " + shiftTime(end, business_date)));
      }
    }
    for (const [key, label] of [
      ["void_notes", "보이드 메모"], ["missing", "없는 것"], ["restocked", "채운 것"]
    ]) {
      if (Object.hasOwn(closing, key)) list.append(detailRow(label, closing[key] || "—", "status-note"));
    }
    // Older reports stored handover notes separately from requests.
    const combined = [closing.needs, closing.notes].filter(Boolean).join("\n");
    list.append(detailRow("더 있으면 좋은 것", combined || "—", "status-note"));
  }

  function renderStats(element, stats, past) {
    const { tables, guests, cumulative, drink, food, unclassified } = stats;
    const tableStat = element.querySelector('[data-stat="tables"]');
    const guestStat = element.querySelector('[data-stat="guests"]');
    tableStat.previousElementSibling.textContent = past ? "방문 팀" : "사용 중 테이블";
    guestStat.parentElement.hidden = past;
    tableStat.textContent = tables + (past ? "팀" : "개");
    guestStat.textContent = past ? "—" : guests + "명";
    element.querySelector('[data-stat="cumulative"]').textContent = cumulative === null ? "—" : cumulative + "명";
    element.querySelector('[data-stat="sales"]').textContent = money(stats.total ?? stats.sales);
    element.querySelector('[data-stat="drink"]').textContent = drink === null ? "—" : money(drink);
    element.querySelector('[data-stat="food"]').textContent = food === null ? "—" : money(food);
    const other = element.querySelector('[data-stat="unclassified"]');
    other.parentElement.hidden = !unclassified;
    other.textContent = unclassified ? money(unclassified) : "—";
  }

  function create(client, branches, prefix) {
    const panel = document.getElementById("statusAdminPanel");
    const overview = panel.querySelector(".status-overview");
    const date = document.getElementById("branchStatusDate");
    const time = document.getElementById("branchStatusTime");
    const error = document.getElementById("branchStatusError");
    const button = document.getElementById("branchStatusRefresh");
    const picker = document.getElementById("branchStatusPicker");
    const prev = document.getElementById("branchStatusPrev");
    const next = document.getElementById("branchStatusNext");
    const todayButton = document.getElementById("branchStatusToday");
    const template = document.getElementById("branchStatusTemplate");
    const container = document.getElementById("branchStatusCards");
    const dialog = document.getElementById("branchStatusDetail");
    const body = dialog.querySelector(".status-detail-body");
    const title = document.getElementById("branchDetailTitle");
    const day = document.getElementById("branchDetailDate");
    const parties = document.getElementById("branchDetailParties");
    let snapshot = null;
    const cards = branches.map(({ key, label }, index) => {
      const card = template.content.firstElementChild.cloneNode(true);
      card.querySelector("h3").textContent = label;
      const detail = card.querySelector(".status-detail");
      detail.setAttribute("aria-label", label + " Detail · 상세 보기");
      detail.addEventListener("click", () => showDetail(index));
      const link = card.querySelector("a");
      link.href = prefix + key + "/queen.html";
      link.setAttribute("aria-label", label + " Queen 열기 (새 탭)");
      container.append(card);
      return card;
    });
    let active = false;
    let request = null;
    let selected = null;

    function closeDetail() {
      if (dialog.open) dialog.close();
      body.replaceChildren();
      title.textContent = day.textContent = "";
      day.removeAttribute("datetime");
    }

    // Keep the modal on exactly the same branch and business date as its card.
    // Table names and individual group sizes are only rendered inside the modal.
    function showDetail(index) {
      if (!active || !snapshot || dialog.open || request) return;
      const card = cards[index];
      const { row } = snapshot.locations[index];
      title.textContent = branches[index].label + " 상세";
      day.dateTime = day.textContent = snapshot.date;
      const groups = parties.content.firstElementChild.cloneNode(true);
      renderParties(groups, row, snapshot.past);
      const sections = [
        [card.querySelector(".status-products").cloneNode(true), "이 영업일에 판매한 품목이 없어요."],
        [groups, snapshot.past ? "방문 기록이 없어요." : "현재 사용 중인 테이블이 없어요."],
        [card.querySelector(".status-closing").cloneNode(true), "저장된 마감 기록이 없어요."],
        [card.querySelector(".status-voids").cloneNode(true), "Void 내역이 없어요."]
      ];
      for (const [section, empty] of sections) {
        section.removeAttribute("hidden");
        section.open = true;
        const list = section.querySelector("ul");
        if (!list.children.length) {
          section.querySelector("p")?.remove();
          const message = document.createElement("li");
          message.className = "status-no-records";
          message.textContent = empty;
          list.append(message);
        }
        body.append(section);
      }
      dialog.showModal();
      body.scrollTop = 0;
    }

    dialog.querySelector("[data-close]").addEventListener("click", closeDetail);
    dialog.addEventListener("close", () => { if (!dialog.open) closeDetail(); });
    dialog.addEventListener("click", event => {
      if (event.target === dialog) return closeDetail();
      const link = event.target.closest("[data-section]");
      if (!link) return;
      const section = body.querySelector(".status-" + link.dataset.section);
      section.open = true;
      section.querySelector("summary").focus({ preventScroll: true });
      body.scrollTop = section.offsetTop;
    });

    function clear(message = "") {
      closeDetail();
      snapshot = null;
      panel.querySelectorAll("[data-stat]").forEach(el => el.textContent = "—");
      panel.querySelectorAll('[data-stat="unclassified"]').forEach(el => el.parentElement.hidden = true);
      for (const card of cards) {
        const badge = card.querySelector(".status-badge");
        card.querySelector(".status-detail").disabled = true;
        badge.textContent = message ? "확인 불가" : "확인 중";
        delete badge.dataset.state;
        card.querySelector(".status-void-empty").hidden = true;
        for (const details of card.querySelectorAll("details")) {
          details.open = false;
          details.hidden = true;
          details.querySelector("span").textContent = "";
          details.querySelector("ul").replaceChildren();
        }
      }
      time.textContent = "";
      error.textContent = message;
      error.hidden = !message;
    }

    function setDateControls(value) {
      picker.value = value;
      picker.disabled = prev.disabled = !value;
      next.disabled = !value || value >= picker.max;
      date.textContent = selected ? "지난 영업일" : "오늘 영업일";
    }

    function render(data) {
      const summary = summarize(data, branches);
      if (summary.date !== (selected || summary.today)) throw new Error("Wrong business date");
      cards.forEach((card, index) => {
        const stats = summary.locations[index];
        const { row, paid, due } = stats;
        const badge = card.querySelector(".status-badge");
        badge.textContent = statuses[row.status];
        badge.dataset.state = row.status;
        renderStats(card, stats, summary.past);
        card.querySelector('[data-stat="paid"]').textContent = money(paid);
        card.querySelector('[data-stat="due"]').textContent = money(due);
        renderProducts(card, row);
        renderClosing(card, row);
        renderVoids(card, stats);
      });
      snapshot = summary;
      renderStats(overview, summary, summary.past);
      overview.querySelector('[data-stat="voids"]').textContent = voidLabel(summary.voidCount, summary.voidCents);
      picker.max = summary.today;
      setDateControls(summary.date);
      time.textContent = clock.format(new Date()) + " 조회 · 토론토 시간";
      error.hidden = true;
    }

    async function refresh() {
      if (!active) return;
      closeDetail();
      for (const card of cards) card.querySelector(".status-detail").disabled = true;
      request?.abort();
      const current = request = new AbortController();
      const timeout = setTimeout(() => current.abort(), 15000);
      button.disabled = true;
      try {
        const result = await client.rpc("king_branch_status", { p_business_date: selected }).abortSignal(current.signal);
        if (request !== current) return;
        if (result.error) throw result.error;
        render(result.data);
      } catch (reason) {
        if (request !== current) return;
        window.ehwaReportError?.("king-status", reason);
        clear(reason?.code === "42501" ? "관리자 계정으로 다시 로그인해 주세요."
          : "현황을 불러오지 못했어요. 잠시 후 새로고침해 주세요.");
      } finally {
        clearTimeout(timeout);
        if (request === current) {
          request = null;
          button.disabled = false;
          for (const card of cards) card.querySelector(".status-detail").disabled = !snapshot;
        }
      }
    }

    function selectDate(value) {
      selected = value && value < picker.max ? value : null;
      setDateControls(selected || picker.max);
      clear();
      void refresh();
    }

    button.addEventListener("click", refresh);
    todayButton.addEventListener("click", () => selectDate(null));
    prev.addEventListener("click", () => selectDate(stepDate(picker.value, -1)));
    next.addEventListener("click", () => selectDate(stepDate(picker.value, 1)));
    picker.addEventListener("change", () => {
      if (!picker.validity.valid) setDateControls(selected || picker.max);
      else selectDate(picker.value);
    });

    return {
      setActive(value) {
        if (active === value) return;
        active = value;
        if (active) void refresh();
        else {
          request?.abort();
          request = null;
          button.disabled = false;
          clear();
        }
      }
    };
  }

  return { create, summarize, stepDate, shiftTime, productGroups };
})();

if (typeof module !== "undefined") module.exports = KingStatus;
