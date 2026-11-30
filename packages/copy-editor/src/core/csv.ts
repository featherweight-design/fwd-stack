/** RFC 4180 parse. Quoted fields may hold commas, quotes and newlines. */
export function parseCsv(input: string): string[][] {
  const text = input.startsWith('\uFEFF') ? input.slice(1) : input;
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  let pending = false; // anything seen in the current record
  let atStart = true; // at the first character of a field
  const endField = () => {
    row.push(field);
    field = '';
    atStart = true;
  };
  const endRow = () => {
    if (pending) {
      endField();
      rows.push(row);
    }
    row = [];
    pending = false;
    atStart = true;
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          quoted = false;
        }
      } else {
        field += c;
      }
    } else if (c === '"' && atStart) {
      quoted = true;
      pending = true;
      atStart = false;
    } else if (c === ',') {
      pending = true;
      endField();
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      endRow();
    } else {
      field += c;
      pending = true;
      atStart = false;
    }
  }
  endRow();
  return rows;
}

function quote(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

export function formatCsv(grid: string[][]): string {
  return grid
    .map((row) =>
      row
        .map((v) =>
          /[",\r\n]/.test(v) || v !== v.trim() || (v === '' && row.length === 1)
            ? quote(v)
            : v,
        )
        .join(','),
    )
    .join('\r\n');
}
