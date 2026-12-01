/** Inline 24×24 stroke icons (hand-drawn, Lucide-style). */
const wrap = (body: string) =>
  `<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;

export const ICONS = {
  select: wrap('<path d="M5 3.5l13 6.2-5.6 1.7-1.8 5.7z"/><path d="M12.6 11.6l5.4 5.4"/>'),
  pen: wrap('<path d="M15.2 4.3a2.3 2.3 0 0 1 3.3 3.3L8 18.1l-4.3 1.2 1.2-4.3z"/><path d="M13.5 6l3.3 3.3"/>'),
  eraser: wrap('<path d="M8.5 19.5h11"/><path d="M4.4 14.6l9.2-9.2a2 2 0 0 1 2.8 0l3.2 3.2a2 2 0 0 1 0 2.8l-7.6 7.6a2 2 0 0 1-1.4.5H8.5a2 2 0 0 1-1.4-.6l-2.7-2.7a1.2 1.2 0 0 1 0-1.6z"/><path d="M9 10l6 6"/>'),
  line: wrap('<path d="M5 19L19 5"/>'),
  rect: wrap('<rect x="3.5" y="5.5" width="17" height="13" rx="2"/>'),
  ellipse: wrap('<ellipse cx="12" cy="12" rx="8.5" ry="6.5"/>'),
  text: wrap('<path d="M5 6.5V5h14v1.5"/><path d="M12 5v14"/><path d="M9.5 19h5"/>'),
  undo: wrap('<path d="M9 14L4.5 9.5 9 5"/><path d="M4.5 9.5H15a5 5 0 0 1 0 10h-3"/>'),
  redo: wrap('<path d="M15 14l4.5-4.5L15 5"/><path d="M19.5 9.5H9a5 5 0 0 0 0 10h3"/>'),
  trash: wrap('<path d="M4 7h16"/><path d="M9.5 7V4.8h5V7"/><path d="M6.2 7l.9 12.2a1.5 1.5 0 0 0 1.5 1.3h6.8a1.5 1.5 0 0 0 1.5-1.3L17.8 7"/><path d="M10 11v5.5M14 11v5.5"/>'),
  clear: wrap('<path d="M5.5 4.5h9l4 4v11h-13z"/><path d="M14.5 4.5v4h4"/><path d="M9.5 12.5l5 5M14.5 12.5l-5 5"/>'),
  chevron: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg>',
  stylus: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15.2 4.3a2.3 2.3 0 0 1 3.3 3.3L8 18.1l-4.3 1.2 1.2-4.3z"/></svg>',
  eye: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 12s3.5-6.5 9.5-6.5 9.5 6.5 9.5 6.5-3.5 6.5-9.5 6.5S2.5 12 2.5 12z"/><circle cx="12" cy="12" r="2.8"/></svg>',
} as const;
