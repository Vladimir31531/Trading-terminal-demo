import { describe, expect, test } from 'bun:test';
import { handleTradeContextMenu } from '../src/chart/use-market-chart';

function context(
  currentPrice?: number,
  price: number | null = 99,
  finished = false,
  lastPrices?: Record<string, number>,
) {
  const host = new EventTarget();
  const menus: Parameters<
    Parameters<typeof handleTradeContextMenu>[0]['open']
  >[0][] = [];
  const errors: (string | undefined)[] = [];
  host.addEventListener('contextmenu', (event) =>
    handleTradeContextMenu({
      event: event as MouseEvent,
      snapshot: {
        currentPrice,
        finished,
        activeInstrumentId: 'selected',
        lastPrices,
      },
      bounds: { left: 10, top: 20, width: 300, height: 200 },
      price,
      volume: 0.02,
      open: (menu) => menus.push(menu),
      error: (message) => errors.push(message),
    }),
  );
  const event = Object.assign(new Event('contextmenu', { cancelable: true }), {
    clientX: 290,
    clientY: 60,
  });
  host.dispatchEvent(event);
  return { event, menus, errors };
}

describe('chart order context menu', () => {
  test('suppresses the native menu while a restored quote is being loaded', () => {
    const { event, menus, errors } = context();
    expect(event.defaultPrevented).toBe(true);
    expect(menus).toEqual([]);
    expect(errors).toEqual(['Дождитесь загрузки текущей цены симуляции.']);
  });

  test('opens a limit menu from the current real quote without advancing replay', () => {
    const { event, menus, errors } = context(100, 99);
    expect(event.defaultPrevented).toBe(true);
    expect(menus).toEqual([
      { x: 110, y: 40, price: 99, side: 'buy', volume: 0.02 },
    ]);
    expect(errors).toEqual([undefined]);
    expect(context(100, 101).menus[0].side).toBe('sell');
  });

  test('uses only the selected instrument’s last quote between ticks', () => {
    const prices = { selected: 100, other: 95 };
    expect(context(undefined, 99, false, prices).menus[0]?.side).toBe('buy');
    expect(context(98, 99, false, prices).menus[0]?.side).toBe('sell');
    expect(context(undefined, 99, false, { other: 95 }).menus).toEqual([]);
  });

  test('keeps native menus out of an active chart without a mapped price', () => {
    const { event, menus } = context(100, null);
    expect(event.defaultPrevented).toBe(true);
    expect(menus).toEqual([]);
  });

  test('does not offer trading actions after the session has finished', () => {
    const { event, menus, errors } = context(100, 99, true);
    expect(event.defaultPrevented).toBe(false);
    expect(menus).toEqual([]);
    expect(errors).toEqual([]);
  });
});
