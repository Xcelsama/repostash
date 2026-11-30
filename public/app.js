// Dashboard. Plain JavaScript, no framework and no build step.
// All user data is inserted as text (never innerHTML), so records can't inject scripts.
const root = document.getElementById('app');
let token = null;
try { token = sessionStorage.getItem('stash-token'); } catch { /* storage blocked */ }
let view = { page: 'overview' };
let collections = [];

// h('button', { class: 'primary', onclick }, 'Save')
function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props || {})) {
    if (key.startsWith('on')) el.addEventListener(key.slice(2), value);
    else if (key === 'class') el.className = value;
    else if (key in el && typeof value !== 'string') el[key] = value;
    else el.setAttribute(key, value);
  }
  el.append(...children.flat().filter((c) => c !== null && c !== undefined && c !== false));
  return el;
}

function toast(message, isError = false) {
  const el = h('div', { class: isError ? 'error' : '' }, message);
  document.getElementById('toast').append(el);
  setTimeout(() => el.remove(), isError ? 6000 : 3000);
}

function signOut() {
  token = null;
  try { sessionStorage.removeItem('stash-token'); } catch { /* ignore */ }
  document.querySelectorAll('dialog').forEach((d) => d.remove());
  renderLogin();
}

async function api(path, { method = 'GET', body, raw, headers = {} } = {}) {
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`/api/${path}`, { method, headers, body: raw ?? (body === undefined ? undefined : JSON.stringify(body)) });
  const out = await res.json().catch(() => ({}));
  if (res.status === 401 && token && path !== 'admin/login') signOut();
  if (!res.ok) throw new Error(out.error || `Request failed (${res.status})`);
  return out;
}

// Wrap a click handler: disable the button while working and show errors.
const action = (fn) => async (event) => {
  event.preventDefault();
  const button = event.submitter || event.currentTarget;
  if (button.tagName === 'BUTTON') button.disabled = true;
  try { await fn(event); } catch (error) { toast(error.message, true); }
  button.disabled = false;
};

const btn = (label, onclick, kind = '') => h('button', { type: 'button', class: kind, onclick: action(onclick) }, label);

function table(headers, rows) {
  return h('div', { class: 'scroll' }, h('table', {},
    h('thead', {}, h('tr', {}, headers.map((x) => h('th', {}, x)))),
    h('tbody', {}, rows.map((cells) => h('tr', {}, cells.map((c) => h('td', {}, c)))))));
}

function modal(title, content, onSave, saveLabel = 'Save') {
  const dialog = h('dialog', {});
  const close = () => dialog.remove();
  dialog.append(h('form', { onsubmit: action(async () => { await onSave(); close(); }) },
    h('h2', {}, title), content,
    h('div', { class: 'row' },
      h('button', { class: 'primary', type: 'submit' }, saveLabel),
      h('button', { type: 'button', onclick: close }, 'Cancel'))));
  dialog.addEventListener('cancel', close);
  document.body.append(dialog);
  dialog.showModal();
}

function renderLogin() {
  const password = h('input', { type: 'password', autocomplete: 'current-password', required: true });
  root.replaceChildren(h('form', { class: 'card login', onsubmit: action(async () => {
    const out = await api('admin/login', { method: 'POST', body: { password: password.value } });
    token = out.token;
    try { sessionStorage.setItem('stash-token', token); } catch { /* ignore */ }
    await go({ page: 'overview' });
  }) },
    h('h1', {}, 'RepoStash'),
    h('p', { class: 'muted' }, 'Your GitHub repository, as a backend.'),
    h('label', {}, 'Admin password', password),
    h('button', { class: 'primary', type: 'submit' }, 'Sign in')));
  password.focus();
}

