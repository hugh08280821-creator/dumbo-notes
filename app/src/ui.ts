// Small popover menu and text/confirm dialogs (native prompt() is unreliable in iOS home-screen apps).

export interface MenuItem {
  label: string;
  danger?: boolean;
  fn: () => void;
}

let menuEl: HTMLDivElement | null = null;
let menuCleanup: (() => void) | null = null;

export function closeMenu() {
  menuEl?.remove();
  menuEl = null;
  menuCleanup?.();
  menuCleanup = null;
}

export function openMenu(anchor: Element, items: MenuItem[], title?: string) {
  closeMenu();
  const m = document.createElement('div');
  m.className = 'menu';
  if (title) {
    const t = document.createElement('div');
    t.className = 'menu-title';
    t.textContent = title;
    m.append(t);
  }
  for (const it of items) {
    const b = document.createElement('button');
    b.textContent = it.label;
    if (it.danger) b.className = 'danger';
    b.onclick = (e) => {
      e.stopPropagation();
      closeMenu();
      it.fn();
    };
    m.append(b);
  }
  document.body.append(m);
  const r = anchor.getBoundingClientRect();
  const left = Math.min(Math.max(8, r.right - m.offsetWidth), window.innerWidth - m.offsetWidth - 8);
  let top = r.bottom + 6;
  if (top + m.offsetHeight > window.innerHeight - 8) top = Math.max(8, r.top - m.offsetHeight - 6);
  m.style.left = `${left}px`;
  m.style.top = `${top}px`;
  menuEl = m;
  const outside = (e: PointerEvent) => {
    if (!m.contains(e.target as Node)) closeMenu();
  };
  setTimeout(() => document.addEventListener('pointerdown', outside, true));
  menuCleanup = () => document.removeEventListener('pointerdown', outside, true);
}

function dialog(build: (d: HTMLDialogElement, done: (v: string | null) => void) => void): Promise<string | null> {
  return new Promise((resolve) => {
    const d = document.createElement('dialog');
    d.className = 'dlg';
    let settled = false;
    const done = (v: string | null) => {
      if (settled) return;
      settled = true;
      d.close();
      d.remove();
      resolve(v);
    };
    d.addEventListener('cancel', (e) => {
      e.preventDefault();
      done(null);
    });
    build(d, done);
    document.body.append(d);
    d.showModal();
  });
}

function buttons(d: HTMLElement, ok: string, danger: boolean, onOk: () => void, onCancel: () => void) {
  const row = document.createElement('div');
  row.className = 'dlg-buttons';
  const c = document.createElement('button');
  c.type = 'button';
  c.textContent = '취소';
  c.onclick = onCancel;
  const o = document.createElement('button');
  o.type = 'submit';
  o.className = danger ? 'danger' : 'primary';
  o.textContent = ok;
  o.onclick = (e) => {
    e.preventDefault();
    onOk();
  };
  row.append(c, o);
  d.append(row);
}

/** With `optional`, an empty answer is allowed and comes back as ''. */
export function askText(
  title: string,
  value = '',
  ok = '확인',
  opts: { optional?: boolean; placeholder?: string } = {},
): Promise<string | null> {
  return dialog((d, done) => {
    const form = document.createElement('form');
    const h = document.createElement('h2');
    h.textContent = title;
    const input = document.createElement('input');
    input.value = value;
    input.autocomplete = 'off';
    if (opts.placeholder) input.placeholder = opts.placeholder;
    const submit = () => {
      const v = input.value.trim();
      if (v || opts.optional) done(v);
    };
    form.onsubmit = (e) => {
      e.preventDefault();
      submit();
    };
    form.append(h, input);
    buttons(form, ok, false, submit, () => done(null));
    d.append(form);
    setTimeout(() => {
      input.focus();
      input.select();
    });
  });
}

