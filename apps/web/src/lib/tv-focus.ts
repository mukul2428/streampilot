/**
 * D-pad focus for the TV screens: rows of items (rails, buttons, episodes), one focused
 * item. Left and right move along the row and stop at its ends. Up and down move between
 * rows and come back to the column last used in that row, as TV apps do, so moving down and
 * up again returns to the same title.
 */

export type Direction = 'up' | 'down' | 'left' | 'right';

export interface TvFocus {
  row: number;
  /** The column last focused in each row (sparse: rows not visited yet have none). */
  columns: number[];
}

export const startFocus = (): TvFocus => ({ row: 0, columns: [] });

/** The focused column, kept inside the row (rows may be shorter than the remembered column). */
export function columnOf(focus: TvFocus, rowLengths: readonly number[], row = focus.row): number {
  const length = rowLengths[row] ?? 0;
  return Math.max(0, Math.min(focus.columns[row] ?? 0, length - 1));
}

/** The next focus; unchanged at an edge. Empty rows are skipped. */
export function moveFocus(
  focus: TvFocus,
  rowLengths: readonly number[],
  direction: Direction,
): TvFocus {
  const column = columnOf(focus, rowLengths);
  const columns = [...focus.columns];

  if (direction === 'left' || direction === 'right') {
    const length = rowLengths[focus.row] ?? 0;
    const next = column + (direction === 'right' ? 1 : -1);
    if (next < 0 || next >= length) return focus;
    columns[focus.row] = next;
    return { row: focus.row, columns };
  }

  const step = direction === 'down' ? 1 : -1;
  for (let row = focus.row + step; row >= 0 && row < rowLengths.length; row += step) {
    if ((rowLengths[row] ?? 0) > 0) {
      columns[focus.row] = column;
      // A row not visited yet starts below the current column, like a grid.
      columns[row] ??= column;
      return { row, columns };
    }
  }
  return focus;
}

/** Arrow keys (and the D-pad keys TV browsers send as arrows) to a direction. */
export function directionOf(key: string): Direction | undefined {
  const directions: Record<string, Direction> = {
    ArrowUp: 'up',
    ArrowDown: 'down',
    ArrowLeft: 'left',
    ArrowRight: 'right',
  };
  return directions[key];
}

/** Keys that mean "back" on a remote or a keyboard. */
export const isBackKey = (key: string): boolean =>
  key === 'Escape' || key === 'Backspace' || key === 'GoBack' || key === 'BrowserBack';
