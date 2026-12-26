// Match what guests see as well as the original English name in the menu.
function searchUptownMenu(items, query, names) {
  const normalize = value => value.normalize("NFKD").toLowerCase()
    .replace(/[\u0300-\u036f]/g, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  if (!query.trim()) return items;
  const terms = normalize(query).split(" ");
  if (!terms[0]) return [];

  function matches(item) {
    const ko = (item.nameKo || "").trim();
    const aliases = Object.hasOwn(names, ko) ? names[ko] : [];
    const fields = [ko, item.nameEn || "", ...aliases].map(name => normalize(name).replaceAll(" ", ""));
    return terms.every(term => fields.some(field => field.includes(term)));
  }

  // Keep the swipe gallery for a family hit. Expose individual flavor hits
  // as their own cards so their names and photos are visible immediately.
  return items.flatMap(item => {
    if (item.flavor_group && matches(item.flavor_group)) return [item];
    if (!matches(item)) return [];
    return [item.flavor_group ? { ...item, flavor_group: null } : item];
  });
}

if (typeof module !== "undefined") module.exports = searchUptownMenu;