async function go(next) {
  view = next;
  try {
    collections = (await api('admin/collections')).data;
  } catch (error) {
    collections = [];
    if (!token) return;
    if (view.page !== 'overview') toast(error.message, true);
  }
  const main = h('main', {}, h('p', { class: 'muted' }, 'Loading…'));
  const link = (label, target) => h('button', {
    type: 'button',
    class: view.page === target.page && view.name === target.name ? 'active' : '',
    onclick: () => go(target),
  }, label);
  root.replaceChildren(h('div', { class: 'shell' },
    h('nav', {},
      h('div', { class: 'brand' }, 'RepoStash'),
      link('Overview', { page: 'overview' }),
      h('div', { class: 'group' }, 'Collections'),
      collections.map((c) => link(c.name, { page: 'collection', name: c.name, tab: 'records' })),
      link('+ New collection', { page: 'new' }),
      h('div', { class: 'group' }, 'Project'),
      link('Files', { page: 'files' }),
      link('API keys', { page: 'keys' }),
      h('button', { type: 'button', onclick: signOut }, 'Sign out')),
    main));
  try {
    const pages = { overview, new: newCollection, collection, files, keys };
    main.replaceChildren(...[await pages[view.page]()].flat().filter(Boolean));
  } catch (error) {
    main.replaceChildren(h('div', { class: 'warn' }, error.message));
  }
}

async function overview() {
  const s = await api('admin/status');
  const reset = s.rate?.reset ? new Date(s.rate.reset * 1000).toLocaleTimeString() : null;
  return [
    h('h1', {}, 'Overview'),
    h('p', { class: 'muted' }, `Connected to ${s.repo}, branch ${s.branch}`),
    !s.private && h('div', { class: 'warn' }, 'This repository is PUBLIC. Make it private on GitHub: Settings → Danger Zone → Change visibility.'),
    !s.branchExists && h('div', { class: 'warn' }, 'That branch does not exist yet. Create the repository with a README, or fix GITHUB_BRANCH.'),
    !s.canWrite && h('div', { class: 'warn' }, 'The token cannot write. Give it Contents: Read and write.'),
    h('div', { class: 'card' }, table(['Check', 'Value'], [
      ['Repository visibility', s.private ? 'Private' : 'Public'],
      ['Collections', String(collections.length)],
      ['Encryption', s.encryptionReady ? 'Available' : 'Off (set ENCRYPTION_KEY to enable)'],
      ['Commits by this server in the last hour', `${s.writesLastHour} of 450`],
      ['GitHub requests left', s.rate ? `${s.rate.remaining}${reset ? `, resets ${reset}` : ''}` : 'Unknown'],
    ])),
    !collections.length && h('div', { class: 'card' },
      h('h2', {}, 'Get started'),
      h('p', {}, '1. Create a collection (like a database table). 2. Add records. 3. Make an API key. 4. Copy the code from the Connect tab.'),
      btn('Create your first collection', () => go({ page: 'new' }), 'primary')),
  ];
}

function fieldEditor(initial) {
  const list = h('div', {});
  const rows = [];
  function add(field = { name: '', type: 'string' }) {
    const row = {
      name: h('input', { placeholder: 'field name', value: field.name, 'aria-label': 'Field name' }),
      type: h('select', { 'aria-label': 'Field type' }, ['string', 'number', 'boolean', 'date', 'json'].map((t) => h('option', { value: t, selected: t === field.type }, t))),
      required: h('input', { type: 'checkbox', checked: Boolean(field.required) }),
      unique: h('input', { type: 'checkbox', checked: Boolean(field.unique) }),
    };
    const el = h('div', { class: 'fieldrow' }, row.name, row.type,
      h('label', { class: 'check' }, row.required, 'required'),
      h('label', { class: 'check' }, row.unique, 'unique'),
      h('button', { type: 'button', onclick: () => { el.remove(); rows.splice(rows.indexOf(row), 1); } }, 'Remove'));
    rows.push(row);
    list.append(el);
  }
  initial.forEach(add);
  return {
    element: h('div', {}, list, h('div', { class: 'row' }, h('button', { type: 'button', onclick: () => add() }, '+ Add field'))),
    value: () => rows.filter((r) => r.name.value.trim()).map((r) => ({ name: r.name.value.trim(), type: r.type.value, required: r.required.checked, unique: r.unique.checked })),
  };
}