export async function confirmBox(title: string, message: string, ok = '확인', danger = false): Promise<boolean> {
  const r = await dialog((d, done) => {
    const h = document.createElement('h2');
    h.textContent = title;
    const p = document.createElement('p');
    p.textContent = message;
    d.append(h, p);
    buttons(d, ok, danger, () => done('ok'), () => done(null));
  });
  return r === 'ok';
}

/** A dialog that shows something (a report) with a row of buttons; resolves with the chosen key. */
export function infoBox(title: string, body: HTMLElement, actions: { key: string; label: string; primary?: boolean }[]): Promise<string | null> {
  return dialog((d, done) => {
    d.classList.add('dlg-wide');
    const h = document.createElement('h2');
    h.textContent = title;
    body.classList.add('dlg-body');
    const row = document.createElement('div');
    row.className = 'dlg-buttons';
    for (const a of actions) {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = a.label;
      if (a.primary) b.className = 'primary';
      b.onclick = () => done(a.key);
      row.append(b);
    }
    d.append(h, body, row);
  });
}

/** 「새 노트」: a name and one of the papers. */
export function askNote(defaultName: string, papers: { id: string; label: string }[]): Promise<{ name: string; paper: string } | null> {
  let result: { name: string; paper: string } | null = null;
  return dialog((d, done) => {
    const form = document.createElement('form');
    const h = document.createElement('h2');
    h.textContent = '새 노트';
    const label = document.createElement('label');
    label.className = 'dlg-label';
    label.textContent = '이름';
    const input = document.createElement('input');
    input.value = defaultName;
    input.autocomplete = 'off';
    label.append(input);
    const row = document.createElement('div');
    row.className = 'paper-row';
    let paper = papers[0].id;
    const pick = (id: string) => {
      paper = id;
      for (const b of row.querySelectorAll<HTMLButtonElement>('button')) b.classList.toggle('on', b.dataset.paper === id);
    };
    for (const p of papers) {
      const b = document.createElement('button');
      b.type = 'button';
      b.dataset.paper = p.id;
      b.innerHTML = `<span class="paper-swatch paper-${p.id}"></span><span>${p.label}</span>`;
      b.onclick = () => pick(p.id);
      row.append(b);
    }
    pick(paper);
    const submit = () => {
      result = { name: input.value.trim() || defaultName, paper };
      done('ok');
    };
    form.onsubmit = (e) => {
      e.preventDefault();
      submit();
    };
    form.append(h, label, row);
    buttons(form, '만들기', false, submit, () => done(null));
    d.append(form);
    setTimeout(() => input.select());
  }).then((r) => (r === 'ok' ? result : null));
}

export interface Field {
  label: string;
  value?: string;
  placeholder?: string;
  type?: string;
}

/** Several text fields in one dialog. `extra` is shown between the title and the fields. */
export function askForm(title: string, fields: Field[], ok = '확인', extra?: HTMLElement): Promise<string[] | null> {
  let values: string[] = [];
  return dialog((d, done) => {
    const form = document.createElement('form');
    const h = document.createElement('h2');
    h.textContent = title;
    form.append(h);
    if (extra) form.append(extra);
    const inputs = fields.map((f) => {
      const label = document.createElement('label');
      label.className = 'dlg-label';
      label.textContent = f.label;
      const input = document.createElement('input');
      input.value = f.value ?? '';
      input.autocomplete = 'off';
      input.autocapitalize = 'off';
      input.spellcheck = false;
      if (f.type) input.type = f.type;
      if (f.placeholder) input.placeholder = f.placeholder;
      label.append(input);
      form.append(label);
      return input;
    });
    const submit = () => {
      values = inputs.map((i) => i.value.trim());
      done('ok');
    };
    form.onsubmit = (e) => {
      e.preventDefault();
      submit();
    };
    buttons(form, ok, false, submit, () => done(null));
    d.append(form);
    setTimeout(() => inputs.find((i) => !i.value)?.focus());
  }).then((r) => (r === 'ok' ? values : null));
}
