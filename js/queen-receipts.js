// Closed receipts are scoped to the original party, never the current occupant of a table.
(() => {
  const dialog = document.createElement("dialog");
  dialog.id = "queenReceiptDialog";
  dialog.setAttribute("aria-labelledby", "receiptTitle");
  dialog.innerHTML = `<header><div><small></small><h3 id="receiptTitle" tabindex="-1" autofocus></h3></div>
    <button type="button" data-dismiss-receipt aria-label="Close past bill">×</button></header>
    <div class="receipt-body"></div>`;
  document.body.append(dialog);
  const body = dialog.querySelector(".receipt-body");
  const title = dialog.querySelector("h3");
  const branch = branchLabel.toLowerCase();
  let current = null;

  const methodName = method => method === "cash" ? "Cash" : method === "card" ? "Card"
    : method === "cashier" ? "Cashier" : "Other";
  const tenderText = entry => `${methodName(entry.method)} · ${displayCents(entry.cents)}`;
  const received = payment => DiningBill.cents(payment.amount) + Number(payment.rounding_cents || 0);
  const settlement = payment => payment.corrections?.at(-1)?.settlement
    || [{ method: payment.payment_method, cents: received(payment) }];

  function shareDescription(plan, itemId) {
    if (!plan) return "";
    const bill = plan.active + 1;
    const groups = plan.groups.filter(group => group.id === itemId && group.owners.includes(bill));
    const whole = groups.filter(group => group.owners.length === 1).length;
    const parts = groups.filter(group => group.owners.length > 1).map(group =>
      `${group.owners.filter(owner => owner === bill).length}/${group.owners.length}`);
    return [whole ? `${whole}×` : "", ...parts].filter(Boolean).join(" + ");
  }

  function billName(payment, index) {
    const plan = payment.plan;
    if (!plan) return `Payment ${index + 1}`;
    return `Bill ${plan.active + 1} of ${plan.count}`;
  }

  function paymentCard(payment, index, items, editable) {
    const plan = payment.plan;
    const even = plan?.groups.find(group => group.id === 0 && group.owners.includes(plan.active + 1));
    const split = even
      ? `Split evenly · ${even.owners.filter(owner => owner === plan.active + 1).length}/${even.owners.length} of bill`
      : plan ? "By item" : "";
    const history = payment.corrections || [];
    const lines = payment.allocations.map(allocation => {
      const id = Number(allocation.order_item_id);
      const item = items.get(id);
      const name = item?.name_en || item?.name_ko || "Menu item";
      const prefix = shareDescription(plan, id);
      return `<li><span>${prefix ? `<b>${prefix}</b> ` : ""}${escapeHtml(name)}</span>
        <b>${formatRequestMoney(allocation.amount)}</b></li>`;
    });
    return `<article class="receipt-payment">
      <header><div><strong>${billName(payment, index)}</strong>
        <small>${[split, formatRequestClock(payment.created_at)].filter(Boolean).join(" · ")}</small></div>
        <strong>${displayCents(received(payment))}</strong></header>
      <ul>${lines.join("")}
        ${payment.rounding_cents ? `<li>Split rounding<b>+${displayCents(payment.rounding_cents)}</b></li>` : ""}
      </ul>
      ${settlement(payment).map((entry, i) => `<div class="receipt-tender">
        <b>${tenderText(entry)}</b>
        ${editable ? `<button type="button" data-correct-payment="${Number(payment.payment_id)}" data-entry="${i}">Correct payment</button>` : ""}
      </div>`).join("")}
      ${history.length ? `<details><summary>Correction history (${history.length})</summary>
        ${history.map(change => `<p><b>Voided · ${tenderText(change.voided)}</b>
          <br>Replaced with ${change.replacements.map(tenderText).join(" + ")}
          <br>${escapeHtml(change.reason)} · ${formatRequestClock(change.created_at)}</p>`).join("")}
      </details>` : ""}
    </article>`;
  }

  function showHistory(message = "") {
    const { data } = current;
    current.edit = null;
    title.textContent = "Past bill";
    const items = new Map(data.items.map(item => [Number(item.order_item_id), item]));
    const gross = data.payments.reduce((sum, payment) => sum + received(payment), 0);
    body.innerHTML = `${message ? `<p class="receipt-notice" role="status">${escapeHtml(message)}</p>` : ""}
      <div class="receipt-totals">
        <div>Total incl. tax<b>${formatRequestMoney(data.total)}</b></div>
        <div>Paid<b>${formatRequestMoney(data.paid)}</b></div>
        <div>Received<b>${displayCents(gross)}</b></div>
      </div>
      ${data.payments.map((payment, i) => paymentCard(payment, i, items, data.can_correct === true)).join("")
        || "<p>No payment records for this visit.</p>"}`;
    body.scrollTop = 0;
  }

  function checkHistory(data, partyId) {
    if (!data || Number(data.party_id) !== partyId || data.branch !== branch || data.party_status !== "CLOSED"
        || !Array.isArray(data.items) || !Array.isArray(data.payments)
        || data.payments.some(payment => !Array.isArray(payment.allocations)
          || !Number.isSafeInteger(received(payment)) || received(payment) <= 0
          || settlement(payment).reduce((sum, part) => sum + part.cents, 0) !== received(payment))) {
      throw new Error("Invalid past receipt");
    }
    return data;
  }

  async function recall(session) {
    const visit = current = { session, partyId: session.partyId };
    const tables = session.tableCodes.join(" + ");
    dialog.querySelector("header small").textContent = `Table ${tables} · ${state.orderHistoryDate} · #${session.partyId}`;
    title.textContent = "Past bill";
    body.innerHTML = '<p role="status">Loading payments…</p>';
    if (!dialog.open) dialog.showModal();
    try {
      const result = await callQueenDiningRpc("get_queen_payment_history", {
        p_branch: branch, p_party_id: visit.partyId
      });
      if (current !== visit || !dialog.open || staffLocked) return;
      visit.data = checkHistory(result, visit.partyId);
      showHistory();
    } catch {
      if (current !== visit || !dialog.open || staffLocked) return;
      body.innerHTML = '<p role="alert">Payment details unavailable. Check this visit and try again.</p><button type="button" data-reload-receipt>Retry</button>';
    }
  }

  document.getElementById("orderHistoryList").addEventListener("click", event => {
    const button = event.target.closest("[data-history-receipt]");
    if (!button || staffLocked || dialog.open) return;
    const session = getPastOrderHistorySessions().find(s => s.partyId === Number(button.dataset.historyReceipt));
    if (session?.partyId) recall(session);
  });

  function entryMarkup(entry, index) {
    return `<div class="receipt-entry" data-index="${index}">
      <label>Amount ${index + 1}<input type="text" inputmode="decimal" maxlength="13" autocomplete="off"
        value="${escapeHtml(entry.amount)}" required aria-label="Amount ${index + 1}"></label>
      <div class="receipt-methods">${["cash", "card"].map(method => `<button type="button"
        data-new-method="${method}" aria-pressed="${entry.method === method}">${methodName(method)}</button>`).join("")}</div>
      ${index ? '<button type="button" data-delete-entry aria-label="Remove this amount">×</button>' : ""}
    </div>`;
  }

  function renderEdit() {
    const { payment, entries, original, reason } = current.edit;
    title.textContent = `Correct ${billName(payment, current.data.payments.indexOf(payment))}`;
    body.innerHTML = `<form class="receipt-edit">
      <p><b>Void ${tenderText(original)}</b> · ${formatRequestClock(payment.created_at)}<br>
        Only this payment will be replaced. The original items and other payments stay unchanged.</p>
      <label>Reason for correction<input type="text" name="reason" maxlength="200" required
        autocomplete="off" placeholder="What was recorded incorrectly?" value="${escapeHtml(reason)}"></label>
      <div class="receipt-entries">${entries.map(entryMarkup).join("")}</div>
      <div class="receipt-check"><button type="button" data-add-entry>Split amount</button>
        <strong role="status"></strong></div>
      <p class="receipt-warning">Queen records only. Handle any card refund or new charge on the terminal separately.</p>
      <p role="alert" hidden></p>
      <div class="receipt-actions">
        <button type="button" data-cancel-correction>Cancel</button>
        <button type="submit" data-save-correction>Void &amp; re-settle</button>
      </div>
    </form>`;
    updateEdit();
  }

  function updateEdit() {
    const edit = current.edit;
    const replacements = edit.entries.map(entry => ({
      method: entry.method, cents: DiningBill.cashCents(entry.amount)
    }));
    const remaining = edit.original.cents - replacements.reduce((sum, part) => sum + (part.cents || 0), 0);
    const maximum = 101 - settlement(edit.payment).length;
    body.querySelector("[data-add-entry]").disabled = edit.entries.length >= maximum;
    body.querySelector(".receipt-check strong").textContent = remaining === 0
      ? `Total ${displayCents(edit.original.cents)}` : `${displayCents(Math.abs(remaining))} ${remaining > 0 ? "left" : "over"}`;
    const valid = !remaining && edit.reason.trim() && replacements.every(part => part.method && part.cents > 0);
    body.querySelector("[data-save-correction]").disabled = !valid;
    return valid ? replacements : null;
  }

  function editAction(button) {
    const edit = current.edit;
    const index = Number(button.closest("[data-index]")?.dataset.index);
    if (button.hasAttribute("data-cancel-correction")) return showHistory();
    if (button.dataset.newMethod) {
      edit.entries[index].method = button.dataset.newMethod;
      button.parentElement.querySelectorAll("button").forEach(b => b.setAttribute("aria-pressed", String(b === button)));
      updateEdit();
    } else if (button.hasAttribute("data-add-entry")) {
      const allocated = edit.entries.reduce((sum, row) => sum + (DiningBill.cashCents(row.amount) || 0), 0);
      let left = edit.original.cents - allocated;
      if (edit.entries.length === 1 && !left) {
        left = Math.floor(edit.original.cents / 2);
        edit.entries[0].amount = ((edit.original.cents - left) / 100).toFixed(2);
      }
      edit.entries.push({ amount: left > 0 ? (left / 100).toFixed(2) : "", method: "" });
      renderEdit();
    } else if (button.hasAttribute("data-delete-entry")) {
      edit.entries.splice(index, 1);
      renderEdit();
    }
  }

  body.addEventListener("input", event => {
    const edit = current?.edit;
    if (!edit || edit.busy) return;
    const input = event.target;
    if (input.name === "reason") edit.reason = input.value;
    else edit.entries[Number(input.closest("[data-index]").dataset.index)].amount = input.value;
    updateEdit();
  });

  dialog.addEventListener("click", event => {
    if (!current || current.edit?.busy) return;
    const button = event.target.closest("button");
    if (button?.hasAttribute("data-dismiss-receipt") || event.target === dialog) return dialog.close();
    if (!button || button.disabled) return;
    if (button.hasAttribute("data-reload-receipt")) return recall(current.session);
    if (current.edit) return editAction(button);
    if (!button.dataset.correctPayment || !current.data?.can_correct || staffLocked) return;
    const payment = current.data.payments.find(p => p.payment_id === Number(button.dataset.correctPayment));
    const index = Number(button.dataset.entry);
    const original = settlement(payment)[index];
    current.edit = {
      payment, index, original, reason: "", busy: false,
      entries: [{ method: "", amount: (original.cents / 100).toFixed(2) }]
    };
    renderEdit();
    body.scrollTop = 0;
  });

  body.addEventListener("submit", async event => {
    event.preventDefault();
    const visit = current;
    const edit = visit?.edit;
    if (!edit || edit.busy || staffLocked) return;
    const replacements = updateEdit();
    if (!replacements) return;
    const { payment, original, index } = edit;
    const payload = {
      p_branch: branch, p_party_id: visit.partyId, p_payment_id: payment.payment_id,
      p_revision: payment.corrections?.at(-1)?.revision || 0, p_entry: index,
      p_replacements: replacements, p_reason: edit.reason.trim()
    };
    const fingerprint = JSON.stringify(payload);
    if (edit.attempt?.fingerprint !== fingerprint) {
      edit.attempt = { fingerprint, key: createPaymentIdempotencyKey() };
    }
    edit.busy = true;
    const approved = await queenMessage("Void and re-settle this payment?",
      `Table ${visit.session.tableCodes.join(" + ")} · Receipt #${payment.payment_id}\nVoid ${tenderText(original)}\nRecord ${replacements.map(tenderText).join(" + ")}\n\n${payload.p_reason}\n\nNo terminal charge or refund will be made.`,
      "Confirm correction");
    edit.busy = false;
    if (!approved || current !== visit || !dialog.open || staffLocked) return;
    edit.busy = true;
    dialog.inert = true;
    body.querySelector("[data-save-correction]").textContent = "Saving…";
    try {
      const result = await callQueenDiningRpc("correct_queen_payment", {
        ...payload, p_idempotency_key: edit.attempt.key
      });
      if (current !== visit || !dialog.open || staffLocked) return;
      const updated = checkHistory(result, visit.partyId);
      const receipt = updated.payments.find(p => p.payment_id === payment.payment_id);
      if (!receipt?.corrections?.some(c => c.revision === payload.p_revision + 1)) throw new Error("Unverified correction");
      visit.data = updated;
      showHistory(`Corrected receipt #${payment.payment_id}. Other payments are unchanged.`);
    } catch (error) {
      if (current !== visit || !dialog.open || staffLocked) return;
      if (/RECEIPT_CHANGED|CORRECTION_KEY_CONFLICT/.test(error.message)) {
        current.edit = null;
        body.innerHTML = '<p role="alert">This payment changed. Reload the bill before making a correction.</p><button type="button" data-reload-receipt>Reload bill</button>';
      } else {
        const alert = body.querySelector('[role="alert"]');
        alert.hidden = false;
        alert.textContent = "Could not verify the correction. Retry with the same details or reopen this receipt to check it.";
        body.querySelector("[data-save-correction]").textContent = "Retry";
      }
    } finally {
      edit.busy = false;
      dialog.inert = false;
    }
  });
  dialog.addEventListener("cancel", event => {
    if (current?.edit?.busy) event.preventDefault();
  });
  dialog.addEventListener("close", () => {
    if (dialog.open) return;
    current = null;
    body.replaceChildren();
  });
})();
