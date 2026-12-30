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

  function renderParties(card, row, past) {
    const details = card.querySelector(".status-parties");
    const parties = (past ? row.visits : row.parties) || [];
    details.hidden = !parties.length;
    if (!parties.length) details.open = false;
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
    const cards = branches.map(({ key, label }) => {
      const card = template.content.firstElementChild.cloneNode(true);
      card.querySelector("h3").textContent = label;
      const link = card.querySelector("a");
      link.href = prefix + key + "/queen.html";
      link.setAttribute("aria-label", label + " Queen 열기 (새 탭)");
      container.append(card);
      return card;
    });
    let active = false;
    let request = null;
    let selected = null;

    function clear(message = "") {
      panel.querySelectorAll("[data-stat]").forEach(el => el.textContent = "—");
      panel.querySelectorAll('[data-stat="unclassified"]').forEach(el => el.parentElement.hidden = true);
      for (const card of cards) {
        const badge = card.querySelector(".status-badge");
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
        renderVoids(card, stats);
        renderParties(card, row, summary.past);
      });
      renderStats(overview, summary, summary.past);
      overview.querySelector('[data-stat="voids"]').textContent = voidLabel(summary.voidCount, summary.voidCents);
      picker.max = summary.today;
      setDateControls(summary.date);
      time.textContent = clock.format(new Date()) + " 조회 · 토론토 시간";
      error.hidden = true;
    }

    async function refresh() {
      if (!active) return;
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

  return { create, summarize, stepDate };
})();

if (typeof module !== "undefined") module.exports = KingStatus;