const accessSelect = (current) => h('select', {},
  h('option', { value: 'private', selected: current !== 'public-read' }, 'Private: needs an API key to read'),
  h('option', { value: 'public-read', selected: current === 'public-read' }, 'Public read: anyone can read, only keys can write'));

function newCollection() {
  const name = h('input', { required: true, placeholder: 'products' });
  const access = accessSelect('private');
  const encrypted = h('input', { type: 'checkbox' });
  const fields = fieldEditor([{ name: 'name', type: 'string', required: true }]);
  return [
    h('h1', {}, 'New collection'),
    h('form', { class: 'card', onsubmit: action(async () => {
      await api('admin/collections', { method: 'POST', body: { name: name.value.trim(), access: access.value, encrypted: encrypted.checked, fields: fields.value() } });
      toast('Collection created');
      await go({ page: 'collection', name: name.value.trim(), tab: 'records' });
    }) },
      h('label', {}, 'Name', name),
      h('label', {}, 'Who can read it?', access),
      h('label', { class: 'check' }, encrypted, 'Encrypt the data inside GitHub (cannot be changed later)'),
      h('h2', {}, 'Fields'),
      h('p', { class: 'muted' }, 'Remove every field for a free-form collection.'),
      fields.element,
      h('button', { class: 'primary', type: 'submit' }, 'Create collection')),
  ];
}

function collection() {
  const def = collections.find((c) => c.name === view.name);
  if (!def) throw new Error('Collection not found.');
  const tabs = { records: recordsTab, schema: schemaTab, history: historyTab, connect: connectTab };
  const bar = h('div', { class: 'tabs' }, Object.keys(tabs).map((t) =>
    h('button', { type: 'button', class: view.tab === t ? 'active' : '', onclick: () => go({ ...view, tab: t }) }, t[0].toUpperCase() + t.slice(1))));
  const body = tabs[view.tab](def);
  return Promise.resolve(body).then((content) => [
    h('h1', {}, def.name),
    h('p', { class: 'muted' }, `${def.access === 'public-read' ? 'Public read' : 'Private'}${def.encrypted ? ' · encrypted' : ''}`),
    bar,
    ...[content].flat(),
  ]);
}

const show = (v) => (v === undefined || v === null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v));

function recordForm(def, record) {
  if (!def.fields.length) {
    const values = record ? Object.fromEntries(Object.entries(record).filter(([k]) => k !== 'id' && !k.startsWith('_'))) : {};
    const area = h('textarea', {}, JSON.stringify(values, null, 2));
    return { element: h('label', {}, 'Record as JSON', area), value: () => JSON.parse(area.value) };
  }
  const inputs = def.fields.map((f) => {
    const current = record?.[f.name];
    let input;
    if (f.type === 'boolean') {
      input = h('select', {}, ['', 'true', 'false'].map((v) => h('option', { value: v, selected: v === String(current ?? '') }, v || '(empty)')));
    } else if (f.type === 'json') {
      input = h('textarea', {}, current === undefined ? '' : JSON.stringify(current, null, 2));
    } else {
      input = h('input', { type: f.type === 'number' ? 'number' : 'text', step: 'any', placeholder: f.type === 'date' ? '2026-11-25' : '', value: show(current) });
    }
    return { f, input };
  });
  return {
    element: h('div', {}, inputs.map(({ f, input }) => h('label', {}, `${f.name}${f.required ? ' *' : ''} (${f.type})`, input))),
    value() {
      const out = {};
      for (const { f, input } of inputs) {
        const text = input.value;
        if (text === '') {
          if (record && record[f.name] !== undefined) out[f.name] = null;
          continue;
        }
        out[f.name] = f.type === 'number' ? Number(text) : f.type === 'boolean' ? text === 'true' : f.type === 'json' ? JSON.parse(text) : text;
      }
      return out;
    },
  };
}

