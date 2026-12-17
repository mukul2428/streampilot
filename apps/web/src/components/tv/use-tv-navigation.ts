'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { columnOf, directionOf, isBackKey, moveFocus, startFocus } from '@/lib/tv-focus';

/**
 * Arrow-key (D-pad) navigation over rows of links and buttons. The focused item gets real
 * DOM focus, so Enter opens it natively and screen readers follow along; it is also scrolled
 * into view. `onBack` runs on Escape or Backspace (a remote's Back key).
 */
export function useTvNavigation(rowLengths: readonly number[], onBack?: () => void) {
  const [focus, setFocus] = useState(startFocus);
  const elements = useRef(new Map<string, HTMLElement>());
  // The key handler is registered once and reads the latest values through refs.
  const latest = useRef({ rowLengths, onBack });
  useEffect(() => {
    latest.current = { rowLengths, onBack };
  });

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const direction = directionOf(event.key);
      if (direction) {
        event.preventDefault(); // no page scrolling: focus moves instead
        setFocus((current) => moveFocus(current, latest.current.rowLengths, direction));
      } else if (isBackKey(event.key) && latest.current.onBack) {
        event.preventDefault();
        latest.current.onBack();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
    };
  }, []);

  const row = focus.row;
  const column = columnOf(focus, rowLengths);
  useEffect(() => {
    const element = elements.current.get(`${row}:${column}`);
    element?.focus({ preventScroll: true });
    element?.scrollIntoView({ block: 'nearest', inline: 'center', behavior: 'smooth' });
  }, [row, column]);

  /** Props for the item at (itemRow, itemColumn): its ref, tab stop and mouse focus. */
  const itemProps = useCallback(
    (itemRow: number, itemColumn: number) => ({
      ref: (element: HTMLElement | null) => {
        const key = `${itemRow}:${itemColumn}`;
        if (element) elements.current.set(key, element);
        else elements.current.delete(key);
      },
      // One tab stop: Tab moves out of the grid instead of through every title.
      tabIndex: itemRow === row && itemColumn === column ? 0 : -1,
      onMouseEnter: () => {
        setFocus((current) => {
          if (current.row === itemRow && current.columns[itemRow] === itemColumn) return current;
          const columns = [...current.columns];
          columns[itemRow] = itemColumn;
          return { row: itemRow, columns };
        });
      },
    }),
    [row, column],
  );

  return { row, column, itemProps };
}
