const svg = (body: string, size = 22) =>
  `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;

export const icons = {
  // fountain / ink pen: nib shape, width follows pressure
  pen: svg('<path d="M12 3l5 7-5 11-5-11 5-7z"/><path d="M12 10v5"/><circle cx="12" cy="10" r="1"/>'),
  // ballpoint: slim barrel, constant width
  ballpoint: svg('<path d="M4 20l1.2-4.2L15.6 5.4a2 2 0 0 1 2.8 0l.2.2a2 2 0 0 1 0 2.8L8.2 18.8 4 20z"/><path d="M13.8 7.2l3 3"/>'),
  highlighter: svg('<path d="M9 15l-2.5 2.5L4 20h5l1.5-1.5"/><path d="M9 15l6.8-9.6a2 2 0 0 1 2.9-.4l1.3 1a2 2 0 0 1 .3 2.9L12 15.6"/><path d="M9 15l3 .6"/>'),
  eraser: svg('<path d="M7 20h11"/><path d="M5.6 15.6l8.5-8.5a2 2 0 0 1 2.8 0l2 2a2 2 0 0 1 0 2.8L12.4 18.4a2 2 0 0 1-1.4.6H8.4a2 2 0 0 1-1.4-.6l-1.4-1.4a2 2 0 0 1 0-1.4z"/><path d="M9.5 11.7l4.8 4.8"/>'),
  text: svg('<path d="M5 6V4.5h14V6M12 4.5v15M9 19.5h6"/>'),
  // study app: an open book
  study: svg('<path d="M3 5.5c3-1.3 6-1.3 9 .5 3-1.8 6-1.8 9-.5V19c-3-1.3-6-1.3-9 .5-3-1.8-6-1.8-9-.5V5.5z"/><path d="M12 6v13.5"/>'),
  question: svg('<circle cx="12" cy="12" r="9"/><path d="M9.6 9.3a2.5 2.5 0 0 1 4.9.7c0 1.7-2.5 2.2-2.5 3.8"/><path d="M12 17h.01"/>'),
  page: svg('<path d="M6 3h8l4 4v14H6z"/><path d="M14 3v4h4M12 11v6M9 14h6"/>'),
  lasso: svg('<path d="M7.5 15.5C4.5 14.3 3 12.6 3 10.5 3 6.9 7 4 12 4s9 2.9 9 6.5S17 17 12 17c-1 0-2-.1-2.9-.3" stroke-dasharray="2.6 2.6"/><path d="M9 15.5c0 1.6-1 2.6-2.2 3.2-.8.4-1.3 1.1-1.3 2"/>'),
  undo: svg('<path d="M9 14L4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11"/>'),
  redo: svg('<path d="M15 14l5-5-5-5"/><path d="M20 9H9.5a5.5 5.5 0 0 0 0 11H13"/>'),
  zoomIn: svg('<circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5M11 8v6M8 11h6"/>'),
  zoomOut: svg('<circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5M8 11h6"/>'),
  finger: svg('<path d="M9 11V5.5a1.5 1.5 0 0 1 3 0V11"/><path d="M12 10.5V9a1.5 1.5 0 0 1 3 0v2"/><path d="M15 10.5a1.5 1.5 0 0 1 3 0V15a6 6 0 0 1-6 6h-1a6 6 0 0 1-4.6-2.2L4 15.6a1.6 1.6 0 0 1 2.4-2.1L9 16"/>'),
  export: svg('<path d="M12 4v11"/><path d="M8 8l4-4 4 4"/><path d="M5 14v4a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-4"/>'),
  copy: svg('<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/>', 18),
  cut: svg('<circle cx="6" cy="18" r="2.5"/><circle cx="18" cy="18" r="2.5"/><path d="M7.8 16.2L18 4M16.2 16.2L6 4"/>', 18),
  trash: svg('<path d="M4 7h16M10 11v6M14 11v6"/><path d="M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12"/><path d="M9 7V4h6v3"/>', 18),
  // two panes side by side
  split: svg('<rect x="3" y="4" width="18" height="16" rx="2.5"/><path d="M12 4v16"/>'),
  // books on a shelf
  library: svg('<path d="M4 19V6a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1v13"/><path d="M8 19V8a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1v11"/><path d="M13.2 8.6l1.9-.6a1 1 0 0 1 1.3.6l2.9 9.6"/><path d="M3 19h18"/>', 20),
  paste: svg('<rect x="6" y="5" width="12" height="16" rx="2"/><path d="M9 5V3h6v2"/><path d="M9 11h6M9 15h4"/>', 18),
};
