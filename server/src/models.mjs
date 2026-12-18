/**
 * Model lists on usage rows come in two shapes: a JSON array of names (from
 * the predecessor extension) or a JSON object of {name: replies} (from the
 * agent). These helpers read both. Placeholder names starting with "<", such
 * as "<synthetic>", are dropped everywhere.
 */

const MAX_NAME = 120;

function validName(name) {
  return typeof name === 'string' && name.length > 0 && name.length <= MAX_NAME && !name.startsWith('<');
}

/** {name: count} from a stored value; array entries count as 0 (unknown). */
export function parseModelCounts(json) {
  let parsed;
  try {
    parsed = typeof json === 'string' ? JSON.parse(json) : json;
  } catch {
    return {};
  }
  const out = {};
  if (Array.isArray(parsed)) {
    for (const name of parsed) if (validName(name)) out[name] = out[name] ?? 0;
  } else if (parsed && typeof parsed === 'object') {
    for (const [name, count] of Object.entries(parsed)) {
      if (!validName(name)) continue;
      const n = Number.isInteger(count) && count > 0 ? count : 0;
      out[name] = (out[name] ?? 0) + n;
    }
  }
  return out;
}

/** The model names in a stored value, in no particular order. */
export function modelNames(json) {
  return Object.keys(parseModelCounts(json));
}

/** Adds `more` ({name: count}) into `into`, in place. */
export function addModelCounts(into, more) {
  for (const [name, count] of Object.entries(more)) into[name] = (into[name] ?? 0) + count;
  return into;
}

/**
 * Normalises an inbound `models` field for storage: an object stays an object
 * of positive integers, an array stays an array of names. Returns a JSON
 * string, or null when nothing valid remains.
 */
export function storableModels(value) {
  if (Array.isArray(value)) {
    const names = [...new Set(value.filter(validName))];
    return names.length > 0 ? JSON.stringify(names) : null;
  }
  if (value && typeof value === 'object') {
    const counts = {};
    for (const [name, count] of Object.entries(value).slice(0, 50)) {
      if (validName(name) && Number.isInteger(count) && count >= 0 && count <= 1e6) {
        counts[name] = count;
      }
    }
    return Object.keys(counts).length > 0 ? JSON.stringify(counts) : null;
  }
  return null;
}
