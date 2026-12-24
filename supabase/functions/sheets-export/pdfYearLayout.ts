/** Assign stable columns to departments shared by consecutive years. */
export const pdfYearLayouts = (rows: unknown[][]): Map<string, string[]> => {
  const years = new Map<string, Set<string>>();
  for (const row of rows) {
    const date = String(row[0] || '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
    const year = date.slice(0, 4);
    if (!years.has(year)) years.set(year, new Set());
    const department = String(row[2] || '').trim();
    if (department) years.get(year)!.add(department);
  }
  const layouts = new Map<string, string[]>();
  let previous: string[] = [];
  for (const year of [...years.keys()].sort().reverse()) {
    const names = years.get(year)!;
    const layout = previous.map(name => names.has(name) ? name : '');
    for (const name of names) {
      if (layout.includes(name)) continue;
      const empty = layout.indexOf('');
      if (empty === -1) layout.push(name);
      else layout[empty] = name;
    }
    while (layout.length && !layout[layout.length - 1]) layout.pop();
    layouts.set(year, layout);
    previous = layout;
  }
  return layouts;
};
