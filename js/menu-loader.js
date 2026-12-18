// Only public, read-only menu requests are safe to retry.
window.MenuLoader = (() => {
  async function attempt(read) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 7000);
    try {
      return await read(controller.signal);
    } catch (error) {
      if (!controller.signal.aborted) throw error;
      throw new DOMException("Menu request timed out", "TimeoutError");
    } finally {
      clearTimeout(timer);
    }
  }

  async function readLive(read) {
    try {
      return await attempt(read);
    } catch (error) {
      const transient = error.name === "TypeError" || error.name === "TimeoutError"
        || error.status === 408 || error.status >= 500;
      if (!transient) throw error;
      await new Promise(resolve => setTimeout(resolve, 500));
      return attempt(read);
    }
  }

  async function load(read, backup) {
    try {
      return { items: await readLive(read) };
    } catch (error) {
      if (!backup) throw error;
      const items = await attempt(backup);
      if (!items.length) throw new Error("Empty backup menu");
      return { items, liveError: error };
    }
  }

  function start({ read, backup, render }) {
    const notice = document.getElementById("menuNotice");
    const message = notice.querySelector("span");
    const retry = notice.querySelector("button");
    let loading = false;
    let showingBackup = false;
    async function refresh() {
      if (loading) return;
      loading = true;
      notice.hidden = false;
      retry.hidden = true;
      message.textContent = "Loading the menu…";
      try {
        const result = await load(read, backup);
        render(result.items);
        showingBackup = Boolean(result.liveError);
        if (showingBackup) window.ehwaReportError?.("menu-load", result.liveError);
        notice.hidden = !showingBackup;
        message.textContent = showingBackup
          ? "Showing the backup menu. Please confirm prices and availability with staff." : "";
      } catch (error) {
        window.ehwaReportError?.("menu-unavailable", error);
        message.textContent = showingBackup
          ? "Still showing the backup menu. Please confirm prices and availability with staff."
          : "Could not update the menu. Please try again or ask your server.";
      } finally {
        retry.hidden = false;
        loading = false;
      }
    }
    retry.addEventListener("click", refresh);
    return refresh();
  }

  return { start };
})();
