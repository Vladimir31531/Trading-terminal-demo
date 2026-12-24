import { describe, expect, test } from 'bun:test';
import {
  loadPointValue,
  loadTradeInputs,
  savePointValue,
  saveTradeVolume,
} from '../src/infrastructure/trading-preferences';

function createStorage(): Pick<Storage, 'getItem' | 'setItem'> {
  const values = new Map<string, string>();
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => {
      values.set(key, value);
    },
  };
}

describe('saved trading point value', () => {
  test('independent instrument defaults override stale checkpoints and ignore invalid drafts', () => {
    const storage = createStorage();
    const saved = {
      instrument: {
        id: 'gold',
        ticker: 'GOLD',
        datasetId: 'data',
        fileName: 'gold.csv',
        firstTime: 1,
        lastTime: 2,
        pointSize: 0.1,
        fileSize: 50,
        rowCount: 2,
        createdAt: 1,
      },
      trading: {
        snapshot: {
          sessionId: 'one',
          currentTime: 1,
          activeInstrumentId: 'eur',
          balance: 1000,
          orders: [],
          markers: [],
          finished: false,
        },
        nextTicket: 1,
        balanceSequence: 0,
        pointValuePer001: 4,
        pointValues: { gold: 2, eur: 4 },
      },
      tradeVolume: '0.04',
    };
    expect(loadTradeInputs('gold', saved, storage)).toEqual({
      volume: '0.01',
      pointValue: '2',
    });
    expect(loadTradeInputs('eur', saved, storage)).toEqual({
      volume: '0.04',
      pointValue: '4',
    });
    const multi = { ...saved, tradeVolumes: { gold: '0.11', eur: '0.04' } };
    expect(loadTradeInputs('gold', multi, storage).volume).toBe('0.11');
    saveTradeVolume('gold', '0.07', storage);
    savePointValue('gold', '3.75', storage);
    saveTradeVolume('eur', '0.13', storage);
    savePointValue('eur', '0.4', storage);
    for (const invalid of ['', '0', '-1', 'Infinity', 'abc'])
      saveTradeVolume('gold', invalid, storage);
    for (const checkpoint of [saved, multi, undefined]) {
      expect(loadTradeInputs('gold', checkpoint, storage)).toEqual({
        volume: '0.07',
        pointValue: '3.75',
      });
      expect(loadTradeInputs('eur', checkpoint, storage)).toEqual({
        volume: '0.13',
        pointValue: '0.4',
      });
    }
    expect(loadTradeInputs('new', undefined, storage)).toEqual({
      volume: '0.01',
      pointValue: '1',
    });
  });

  test('uses 1 only until a value has been saved, then restores the saved value', () => {
    const storage = createStorage();
    expect(loadPointValue('gold', storage)).toBe('1');
    savePointValue('gold', '2.75', storage);
    expect(loadPointValue('gold', storage)).toBe('2.75');
    expect(loadPointValue('eur-usd', storage)).toBe('1');
    savePointValue('eur-usd', '0.01', storage);
    expect(loadPointValue('eur-usd', storage)).toBe('0.01');
    expect(loadPointValue('gold', storage)).toBe('2.75');
    expect(loadPointValue('new-instrument', storage)).toBe('1');
  });

  test('keeps the last valid value while the input contains an invalid draft', () => {
    const storage = createStorage();
    savePointValue('gold', '2.75', storage);
    savePointValue('eur-usd', '7', storage);
    for (const draft of ['', ' ', '0', '-1', 'NaN', 'Infinity', 'abc']) {
      savePointValue('gold', draft, storage);
      expect(loadPointValue('gold', storage)).toBe('2.75');
      expect(loadPointValue('eur-usd', storage)).toBe('7');
    }
  });

  test('ignores invalid stored values and reports a failed save', () => {
    expect(loadPointValue('gold', { getItem: () => 'invalid' })).toBe('1');
    expect(() =>
      savePointValue('gold', '2.75', {
        setItem: () => {
          throw new Error('Storage unavailable');
        },
      }),
    ).toThrow('Не удалось сохранить цену пункта в браузере.');
  });
});
