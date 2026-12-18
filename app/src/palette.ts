// Colour palette popover: preset grid + the system colour picker.

export const PEN_PRESETS = [
  '#1c1c1e', '#48484a', '#8e8e93', '#0a3d91', '#2f5fd0', '#4aa3ff',
  '#b3261e', '#d63a3a', '#ff6b6b', '#0f6b3a', '#1f8a4c', '#34c759',
  '#5b2a86', '#8e44ad', '#bf5af2', '#c25e00', '#ff9500', '#ffcc00',
  '#ff2d92', '#00a6a6', '#8b5a2b', '#2c3e50', '#6d4c41', '#ffffff',
];

export const HL_PRESETS = [
  '#ffd60a', '#ffe66d', '#fff3a3', '#7bdc6b', '#b9f6a6', '#4cd6a0',
  '#ff8fc7', '#ffc2e0', '#ff7a7a', '#6cc4ff', '#b5e2ff', '#7aa8ff',
  '#c7a6ff', '#e3d1ff', '#ffb36b', '#ffd8b0', '#c8c8cc', '#a0e7e5',
];

let current: HTMLDivElement | null = null;
let outside: ((e: PointerEvent) => void) | null = null;

export function closePalette() {
  current?.remove();
  current = null;
  if (outside) document.removeEventListener('pointerdown', outside, true);
  outside = null;
}

export function isPaletteOpen() {
  return current !== null;
}

/** Show the palette under `anchor`; `onPick` gets the chosen colour (#rrggbb). */
export function openPalette(anchor: HTMLElement, presets: string[], selected: string, onPick: (c: string) => void, title = '색 고르기') {
  closePalette();
  const pop = document.createElement('div');
  pop.className = 'palette';
  pop.innerHTML = `<div class="palette-title">${title}</div>`;
  const grid = document.createElement('div');
  grid.className = 'palette-grid';
  for (const c of presets) {
    const b = document.createElement('button');
    b.className = 'palette-color' + (c.toLowerCase() === selected.toLowerCase() ? ' on' : '');
    b.style.setProperty('--c', c);
    b.title = c;
    b.onclick = () => {
      onPick(c);
      closePalette();
    };
    grid.append(b);
  }
  pop.append(grid);

  const custom = document.createElement('label');
  custom.className = 'palette-custom';
  const input = document.createElement('input');
  input.type = 'color';
  input.value = /^#[0-9a-f]{6}$/i.test(selected) ? selected : '#000000';
  input.onchange = () => {
    onPick(input.value);
    closePalette();
  };
  custom.append(input, document.createTextNode('직접 고르기'));
  pop.append(custom);

  document.body.append(pop);
  const r = anchor.getBoundingClientRect();
  const w = pop.offsetWidth;
  const left = Math.min(Math.max(8, r.left + r.width / 2 - w / 2), window.innerWidth - w - 8);
  let top = r.bottom + 8;
  if (top + pop.offsetHeight > window.innerHeight - 8) top = Math.max(8, r.top - pop.offsetHeight - 8);
  pop.style.left = `${left}px`;
  pop.style.top = `${top}px`;
  current = pop;
  outside = (e: PointerEvent) => {
    if (!pop.contains(e.target as Node) && !anchor.contains(e.target as Node)) closePalette();
  };
  setTimeout(() => outside && document.addEventListener('pointerdown', outside, true));
}
