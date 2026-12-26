// Index once per menu response. Decomposing Hangul lets a mistyped vowel
// or final consonant count as one edit, even inside a syllable.
const DiningMenuSearch = (() => {
  const index = new WeakMap();
  const normalize = value => String(value ?? "").normalize("NFKD").toLowerCase()
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9\u1100-\u11ff]+/g, " ").trim();
  const compact = value => normalize(value).replaceAll(" ", "");

  function aliases(korean) {
    const values = globalThis.window?.menuAliases?.[String(korean || "").trim()];
    return Array.isArray(values) ? values : [];
  }

  function fields(item) {
    if (!index.has(item)) {
      // A guest sees one card for several flavors. Index its labels on each
      // real row, never turn the group itself into a selectable order item.
      const group = item.flavor_group;
      const originals = [item.name_ko, item.name_en, item.translation_en];
      const family = [group?.nameKo, group?.nameEn, group?.translationEn];
      const searchable = [...originals, ...family, ...aliases(item.name_ko), ...aliases(group?.nameKo)];
      const names = [...new Set(searchable.map(normalize).filter(Boolean))];
      const initials = [item.name_ko, group?.nameKo]
        .map(value => normalize(value).replace(/[^\u1100-\u1112]/g, "")).join(" ");
      const tags = [item.label, item.category, item.tags].map(normalize).filter(Boolean);
      index.set(item, {
        originals: originals.map(compact).filter(Boolean),
        names: names.map(name => name.replaceAll(" ", "")),
        initials, tags: tags.join(" "),
        words: names.join(" ").split(" ").filter(Boolean)
      });
    }
    return index.get(item);
  }

  // In Korean mode, show the same English title and translation as on the
  // guest menu. Retired names stay in the search index, never on screen.
  function secondary(item, primary, query, language, bilingual = false) {
    const seen = new Set([compact(primary)]);
    const parts = [];
    function add(value, prefix = "") {
      const key = compact(value);
      if (typeof value !== "string" || !key || seen.has(key)) return;
      seen.add(key);
      parts.push(prefix + value.trim());
    }
    if (bilingual) add(item.name_ko);
    add(item.name_en);
    add(item.translation_en);
    const group = item.flavor_group;
    if (group) {
      const options = language === "ko"
        ? [group.nameKo, group.nameEn, group.translationEn]
        : [group.nameEn, group.nameKo, group.translationEn];
      const term = compact(query);
      const match = term && (options.find(value => compact(value) === term)
        || options.find(value => compact(value).includes(term)));
      add(match || options.find(value => compact(value)), language === "ko" ? "묶음 · " : "Group · ");
    }
    return parts.join(" · ");
  }

  // Bounded Damerau-Levenshtein distance against a word or its prefix.
  function nearPrefix(query, word, limit) {
    if (word.length < query.length - limit) return false;
    const end = Math.min(query.length + limit, word.length);
    let previous = Array.from({ length: end + 1 }, (_, j) => j);
    let older;
    for (let i = 1; i <= query.length; i++) {
      const row = [i];
      let best = i;
      for (let j = 1; j <= end; j++) {
        row[j] = Math.min(previous[j] + 1, row[j - 1] + 1,
          previous[j - 1] + Number(query[i - 1] !== word[j - 1]));
        if (i > 1 && j > 1 && query[i - 1] === word[j - 2] && query[i - 2] === word[j - 1]) {
          row[j] = Math.min(row[j], older[j - 2] + 1);
        }
        best = Math.min(best, row[j]);
      }
      if (best > limit) return false;
      older = previous;
      previous = row;
    }
    return previous.some(distance => distance <= limit);
  }

  function score(part, data) {
    if (data.names.includes(part)) return 0;
    if (data.words.includes(part) || data.names.some(name => name.startsWith(part))) return 1;
    if (data.names.some(name => name.includes(part)) || data.initials.includes(part)) return 2;
    if (data.tags.includes(part)) return 3;
    if (part.length < 4 || /^\d+$/.test(part) || /^[\u1100-\u1112]+$/.test(part)) return Infinity;
    const limit = part.length >= 8 ? 2 : 1;
    return data.words.some(word => nearPrefix(part, word, limit))
      || data.names.some(name => nearPrefix(part, name, limit)) ? 4 : Infinity;
  }

  function filter(items, query, category = "All") {
    const available = category === "All" ? items
      : items.filter(item => (item.category || "Uncategorized") === category);
    const value = normalize(query);
    if (!value) return available;
    const parts = value.split(" ");
    const compactQuery = parts.join("");
    return available.map(item => {
      const data = fields(item);
      const rank = data.originals.includes(compactQuery) ? -2 : data.names.includes(compactQuery) ? -1
        : parts.reduce((sum, part) => sum + score(part, data), 0);
      return { item, rank };
    }).filter(hit => Number.isFinite(hit.rank))
      .sort((a, b) => a.rank - b.rank).map(hit => hit.item);
  }
  return { filter, secondary };
})();
if (typeof module !== "undefined") module.exports = DiningMenuSearch;
