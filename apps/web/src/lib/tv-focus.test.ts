import { columnOf, directionOf, isBackKey, moveFocus, startFocus, type TvFocus } from './tv-focus';

describe('TV focus', () => {
  const rows = [5, 3, 0, 4];
  const moves = (...directions: Parameters<typeof moveFocus>[2][]): TvFocus =>
    directions.reduce((focus, direction) => moveFocus(focus, rows, direction), startFocus());

  it('moves along a row and stops at its ends', () => {
    expect(moves('left')).toEqual(startFocus());
    const end = moves('right', 'right', 'right', 'right', 'right', 'right');
    expect(columnOf(end, rows)).toBe(4);
  });

  it('keeps the column inside a shorter row', () => {
    const focus = moves('right', 'right', 'right', 'right', 'down');
    expect(focus.row).toBe(1);
    expect(columnOf(focus, rows)).toBe(2);
  });

  it('comes back to the column last used in a row', () => {
    const focus = moves('right', 'right', 'down', 'up');
    expect(focus.row).toBe(0);
    expect(columnOf(focus, rows)).toBe(2);
  });

  it('skips empty rows and stops at the first and last row', () => {
    expect(moves('up')).toEqual(startFocus());
    const bottom = moves('down', 'down');
    expect(bottom.row).toBe(3);
    expect(moveFocus(bottom, rows, 'down')).toBe(bottom);
    expect(moveFocus(bottom, rows, 'up').row).toBe(1);
  });

  it('maps keys', () => {
    expect(directionOf('ArrowDown')).toBe('down');
    expect(directionOf('Enter')).toBeUndefined();
    expect(isBackKey('Escape')).toBe(true);
    expect(isBackKey('Backspace')).toBe(true);
    expect(isBackKey('a')).toBe(false);
  });
});
