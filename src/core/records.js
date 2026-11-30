// Collection rules: names, field types, validation and querying. Pure functions.
import { HttpError, isPlainObject } from './util.js';

export const TYPES = ['string', 'number', 'boolean', 'date', 'json'];
const NAME = /^[a-z][a-z0-9_-]{0,39}$/;
const FIELD = /^[A-Za-z][A-Za-z0-9_]{0,59}$/;
const RESERVED_COLLECTIONS = new Set(['files', 'constructor', 'prototype']);
const RESERVED_FIELDS = new Set(['id', 'sort', 'limit', 'offset', 'q', 'fields', 'constructor', 'prototype']);
const has = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

export function checkCollectionName(name) {
  if (typeof name !== 'string' || !NAME.test(name) || RESERVED_COLLECTIONS.has(name)) {
    throw new HttpError(400, 'Collection names use lowercase letters, numbers, - and _, start with a letter, and cannot be "files".');
  }
}

export function checkFields(fields = []) {
  if (!Array.isArray(fields) || fields.length > 60) throw new HttpError(400, 'fields must be a list of at most 60 fields.');
  const seen = new Set();
  return fields.map((f) => {
    if (!f || !FIELD.test(f.name) || RESERVED_FIELDS.has(f.name)) throw new HttpError(400, `Invalid or reserved field name: ${f?.name}`);
    if (!TYPES.includes(f.type)) throw new HttpError(400, `Field ${f.name}: type must be one of ${TYPES.join(', ')}.`);
    if (seen.has(f.name)) throw new HttpError(400, `Duplicate field: ${f.name}`);
    seen.add(f.name);
    return { name: f.name, type: f.type, required: Boolean(f.required), unique: Boolean(f.unique) };
  });
}

const typeOk = {
  string: (v) => typeof v === 'string',
  number: (v) => typeof v === 'number' && Number.isFinite(v),
  boolean: (v) => typeof v === 'boolean',
  date: (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v) && !Number.isNaN(Date.parse(v)),
  json: () => true,
};

// Remove the system keys a client is not allowed to set.
export function userValues(input) {
  if (!isPlainObject(input)) throw new HttpError(400, 'A record must be a JSON object.');
  const out = {};
  for (const [key, value] of Object.entries(input)) {
    if (key === 'id' || key.startsWith('_')) continue;
    if (!FIELD.test(key) || RESERVED_FIELDS.has(key)) throw new HttpError(400, `Invalid or reserved field name: ${key}`);
    out[key] = value;
  }
  return out;
}

export function validateRecord(record, def, others) {
  if (!def.fields.length) return; // free-form collection
  const known = new Set(def.fields.map((f) => f.name));
  for (const key of Object.keys(record)) {
    if (key !== 'id' && !key.startsWith('_') && !known.has(key)) throw new HttpError(422, `Unknown field: ${key}`);
  }
  for (const f of def.fields) {
    const value = has(record, f.name) ? record[f.name] : undefined;
    if (value === undefined || value === null || value === '') {
      if (f.required) throw new HttpError(422, `${f.name} is required.`);
      if (value === '' && f.type !== 'string') throw new HttpError(422, `${f.name} must be a ${f.type}.`);
      continue;
    }
    if (!typeOk[f.type](value)) throw new HttpError(422, `${f.name} must be a ${f.type}.`);
    if (f.unique && others.some((r) => JSON.stringify(r[f.name]) === JSON.stringify(value))) {
      throw new HttpError(409, `${f.name} must be unique; that value already exists.`);
    }
  }
}

// Turn the text from a URL into the same type as the stored value.
function coerce(text, sample) {
  if (typeof sample === 'number') return text.trim() === '' ? NaN : Number(text);
  if (typeof sample === 'boolean') return text === 'true' ? true : text === 'false' ? false : text;
  return text;
}

const OPERATORS = {
  eq: (v, t) => v === coerce(t, v),
  ne: (v, t) => v !== coerce(t, v),
  gt: (v, t) => v > coerce(t, v),
  gte: (v, t) => v >= coerce(t, v),
  lt: (v, t) => v < coerce(t, v),
  lte: (v, t) => v <= coerce(t, v),
  contains: (v, t) =>
    Array.isArray(v) ? v.some((x) => String(x) === t) : String(v ?? '').toLowerCase().includes(t.toLowerCase()),
  in: (v, t) => t.split(',').some((part) => v === coerce(part, v)),
};

// ?price[gte]=10&inStock=true&q=shoe&sort=-price,name&limit=20&offset=0&fields=name,price
export function runQuery(records, params) {
  let rows = records;
  for (const [key, text] of params) {
    if (['sort', 'limit', 'offset', 'q', 'fields'].includes(key)) continue;
    const match = key.match(/^([A-Za-z_][A-Za-z0-9_]*)(?:\[([a-z]+)\])?$/);
    if (!match) throw new HttpError(400, `Bad filter: ${key}`);
    const [, field, op = 'eq'] = match;
    if (!has(OPERATORS, op)) throw new HttpError(400, `Unknown operator: ${op}`);
    rows = rows.filter((r) => (has(r, field) ? OPERATORS[op](r[field], text) : op === 'ne'));
  }

  const q = params.get('q')?.toLowerCase();
  if (q) {
    rows = rows.filter((r) => Object.values(r).some((v) => typeof v === 'string' && v.toLowerCase().includes(q)));
  }

  const sort = (params.get('sort') || '').split(',').filter(Boolean);
  if (sort.length) {
    rows = [...rows].sort((a, b) => {
      for (const part of sort) {
        const desc = part.startsWith('-');
        const field = desc ? part.slice(1) : part;
        const x = a[field];
        const y = b[field];
        if (x === y) continue;
        if (x === undefined || x === null) return 1; // empty values always last
        if (y === undefined || y === null) return -1;
        const order = typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y));
        if (order) return desc ? -order : order;
      }
      return 0;
    });
  }

  const number = (name, fallback, max) => {
    const raw = params.get(name);
    if (raw === null) return fallback;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 0) throw new HttpError(400, `${name} must be a whole number.`);
    return Math.min(n, max);
  };
  const limit = number('limit', 50, 500);
  const offset = number('offset', 0, Number.MAX_SAFE_INTEGER);
  const total = rows.length;
  let page = rows.slice(offset, offset + limit);

  const fields = params.get('fields')?.split(',');
  if (fields) {
    page = page.map((r) => Object.fromEntries(['id', ...fields].filter((f) => has(r, f)).map((f) => [f, r[f]])));
  }
  return { data: page, total, limit, offset };
}
