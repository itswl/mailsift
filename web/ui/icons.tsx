/**
 * One icon voice: line icons at the text's own colour, drawn here so the page
 * loads nothing from anywhere. An icon is decoration; what it means is said
 * in the word beside it or in an aria-label on its button.
 */
import type { JSX } from 'preact';

const PATHS = {
  inbox: 'M3 13l3-8h12l3 8M3 13v5a1 1 0 001 1h16a1 1 0 001-1v-5M3 13h5l1.5 2.5h5L16 13h5',
  mail: 'M4 6h16a1 1 0 011 1v10a1 1 0 01-1 1H4a1 1 0 01-1-1V7a1 1 0 011-1zM3.5 7.5L12 13l8.5-5.5',
  activity: 'M3 12h4l2.5-7 5 14 2.5-7h4',
  agents: 'M12 3l1.9 4.6L18.5 9.5l-4.6 1.9L12 16l-1.9-4.6L5.5 9.5l4.6-1.9zM18.5 15l.8 2 2 .8-2 .8-.8 2-.8-2-2-.8 2-.8z',
  settings: 'M4 7h9M17 7h3M4 12h3M11 12h9M4 17h11M19 17h1M15 5v4M9 10v4M17 15v4',
  pencil: 'M4 20l1-4L16.5 4.5a2.1 2.1 0 013 3L8 19zM14.5 6.5l3 3',
  menu: 'M4 7h16M4 12h16M4 17h16',
  back: 'M15 5l-7 7 7 7',
  close: 'M6 6l12 12M18 6L6 18',
  check: 'M5 12.5l4.5 4.5L19 7.5',
  clock: 'M12 21a9 9 0 100-18 9 9 0 000 18zM12 7v5l3 2',
  archive: 'M4 5h16v4H4zM5.5 9v9a1 1 0 001 1h11a1 1 0 001-1V9M10 13h4',
  trash: 'M4 7h16M9 7V4.5h6V7M6.5 7l.8 12h9.4l.8-12M10 11v5M14 11v5',
  star: 'M12 3.5l2.6 5.4 5.9.8-4.3 4.1 1 5.9L12 16.9l-5.2 2.8 1-5.9L3.5 9.7l5.9-.8z',
  reply: 'M10 6L4 12l6 6M4 12h10a6 6 0 016 6v1',
  replyAll: 'M8 6l-6 6 6 6M13 6l-6 6 6 6M7 12h8a6 6 0 016 6v1',
  forward: 'M14 6l6 6-6 6M20 12H10a6 6 0 00-6 6v1',
  search: 'M11 18a7 7 0 100-14 7 7 0 000 14zM16 16l4.5 4.5',
  filter: 'M4 6h16l-6 7v5l-4 1.5V13z',
  more: 'M5 12h.01M12 12h.01M19 12h.01',
  copy: 'M9 9h10v11H9zM5 15V4h10',
  refresh: 'M20 12a8 8 0 01-14.3 4.9M4 12a8 8 0 0114.3-4.9M19 3.5v4h-4M5 20.5v-4h4',
  send: 'M4 12l16-8-6 16-3-6.5zM11 13.5L20 4',
  clip: 'M19 11l-7.5 7.5a4 4 0 01-5.7-5.7L13.5 5a2.7 2.7 0 013.8 3.8L9.8 16.3a1.3 1.3 0 01-1.9-1.9L14.5 8',
  shield: 'M12 3l7 3v5.5c0 4.5-3 8-7 9.5-4-1.5-7-5-7-9.5V6zM9 12l2.2 2.2L15 10.5',
  sun: 'M12 16a4 4 0 100-8 4 4 0 000 8zM12 2.5v2M12 19.5v2M2.5 12h2M19.5 12h2M5.3 5.3l1.4 1.4M17.3 17.3l1.4 1.4M5.3 18.7l1.4-1.4M17.3 6.7l1.4-1.4',
  moon: 'M20 14.5A8 8 0 019.5 4a8 8 0 1010.5 10.5z',
  globe: 'M12 21a9 9 0 100-18 9 9 0 000 18zM3 12h18M12 3c2.5 2.6 3.8 5.6 3.8 9S14.5 18.4 12 21M12 3C9.5 5.6 8.2 8.6 8.2 12S9.5 18.4 12 21',
  bell: 'M6 16V11a6 6 0 0112 0v5l1.5 2h-15zM10 20a2 2 0 004 0',
  folder: 'M3 7a1 1 0 011-1h5l2 2.5h8a1 1 0 011 1V18a1 1 0 01-1 1H4a1 1 0 01-1-1z',
  external: 'M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 01-1 1H5a1 1 0 01-1-1V7a1 1 0 011-1h5',
  down: 'M6 9l6 6 6-6',
  right: 'M9 5l7 7-7 7',
  up: 'M6 15l6-6 6 6',
  plus: 'M12 5v14M5 12h14',
  hand: 'M8 12V6.5a1.5 1.5 0 013 0V11M11 11V5a1.5 1.5 0 013 0v6M14 11V6.5a1.5 1.5 0 013 0V13M17 13v-2a1.5 1.5 0 013 0v4a6 6 0 01-6 6h-1.5a6 6 0 01-5-2.7L5 14.5a1.5 1.5 0 012.5-1.6L9 14.5',
  key: 'M14.5 9.5a4 4 0 11-3.4 6.1L4 20.5V17h2.5v-2.5H9l1.6-1.6A4 4 0 0114.5 9.5zM16 12h.01',
  logout: 'M9 20H5a1 1 0 01-1-1V5a1 1 0 011-1h4M15 16l4-4-4-4M19 12H9',
  spam: 'M12 21a9 9 0 100-18 9 9 0 000 18zM5.7 5.7l12.6 12.6',
  eye: 'M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12zM12 15a3 3 0 100-6 3 3 0 000 6z',
  warn: 'M12 4l9 16H3zM12 10v4.5M12 17.5h.01',
  info: 'M12 21a9 9 0 100-18 9 9 0 000 18zM12 11v6M12 7.5h.01',
  download: 'M12 4v11M7.5 11l4.5 4.5 4.5-4.5M5 20h14',
  device: 'M8 3h8a1 1 0 011 1v16a1 1 0 01-1 1H8a1 1 0 01-1-1V4a1 1 0 011-1zM11 18h2',
  server: 'M4 5h16v6H4zM4 13h16v6H4zM7.5 8h.01M7.5 16h.01',
  inboxIn: 'M12 4v8M8.5 9l3.5 3.5L15.5 9M4 14h4l1.5 2.5h5L16 14h4v4a1 1 0 01-1 1H5a1 1 0 01-1-1z',
  sparkle: 'M12 4l1.8 4.7L18.5 10.5l-4.7 1.8L12 17l-1.8-4.7L5.5 10.5l4.7-1.8z',
} as const;

export type IconName = keyof typeof PATHS;

export function Icon(props: { name: IconName; size?: number; class?: string; fill?: boolean; style?: string }): JSX.Element {
  const { name, size = 20, fill } = props;
  return (
    <svg
      width={size} height={size} viewBox="0 0 24 24" fill={fill ? 'currentColor' : 'none'} stroke="currentColor"
      stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"
      class={props.class} style={props.style}
    >
      <path d={PATHS[name]} />
    </svg>
  );
}
