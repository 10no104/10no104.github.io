function setPrintSelection(numbers) {
  document.querySelectorAll("[data-print-qr]").forEach(item => {
    item.classList.toggle("skip-print", numbers != null && !numbers.includes(item.dataset.printQr));
  });
}

function printQrs(numbers) {
  setPrintSelection(numbers);
  window.print();
}

function setupQrPrinting() {
  const targets = document.querySelectorAll("[data-print-qr]");
  if (!targets.length) return;

  const dialog = document.createElement("dialog");
  dialog.className = "qr-picker";
  dialog.setAttribute("aria-labelledby", "pickerTitle");
  dialog.innerHTML = `
    <form method="dialog">
      <div class="picker-row">
        <h2 id="pickerTitle">${QR_STORE_LABEL} QR 선택</h2>
        <button type="button" class="picker-toggle">전체 선택</button>
      </div>
      <div class="picker-grid"></div>
      <div class="picker-row">
        <output aria-live="polite"></output>
        <button type="button" class="picker-cancel">취소</button>
        <button type="submit" class="picker-submit">인쇄</button>
      </div>
    </form>
  `;
  const form = dialog.querySelector("form");
  const grid = form.querySelector(".picker-grid");
  const toggle = form.querySelector(".picker-toggle");
  const submit = form.querySelector(".picker-submit");
  const count = form.querySelector("output");
  for (const target of targets) {
    const value = target.dataset.printQr;
    const label = document.createElement("label");
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.name = "qr";
    checkbox.value = value;
    const text = document.createElement("span");
    text.textContent = value === "cashier" ? "계산대 QR" : value.padStart(2, "0");
    label.append(checkbox, text);
    grid.append(label);
  }

  const boxes = grid.querySelectorAll("input");
  function updateCount() {
    const selected = grid.querySelectorAll(":checked").length;
    count.value = `${selected}개 선택`;
    submit.disabled = selected === 0;
    toggle.textContent = selected === boxes.length ? "전체 해제" : "전체 선택";
  }
  toggle.addEventListener("click", () => {
    const checkAll = !!grid.querySelector("input:not(:checked)");
    boxes.forEach(box => { box.checked = checkAll; });
    updateCount();
  });
  form.addEventListener("change", updateCount);
  form.querySelector(".picker-cancel").addEventListener("click", () => dialog.close());
  form.addEventListener("submit", event => {
    event.preventDefault();
    const numbers = new FormData(form).getAll("qr");
    if (!numbers.length) return;
    dialog.close();
    printQrs(numbers);
  });
  document.body.append(dialog);
  updateCount();

  const choose = document.getElementById("chooseQr");
  const all = document.getElementById("printAll");
  choose.addEventListener("click", () => dialog.showModal());
  all.addEventListener("click", () => printQrs());
  window.addEventListener("afterprint", () => setPrintSelection());
  choose.disabled = all.disabled = false;
}
