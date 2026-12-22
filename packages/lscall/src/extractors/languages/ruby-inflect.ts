/** Rails inflection, common rules only. */

const IRREGULAR: Record<string, string> = { person: "people", man: "men", woman: "women", child: "children", mouse: "mice", goose: "geese", tooth: "teeth", foot: "feet", ox: "oxen", move: "moves", sex: "sexes", zombie: "zombies" };
const UNCOUNTABLE = new Set(["equipment", "information", "rice", "money", "species", "series", "fish", "sheep", "jeans", "police", "news", "data", "metadata"]);

/** Rails-like pluralize of a lowercase word (common rules only). */
export function pluralize(w: string): string {
  if (UNCOUNTABLE.has(w)) return w;
  if (IRREGULAR[w]) return IRREGULAR[w];
  if (/(?:quiz)$/.test(w)) return w + "zes";
  if (/(?:matr|vert|ind)(?:ix|ex)$/.test(w)) return w.replace(/(?:ix|ex)$/, "ices");
  if (/(?:[^aeiouy]|qu)y$/.test(w)) return w.slice(0, -1) + "ies";
  if (/(?:x|ch|ss|sh|z)$/.test(w)) return w + "es";
  if (/(?:octop|vir)us$/.test(w)) return w.slice(0, -2) + "i";
  if (/(?:alias|status|bus)$/.test(w)) return w + "es";
  if (/(?:[^f])fe$/.test(w)) return w.slice(0, -2) + "ves";
  if (/(?:[lr])f$/.test(w)) return w.slice(0, -1) + "ves";
  if (/(?:tomat|potat|her|ech)o$/.test(w)) return w + "es";
  if (/(?:[ti])um$/.test(w)) return w.slice(0, -2) + "a";
  if (/sis$/.test(w)) return w.slice(0, -2) + "es";
  if (/s$/.test(w)) return w;
  return w + "s";
}

/** Rails-like singularize of a lowercase word (common rules only). */
export function singularize(w: string): string {
  if (UNCOUNTABLE.has(w)) return w;
  for (const [s, p] of Object.entries(IRREGULAR)) if (p === w) return s;
  if (/(?:[^aeiouy]|qu)ies$/.test(w)) return w.slice(0, -3) + "y";
  if (/(?:x|ch|ss|sh|z|alias|status|bus)es$/.test(w)) return w.slice(0, -2);
  if (/(?:[lr])ves$/.test(w)) return w.slice(0, -3) + "f";
  if (/ves$/.test(w)) return w.slice(0, -3) + "fe";
  if (/ss$/.test(w) || /us$/.test(w) || /is$/.test(w)) return w;
  if (/s$/.test(w)) return w.slice(0, -1);
  return w;
}

/** `LineItem` -> `line_item`. */
export function underscore(s: string): string {
  return s
    .replace(/::/g, "/")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .replace(/([a-z\d])([A-Z])/g, "$1_$2")
    .toLowerCase();
}

/** Rails `tableize` of a (last-segment) class name: `LineItem` -> `line_items`. */
export function tableize(cls: string): string {
  const u = underscore(cls.split("::").pop() ?? cls);
  const parts = u.split("_");
  parts[parts.length - 1] = pluralize(parts[parts.length - 1]);
  return parts.join("_");
}

/** `order_item` -> `OrderItem`. */
export const camelize = (snake: string) => snake.split("_").filter(Boolean).map((p) => p[0].toUpperCase() + p.slice(1)).join("");
