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

  function ready() {
    return !document.hidden && window.navigator?.onLine !== false;
  }

  function networkError(error) {
    return !error.status && (error.name === "TypeError" || error.name === "NetworkError");
  }

  function transient(error) {
    return networkError(error) || error.name === "TimeoutError" || error.status === 408 || error.status >= 500;
  }

  async function readLive(read) {
    // A phone switching networks can reject both fetches within a second.
    // Allow one longer backoff only after two fast, response-less failures.
    const start = Date.now();
    let firstNetworkError;
    for (const delay of [500, 1500]) {
      try {
        return await attempt(read);
      } catch (error) {
        if (!transient(error) || !ready()) throw error;
        if (delay === 500) firstNetworkError = networkError(error);
        else if (!firstNetworkError || !networkError(error) || Date.now() - start > 2000) throw error;
        await new Promise(resolve => setTimeout(resolve, delay));
        if (!ready()) throw error;
      }
    }
    return attempt(read);
  }

  async function load(read, backup) {
    try {
      return { items: await readLive(read) };
    } catch (error) {
      if (!backup || !ready()) throw error;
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
    let resumePending = true;
    async function refresh() {
      if (loading) return;
      if (!ready()) {
        resumePending = !showingBackup;
        notice.hidden = retry.hidden = false;
        if (!showingBackup) message.textContent = "Waiting for a connection to load the menu…";
        return;
      }
      loading = true;
      resumePending = false;
      notice.hidden = false;
      retry.hidden = true;
      message.textContent = "Loading the menu…";
      let result;
      try {
        result = await load(read, backup);
        render(result.items);
        showingBackup = Boolean(result.liveError);
        if (showingBackup) window.ehwaReportError?.("menu-load", result.liveError);
        notice.hidden = !showingBackup;
        message.textContent = showingBackup
          ? "Showing the backup menu. Please confirm prices and availability with staff." : "";
      } catch (error) {
        // Resume interrupted reads only. Never rerender a menu someone is
        // browsing, repeat a render error, or replay any guest action.
        resumePending = !result && !showingBackup && transient(error);
        if (!resumePending || ready()) window.ehwaReportError?.("menu-unavailable", error);
        message.textContent = showingBackup
          ? "Still showing the backup menu. Please confirm prices and availability with staff."
          : "Could not update the menu. Please try again or ask your server.";
      } finally {
        retry.hidden = false;
        loading = false;
      }
    }
    const resume = () => {
      if (resumePending && ready()) return refresh();
    };
    window.addEventListener("online", resume);
    window.addEventListener("pageshow", resume);
    document.addEventListener("visibilitychange", resume);
    retry.addEventListener("click", refresh);
    return refresh();
  }

  return { start, readPublic };
})();