// Small CSV reader: handles quotes, commas and new lines inside quotes.
function parseCsv(text) {
  const rows = [[]];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { rows.at(-1).push(cell); cell = ''; }
    else if (c === '\n') { rows.at(-1).push(cell); cell = ''; rows.push([]); }
    else if (c !== '\r') cell += c;
  }
  rows.at(-1).push(cell);
  return rows.filter((r) => r.some((x) => x !== ''));
}

function csvToRecords(text, def) {
  const [header, ...rows] = parseCsv(text.replace(/^﻿/, ''));
  return rows.map((row) => Object.fromEntries(header.map((name, i) => {
    const type = def.fields.find((f) => f.name === name)?.type;
    const raw = row[i] ?? '';
    if (raw === '') return [name, null];
    if (type === 'number') return [name, Number(raw)];
    if (type === 'boolean') return [name, raw.toLowerCase() === 'true'];
    if (type === 'json') return [name, JSON.parse(raw)];
    return [name, raw];
  }).filter(([name, v]) => v !== null && name !== 'id' && !name.startsWith('_'))));
}

async function recordsTab(def) {
  const pageSize = 50;
  const offset = view.offset || 0;
  const query = new URLSearchParams({ limit: pageSize, offset });
  if (view.q) query.set('q', view.q);
  const { data, total } = await api(`v1/${def.name}?${query}`);
  const columns = def.fields.length
    ? def.fields.map((f) => f.name)
    : [...new Set(data.flatMap((r) => Object.keys(r)))].filter((k) => k !== 'id' && !k.startsWith('_'));

  function edit(record) {
    const form = recordForm(def, record);
    modal(record ? 'Edit record' : 'New record', form.element, async () => {
      if (record) await api(`v1/${def.name}/${record.id}`, { method: 'PATCH', body: form.value(), headers: { 'If-Match': String(record._rev) } });
      else await api(`v1/${def.name}`, { method: 'POST', body: form.value() });
      toast('Saved to GitHub');
      await go(view);
    });
  }

  const search = h('input', { placeholder: 'Search text…', value: view.q || '', 'aria-label': 'Search' });
  const picker = h('input', { type: 'file', accept: '.json,.csv', hidden: true, onchange: action(async () => {
    const file = picker.files[0];
    if (!file) return;
    const text = await file.text();
    const records = file.name.toLowerCase().endsWith('.csv') ? csvToRecords(text, def) : JSON.parse(text);
    if (!Array.isArray(records)) throw new Error('The JSON file must contain a list.');
    if (records.length > 500) throw new Error('Import at most 500 records at a time.');
    await api(`v1/${def.name}`, { method: 'POST', body: { records } });
    toast(`Imported ${records.length} records in one commit`);
    await go(view);
  }) });

  return [
    h('div', { class: 'row spread' },
      h('form', { class: 'row', onsubmit: action(() => go({ ...view, q: search.value, offset: 0 })) }, search, h('button', { type: 'submit' }, 'Search')),
      h('div', { class: 'row' },
        btn('Import', () => picker.click()),
        btn('Export', async () => {
          const out = await api(`admin/collections/${def.name}/export`);
          const link = h('a', { href: URL.createObjectURL(new Blob([JSON.stringify(out.data, null, 2)], { type: 'application/json' })), download: `${def.name}.json` });
          link.click();
          URL.revokeObjectURL(link.href);
        }),
        btn('+ New record', () => edit(null), 'primary'), picker)),
    h('div', { class: 'card' },
      data.length
        ? table([...columns, ''], data.map((r) => [
            ...columns.map((c) => show(r[c])),
            h('div', {}, btn('Edit', () => edit(r)), ' ', btn('Delete', async () => {
              if (!confirm('Delete this record? You can still restore it from History.')) return;
              await api(`v1/${def.name}/${r.id}`, { method: 'DELETE', headers: { 'If-Match': String(r._rev) } });
              await go(view);
            }, 'danger')),
          ]))
        : h('p', { class: 'muted' }, view.q ? 'No matches.' : 'No records yet.')),
    h('div', { class: 'row' },
      h('span', { class: 'muted' }, `${total} record(s)`),
      offset > 0 && btn('Previous', () => go({ ...view, offset: Math.max(0, offset - pageSize) })),
      offset + pageSize < total && btn('Next', () => go({ ...view, offset: offset + pageSize }))),
  ];
}

