// A booking date identifies the evening service, including its after-midnight slots.
function createReservationDates({ openSheet, closeSheet, formatDisplayDate }) {
  const dateInput = document.getElementById("date");
  const dateGrid = document.getElementById("dateGrid");
  const details = document.getElementById("reservationDetails");
  const submit = document.querySelector("#reservationForm .submit-btn");
  const dialog = document.getElementById("sameDayDialog");
  const toronto = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Toronto", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", hourCycle: "h23"
  });

  const addDays = (value, days) => {
    const date = new Date(value + "T00:00:00Z");
    date.setUTCDate(date.getUTCDate() + days);
    return date.toISOString().slice(0, 10);
  };

  const bookingWindow = () => {
    const parts = Object.fromEntries(toronto.formatToParts(new Date()).map(({ type, value }) => [type, value]));
    const today = `${parts.year}-${parts.month}-${parts.day}`;
    const hour = Number(parts.hour);
    // Until 3 AM the previous evening is still in service. Tonight can be booked online.
    const first = hour < 3 ? addDays(today, -1) : today;
    const phoneOnly = hour < 3 || hour >= 17 ? first : null;
    return { today, first, phoneOnly };
  };

  const render = () => {
    const { today, first, phoneOnly } = bookingWindow();
    const selected = dateInput.value;
    details.hidden = submit.hidden = !selected;
    dateGrid.replaceChildren();
    for (let i = 0; i < 5; i += 1) {
      const value = addDays(first, i);
      const date = new Date(value + "T12:00:00");
      const button = document.createElement("button");
      button.type = "button";
      button.className = "date-chip";
      button.classList.toggle("is-active", selected === value);
      button.setAttribute("aria-pressed", String(selected === value));
      const weekday = value === today ? "Today" : date.toLocaleDateString("en-US", { weekday: "short" });
      const label = date.toLocaleDateString("en-US", { month: "short", day: "numeric" });
      button.innerHTML = `<strong>${weekday}</strong><span>${label}</span>`;
      if (value < today) {
        button.innerHTML = "<strong>Call now</strong><span>Until 3 AM</span>";
      }
      if (value === phoneOnly) button.setAttribute("aria-haspopup", "dialog");
      button.addEventListener("click", () => select(value));
      dateGrid.appendChild(button);
    }

    const more = document.createElement("button");
    more.type = "button";
    more.className = "date-chip more-chip";
    if (selected > addDays(first, 4)) {
      const label = formatDisplayDate(selected);
      more.classList.add("is-active");
      more.innerHTML = `<span>Chosen</span><strong>${label}</strong>`;
    } else {
      more.innerHTML = "<span>More</span><strong>Choose</strong>";
    }
    more.addEventListener("click", () => openSheet("date"));
    dateGrid.appendChild(more);
  };

  const reset = () => {
    dateInput.value = addDays(bookingWindow().today, 1);
    document.getElementById("reservationError").hidden = true;
    render();
  };

  const select = (value) => {
    closeSheet();
    const { first, phoneOnly } = bookingWindow();
    if (value === phoneOnly) {
      // A phone enquiry should not change the date or details of an online request.
      dateGrid.firstElementChild.focus();
      dialog.showModal();
      return;
    }
    if (value < first) {
      openSheet("date");
      return;
    }
    dateInput.value = value;
    document.getElementById("reservationError").hidden = true;
    render();
    dateGrid.querySelector(".is-active").focus();
  };

  document.getElementById("changeDate").addEventListener("click", () => {
    dialog.close();
  });

  const canSubmit = () => {
    const { first, phoneOnly } = bookingWindow();
    if (dateInput.value >= first && dateInput.value !== phoneOnly) return true;
    select(dateInput.value);
    return false;
  };

  const showReplyTiming = (visitDate) => {
    document.getElementById("replyTiming").textContent = visitDate < addDays(bookingWindow().today, 2)
      ? "We’ll text you before your visit."
      : "We’ll text you 2–5 days before your visit.";
  };

  reset();
  return { bookingWindow, select, reset, canSubmit, showReplyTiming };
}
