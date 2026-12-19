// Icons only the viewer modes use, kept out of the start-up bundle (the rest are in ui/dom.ts).

const svg = (d: string) =>
  `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;

export const viewerIcons = {
  arrowUp: svg('<path d="M8 13V3.5M4 7.2l4-3.8 4 3.8"/>'),
  rotate: svg('<path d="M12.8 8a4.8 4.8 0 1 1-1.5-3.5"/><path d="M11.6 1.9v2.9H8.7"/>'),
  fitPage: svg('<rect x="3.5" y="2" width="9" height="12" rx="1"/><path d="M8 4.5v7M6.5 6L8 4.5 9.5 6M6.5 10L8 11.5 9.5 10"/>'),
  fitWidth: svg('<rect x="2" y="3.5" width="12" height="9" rx="1"/><path d="M4.5 8h7M6 6.5L4.5 8 6 9.5M10 6.5L11.5 8 10 9.5"/>'),
  play: svg('<path d="M5 3.2v9.6L12.5 8z"/>'),
  info: svg('<circle cx="8" cy="8" r="5.8"/><path d="M8 7.3v3.6"/><circle cx="8" cy="5.2" r="0.6" fill="currentColor" stroke="none"/>'),
  fullscreen: svg('<path d="M2.5 6V2.5H6M10 2.5h3.5V6M13.5 10v3.5H10M6 13.5H2.5V10"/>'),
};