function schemaTab(def) {
  const access = accessSelect(def.access);
  const fields = fieldEditor(def.fields);
  return [
    h('div', { class: 'card' },
      h('label', {}, 'Who can read it?', access),
      h('h2', {}, 'Fields'),
      h('p', { class: 'muted' }, 'New rules apply when a record is next saved. Existing records are not rewritten.'),
      fields.element,
      btn('Save changes', async () => {
        await api(`admin/collections/${def.name}`, { method: 'PATCH', body: { access: access.value, fields: fields.value() } });
        toast('Saved');
        await go(view);
      }, 'primary')),
    h('div', { class: 'card' },
      h('h2', {}, 'Delete collection'),
      h('p', { class: 'muted' }, 'Removes it from the app. Old versions stay in your Git history.'),
      btn('Delete collection', async () => {
        if (prompt(`Type ${def.name} to confirm`) !== def.name) return;
        await api(`admin/collections/${def.name}`, { method: 'DELETE' });
        await go({ page: 'overview' });
      }, 'danger')),
  ];
}

async function historyTab(def) {
  const { data } = await api(`admin/collections/${def.name}/history`);
  return h('div', { class: 'card' },
    data.length
      ? table(['When', 'Change', 'Version', ''], data.map((c, i) => [
          new Date(c.date).toLocaleString(), c.message, c.sha.slice(0, 7),
          i === 0 ? 'current' : btn('Restore', async () => {
            if (!confirm('Replace the current records with this version?')) return;
            const out = await api(`admin/collections/${def.name}/restore`, { method: 'POST', body: { sha: c.sha } });
            toast(`Restored ${out.count} record(s)`);
            await go(view);
          }),
        ]))
      : h('p', { class: 'muted' }, 'No history yet.'));
}

function connectTab(def) {
  const origin = location.origin;
  const isPublic = def.access === 'public-read';
  const key = isPublic ? '' : ", key: process.env.STASH_KEY";
  const sample = Object.fromEntries(def.fields.map((f) => [f.name, { string: 'text', number: 10, boolean: true, date: '2026-11-25', json: {} }[f.type]]));
  const block = (title, code) => [
    h('h2', {}, title), h('pre', {}, code),
    h('div', { class: 'row' }, btn('Copy', async () => { await navigator.clipboard.writeText(code); toast('Copied'); })),
  ];
  return h('div', { class: 'card' },
    h('p', {}, isPublic ? 'Anyone can read this collection, so reading needs no key.' : 'Create a key under API keys and keep it in a server-side environment variable.'),
    block('Read with plain fetch', isPublic
      ? `const res = await fetch('${origin}/api/v1/${def.name}?limit=20');\nconst { data } = await res.json();`
      : `// Server code only\nconst res = await fetch('${origin}/api/v1/${def.name}?limit=20', {\n  headers: { Authorization: \`Bearer \${process.env.STASH_KEY}\` },\n});\nconst { data } = await res.json();`),
    block('Read with the SDK', `// Download ${origin}/sdk.js and ${origin}/sdk.d.ts into your project, as stash.js and stash.d.ts\nimport { createClient } from './stash.js';\n\nconst store = createClient({ url: '${origin}'${key} });\nconst { data } = await store.collection('${def.name}').list({ limit: 20 });`),
    block('Write (server only, needs a write key)', `const store = createClient({ url: '${origin}', key: process.env.STASH_WRITE_KEY });\nawait store.collection('${def.name}').create(${JSON.stringify(sample, null, 2)});`));
}

