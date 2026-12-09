// Human output for a terminal. Scripts and pipes get JSON instead (see wanderer.mjs).

const MAX_CELL = 48;
const scalar = value => value === null || ['string', 'number', 'boolean'].includes(typeof value);
const short = value => {
  if (value === null || value === undefined) return '';
  if (typeof value === 'boolean') return value ? 'yes' : '';
  if (Array.isArray(value)) return value.every(scalar) ? value.join(', ') : `${value.length} items`;
  if (typeof value === 'object') return value.title ?? value.name ?? value.id ?? JSON.stringify(value);
  const text = String(value).replace(/\s+/g, ' ');
  return text.length > MAX_CELL ? text.slice(0, MAX_CELL - 1) + '…' : text;
};
// Ids are long and rarely what a person reads; keep them last.
const order = keys => [...keys.filter(k => k !== 'id' && !k.endsWith('_id')), ...keys.filter(k => k === 'id')];

export function table(rows) {
  if (!rows.length) return '(none)';
  const keys = order([...new Set(rows.flatMap(row => Object.keys(row)))])
    .filter(key => rows.some(row => row[key] !== undefined && row[key] !== null && row[key] !== '' && (scalar(row[key]) || Array.isArray(row[key]) || typeof row[key] === 'object')))
    .slice(0, 8);
  const cells = rows.map(row => keys.map(key => short(row[key])));
  const widths = keys.map((key, i) => Math.max(key.length, ...cells.map(r => r[i].length)));
  const line = values => values.map((v, i) => v.padEnd(widths[i])).join('  ').trimEnd();
  return [line(keys.map(k => k.toUpperCase())), ...cells.map(line)].join('\n');
}

export function block(object, indent = '') {
  const keys = Object.keys(object).filter(key => object[key] !== undefined);
  const width = Math.max(0, ...keys.map(k => k.length));
  return keys.map(key => {
    const value = object[key];
    if (Array.isArray(value) && value.length && value.every(v => v && typeof v === 'object' && !Array.isArray(v))) {
      return `${indent}${key}:\n${table(value).split('\n').map(l => indent + '  ' + l).join('\n')}`;
    }
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const inner = block(value, indent + '  ');
      return inner ? `${indent}${key}:\n${inner}` : `${indent}${key}: {}`;
    }
    return `${indent}${key.padEnd(width)}  ${Array.isArray(value) ? value.join(', ') : value === null ? '—' : String(value)}`;
  }).join('\n');
}

export function human(value) {
  if (value === undefined) return '';
  if (Array.isArray(value)) return value.every(v => v && typeof v === 'object') ? table(value) : value.join('\n');
  if (value && typeof value === 'object') return block(value);
  return String(value);
}
