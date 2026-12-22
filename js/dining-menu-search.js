// Index once per menu response. Decomposing Hangul lets a mistyped vowel
// or final consonant count as one edit, even inside a syllable.
const DiningMenuSearch = (() => {
  const index = new WeakMap();
  const normalize = value => String(value ?? "").normalize("NFKD").toLowerCase()
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9\u1100-\u11ff]+/g, " ").trim();

  function fields(item) {
    if (!index.has(item)) {
      const initials = normalize(item.name_ko).replace(/[^\u1100-\u1112]/g, "");
      const names = [item.name_ko, item.name_en, item.romanized_name].map(normalize).filter(Boolean);
      const tags = [item.label, item.category, item.tags].map(normalize).filter(Boolean);
      index.set(item, {
        names: names.map(name => name.replaceAll(" ", "")),
        initials, tags: tags.join(" "),
        words: names.join(" ").split(" ").filter(Boolean)
      });
    }
    return index.get(item);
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
    const compact = parts.join("");
    return available.map(item => {
      const data = fields(item);
      const rank = data.names.includes(compact) ? -1
        : parts.reduce((sum, part) => sum + score(part, data), 0);
      return { item, rank };
    }).filter(hit => Number.isFinite(hit.rank))
      .sort((a, b) => a.rank - b.rank).map(hit => hit.item);
  }
  return { filter };
})();
if (typeof module !== "undefined") module.exports = DiningMenuSearch;
