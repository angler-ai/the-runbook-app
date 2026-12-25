type Cell = string | number | null;
function quote(value: Cell) {
  const prefix = typeof value === 'string' && /^[=+@\t\r-]/.test(value) ? "'" : '';
  return `"${prefix}${String(value ?? '').replaceAll('"', '""')}"`;
}
export function toCsv(columns: string[], rows: Cell[][]) {
  return '\uFEFF' + [columns, ...rows].map((row) => row.map(quote).join(',')).join('\r\n');
}
export function downloadCsv(title: string, columns: string[], rows: Cell[][]) {
  const link = document.createElement('a');
  link.href = URL.createObjectURL(
    new Blob([toCsv(columns, rows)], { type: 'text/csv;charset=utf-8' }),
  );
  link.download = title + '.csv';
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}
