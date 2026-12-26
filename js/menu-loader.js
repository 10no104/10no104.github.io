// Only public, read-only menu requests are safe to retry.
window.MenuLoader = (() => {
  function completeMenu(result, branch) {
    const ids = new Set();
    return result?.branch === branch && result.unchanged === false
      && typeof result.revision === "string" && result.revision.trim().length > 0
      && Array.isArray(result.items) && result.items.every(item => {
        if (!Number.isSafeInteger(item?.id) || item.id <= 0 || ids.has(item.id)) return false;
        ids.add(item.id);
        return [item.category, item.label, item.name_ko, item.name_en, item.translation_en,
          item.flavor_group?.nameKo, item.flavor_group?.nameEn, item.flavor_group?.translationEn,
          item.description, item.image_url]
          .every(value => value == null || typeof value === "string")
          && (item.name_ko?.trim() || item.name_en?.trim())
          && (item.price === null || (Number.isFinite(item.price) && item.price >= 0))
          && (item.flavor_group == null || (typeof item.flavor_group.id === "string" && item.flavor_group.id.trim()));
      });
  }

  // A saved menu is only a candidate. Never display it before the server
  // confirms the exact branch and revision, even after a timeout.
  async function readPublic({ url, anonKey }, branch, signal) {
    const key = `ehwa:public-menu:v2:${branch}`;
    let cached;
    try {
      const saved = JSON.parse(window.localStorage.getItem(key));
      if (completeMenu(saved, branch)) cached = saved;
    } catch {
      // Corrupt data and blocked storage both require a full live response.
    }
    const headers = { apikey: anonKey, Authorization: `Bearer ${anonKey}` };
    const response = await fetch(`${url}/rest/v1/rpc/get_public_menu_if_changed`, {
      method: "POST", signal, cache: "no-store",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ p_branch: branch, p_known_revision: cached?.revision || null })
    });
    if (response.status === 404 && (await response.json()).code === "PGRST202") {
      // Support the interval between publishing the site and installing the RPC.
      const endpoint = new URL(`${url}/rest/v1/menu_items`);
      endpoint.searchParams.set("select", "id,sort_order,all_sort_order,category,label,name_ko,name_en,description,price,image_url,tags,ingredient,flavor_group");
      endpoint.searchParams.set("is_available", "eq.true");
      endpoint.searchParams.set("or", `(branches.eq.both,branches.eq.${branch})`);
      endpoint.searchParams.set("order", "sort_order.asc.nullslast,id.asc");
      const legacy = await fetch(endpoint.toString(), { signal, cache: "no-store", headers });
      if (!legacy.ok) throw Object.assign(new Error("Menu request failed"), { status: legacy.status });
      return legacy.json();
    }
    if (!response.ok) throw Object.assign(new Error("Menu request failed"), { status: response.status });
    const result = await response.json();
    if (cached && result?.branch === branch && result.unchanged === true
        && result.revision === cached.revision && !("items" in result)) return cached.items;
    if (!completeMenu(result, branch)) throw new Error("Invalid menu response");
    try {
      window.localStorage.setItem(key, JSON.stringify(result));
    } catch {
      // Storage is optional, including when its quota is reached.
    }
    return result.items;
  }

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

  return { start, readPublic };
})();
