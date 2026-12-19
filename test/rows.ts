// `rowsField` prints a row list flat (`refs[n]{file,...}`) or grouped (`refs_by_file`,
// `refs_by_symbol_file`), whichever is shorter. Tests assert on rows, so this turns a grouped
// field back into the flat list under its plain name.
type Payload = Record<string, unknown>;

function flatten(value: unknown, keys: readonly string[], acc: Payload, out: Payload[]): void {
  if (Array.isArray(value)) {
    for (const r of value as Payload[]) out.push({ ...acc, ...r });
    return;
  }
  const [key, ...more] = keys;
  for (const [name, group] of Object.entries(value as Payload)) flatten(group, more, { ...acc, [key!]: name }, out);
}

/** Grouped fields keyed by `<name>_by_<a>_<b>` become `<name>` rows with `a` and `b` columns first. */
export function ungroup<T extends Payload>(payload: T): T {
  const result: Payload = {};
  for (const [k, v] of Object.entries(payload)) {
    const m = /^(refs)_by_(.+)$/.exec(k);
    if (!m) {
      result[k] = v;
      continue;
    }
    const rows: Payload[] = [];
    flatten(v, m[2]!.split("_"), {}, rows);
    result[m[1]!] = rows;
  }
  return result as T;
}
