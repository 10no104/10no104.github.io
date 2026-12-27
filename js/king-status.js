const KingStatus = (() => {
  "use strict";

  const statuses = { OPEN: "영업 중", READY: "영업 전", CLOSED: "영업 종료" };
  const currency = new Intl.NumberFormat("en-CA", { style: "currency", currency: "CAD" });
  const clock = new Intl.DateTimeFormat("ko-KR", {
    timeZone: "America/Toronto", hourCycle: "h23", hour: "2-digit", minute: "2-digit", second: "2-digit"
  });

  function summarize(data, branches) {
    const date = data?.[0]?.business_date;
    if (!date || data.length !== branches.length) throw new Error("Incomplete King branch status");
    const summary = { date, tables: 0, guests: 0, sales: 0, locations: [] };
    for (const { key } of branches) {
      const row = data.find(item => item.branch === key);
      if (!row || !Object.hasOwn(statuses, row.status) || row.business_date !== date ||
          ![row.active_tables, row.active_guests, row.paid, row.total].every(Number.isFinite)) {
        throw new Error("Invalid King branch status");
      }
      const total = Math.round(row.total * 100);
      const paid = Math.round(row.paid * 100);
      summary.tables += row.active_tables;
      summary.guests += row.active_guests;
      summary.sales += total;
      summary.locations.push({ row, total, paid, due: Math.max(0, total - paid) });
    }
    return summary;
  }

  function create(client, branches, prefix) {
    const panel = document.getElementById("statusAdminPanel");
    const date = document.getElementById("branchStatusDate");
    const time = document.getElementById("branchStatusTime");
    const error = document.getElementById("branchStatusError");
    const button = document.getElementById("branchStatusRefresh");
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
    let timer, request;

    function clear(message = "") {
      panel.querySelectorAll("[data-stat]").forEach(el => el.textContent = "—");
      for (const card of cards) {
        const badge = card.querySelector(".status-badge");
        badge.textContent = message ? "확인 불가" : "확인 중";
        delete badge.dataset.state;
        const details = card.querySelector("details");
        details.open = false;
        details.hidden = true;
        details.querySelector("span").textContent = "";
        details.querySelector("ul").replaceChildren();
      }
      date.textContent = time.textContent = "";
      error.textContent = message;
      error.hidden = !message;
    }

    function renderStats(element, tables, guests, cents) {
      element.querySelector('[data-stat="tables"]').textContent = tables + "개";
      element.querySelector('[data-stat="guests"]').textContent = guests + "명";
      element.querySelector('[data-stat="sales"]').textContent = currency.format(cents / 100);
    }

    function render(data) {
      const summary = summarize(data, branches);
      cards.forEach((card, index) => {
        const { row, total, paid, due } = summary.locations[index];
        const badge = card.querySelector(".status-badge");
        badge.textContent = statuses[row.status];
        badge.dataset.state = row.status;
        renderStats(card, row.active_tables, row.active_guests, total);
        card.querySelector('[data-stat="paid"]').textContent = currency.format(paid / 100);
        card.querySelector('[data-stat="due"]').textContent = currency.format(due / 100);

        const details = card.querySelector("details");
        const parties = row.parties || [];
        details.hidden = !parties.length;
        if (!parties.length) details.open = false;
        details.querySelector("span").textContent = parties.length + "팀";
        details.querySelector("ul").replaceChildren(...parties.map(party => {
          const item = document.createElement("li");
          const count = document.createElement("b");
          item.textContent = (party.tables.join(" + ") || "미배정") + (party.previous_day ? " · 이전 영업일" : "");
          count.textContent = party.guests + "명";
          item.append(count);
          return item;
        }));
      });
      renderStats(panel.querySelector(".status-overview"), summary.tables, summary.guests, summary.sales);
      date.textContent = "영업일 " + summary.date;
      time.textContent = clock.format(new Date()) + " 기준 · 10초마다 자동 갱신";
      error.hidden = true;
    }

    async function refresh() {
      if (!active || document.hidden || request) return;
      clearTimeout(timer);
      const current = request = new AbortController();
      const timeout = setTimeout(() => current.abort(), 15000);
      button.disabled = true;
      try {
        const result = await client.rpc("king_branch_status").abortSignal(current.signal);
        if (request !== current) return;
        if (result.error) throw result.error;
        render(result.data);
      } catch (reason) {
        if (request !== current) return;
        clear(reason?.code === "42501" ? "관리자 계정으로 다시 로그인해 주세요."
          : "현황을 불러오지 못했어요. 잠시 후 새로고침해 주세요.");
      } finally {
        clearTimeout(timeout);
        if (request === current) {
          request = null;
          button.disabled = false;
          timer = setTimeout(refresh, 10000);
        }
      }
    }

    function syncVisibility() {
      clearTimeout(timer);
      request?.abort();
      request = null;
      button.disabled = false;
      if (active && !document.hidden) void refresh();
    }

    button.addEventListener("click", refresh);
    document.addEventListener("visibilitychange", syncVisibility);
    return {
      setActive(value) {
        if (active === value) return;
        active = value;
        if (!active) clear();
        syncVisibility();
      }
    };
  }

  return { create, summarize };
})();

if (typeof module !== "undefined") module.exports = KingStatus;