async function files() {
  const { data, maxBytes } = await api('admin/files');
  const maxMb = maxBytes / 1_000_000;
  const picker = h('input', { type: 'file', 'aria-label': 'Choose file' });
  const visibility = h('select', { 'aria-label': 'Visibility' }, h('option', { value: 'private' }, 'Private'), h('option', { value: 'public' }, 'Public'));
  return [
    h('h1', {}, 'Files'),
    h('p', { class: 'muted' }, `Images and other files, up to ${maxMb} MB each. Stored in your repository under files/.`),
    h('div', { class: 'row' }, picker, visibility, btn('Upload', async () => {
      const file = picker.files[0];
      if (!file) throw new Error('Choose a file first.');
      if (file.size > maxBytes) throw new Error(`That file is larger than ${maxMb} MB.`);
      await api(`v1/files?${new URLSearchParams({ name: file.name, visibility: visibility.value })}`, { method: 'POST', raw: file, headers: { 'Content-Type': 'application/octet-stream' } });
      toast('Uploaded');
      await go(view);
    }, 'primary')),
    h('div', { class: 'card' }, data.length
      ? table(['File', 'Size', ''], data.map((f) => [
          h('div', { class: 'file' },
            /^files\/public\/.*\.(png|jpe?g|gif|webp|avif)$/i.test(f.path) && h('img', { src: `/api/v1/${f.path}`, alt: '', loading: 'lazy' }),
            f.path),
          `${Math.max(1, Math.round(f.size / 1024))} KB`,
          h('div', {},
            f.path.startsWith('files/public/') && btn('Copy link', async () => { await navigator.clipboard.writeText(`${location.origin}/api/v1/${f.path}`); toast('Link copied'); }),
            ' ', btn('Delete', async () => {
              if (!confirm('Delete this file?')) return;
              await api(`admin/files?path=${encodeURIComponent(f.path)}`, { method: 'DELETE' });
              await go(view);
            }, 'danger')),
        ]))
      : h('p', { class: 'muted' }, 'No files yet.')),
  ];
}

async function keys() {
  const { data } = await api('admin/keys');
  const create = () => {
    const name = h('input', { required: true, placeholder: 'My website' });
    const access = h('select', {}, h('option', { value: 'read' }, 'Read only'), h('option', { value: 'write' }, 'Read and write (servers only)'));
    const boxes = collections.map((c) => ({ name: c.name, box: h('input', { type: 'checkbox' }) }));
    modal('New API key', h('div', {},
      h('label', {}, 'Name', name),
      h('label', {}, 'Permission', access),
      h('p', { class: 'muted' }, 'Limit to collections (tick none for all, including files):'),
      boxes.map((b) => h('label', { class: 'check' }, b.box, b.name))), async () => {
      const out = await api('admin/keys', { method: 'POST', body: { name: name.value, access: access.value, collections: boxes.filter((b) => b.box.checked).map((b) => b.name) } });
      await go(view);
      modal('Copy your key now', h('div', {}, h('p', {}, 'It is shown only once.'), h('pre', {}, out.secret)),
        async () => { await navigator.clipboard.writeText(out.secret); toast('Copied'); }, 'Copy and close');
    }, 'Create key');
  };
  return [
    h('h1', {}, 'API keys'),
    h('div', { class: 'row' }, btn('+ New key', create, 'primary')),
    h('div', { class: 'card' }, data.length
      ? table(['Name', 'Permission', 'Collections', 'Created', ''], data.map((k) => [
          k.name, k.access, k.collections.join(', '), new Date(k.createdAt).toLocaleDateString(),
          btn('Revoke', async () => {
            if (!confirm(`Revoke "${k.name}"? Apps using it stop working.`)) return;
            await api(`admin/keys/${k.id}`, { method: 'DELETE' });
            await go(view);
          }, 'danger'),
        ]))
      : h('p', { class: 'muted' }, 'No keys yet.')),
  ];
}

token ? go(view) : renderLogin();
