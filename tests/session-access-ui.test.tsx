import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import App from '../src/App';
import { SessionResumeButton } from '../src/components/TradingSessionsPage';
import type { TradingSession } from '../src/domain/trading';
import { isCloudMode, setRuntimeConfig } from '../src/infrastructure/cloud-api';

const session: TradingSession = {
  id: 'unfinished-without-checkpoint',
  instrumentId: 'gold',
  datasetId: 'csv',
  ticker: 'XAU/USD',
  startedAt: Date.UTC(2026, 9, 28, 9),
  tradeCount: 2,
  totalProfit: 20,
};
const resume = async (_sessionId: string) => {};

describe('access to unfinished trading sessions', () => {
  test('keeps the save action visible before a chart or instrument is loaded', () => {
    const mode = isCloudMode() ? 'cloud' : 'local';
    setRuntimeConfig({ mode: 'cloud' });
    try {
      const html = renderToStaticMarkup(<App />);
      expect(html).toContain('Сохранить симуляцию</button>');
      expect(html).toContain('title="Сохранить симуляцию с любой страницы"');
    } finally {
      setRuntimeConfig({ mode });
    }
  });
  test('offers enabled continuation for an older session without a checkpoint or initial balance', () => {
    const html = renderToStaticMarkup(
      <SessionResumeButton session={session} onResume={resume} />,
    );
    expect(html).toContain('<button');
    expect(html).toContain('Продолжить сессию XAU/USD от 28.10.2026, 09:00:00');
    expect(html).toContain('Продолжить</button>');
    expect(html).not.toContain('disabled=');
  });

  test('keeps sessions with modern account fields accessible through the same action', () => {
    const html = renderToStaticMarkup(
      <SessionResumeButton
        session={{ ...session, initialBalance: 1000, balance: 1020 }}
        onResume={resume}
      />,
    );
    expect(html).toContain('Продолжить</button>');
    expect(html).not.toContain('disabled=');
  });

  test('hides continuation for completed sessions, including an ended timestamp of zero', () => {
    for (const endedAt of [0, Date.UTC(2026, 9, 28, 10)]) {
      expect(
        renderToStaticMarkup(
          <SessionResumeButton
            session={{ ...session, endedAt }}
            onResume={resume}
          />,
        ),
      ).toBe('');
    }
  });

  test('disables the action only while an operation is actually in progress', () => {
    const waiting = renderToStaticMarkup(
      <SessionResumeButton session={session} onResume={resume} busy />,
    );
    expect(waiting).toContain('disabled=""');
    expect(waiting).toContain('Продолжить</button>');
    const saving = renderToStaticMarkup(
      <SessionResumeButton session={session} onResume={resume} resuming />,
    );
    expect(saving).toContain('disabled=""');
    expect(saving).toContain('Продолжаем…</button>');
  });
});
