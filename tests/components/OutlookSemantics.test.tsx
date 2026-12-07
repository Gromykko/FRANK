import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import TimelineBar from '../../src/components/TimelineBar';
import type { HourlyData } from '../../src/features/forecast/types';
import { LanguageProvider } from '../../src/i18n';

const outlookBlock: HourlyData = {
  time: '2026-10-04T00:00:00Z',
  tempAir: 12,
  tempWater: 11,
  windSpeed: 3,
  windGust: Number.NaN,
  windDirection: 180,
  waveHeight: 0.1,
  wavePeriod: 3,
  waveDirection: 180,
  tideLevel: 0,
  tideLevelMin: -0.05,
  tideLevelMax: 0.05,
  precipitation: 0,
  symbolCode: 'clearsky_night',
  currentSpeed: 0,
  currentDirection: 0,
  // This is only the block's start mark, not a statement about all six hours.
  isDay: false,
  isLowConfidence: true,
  blockSpanHours: 6,
};

describe('outlook period semantics', () => {
  it('announces uncertainty but never labels the whole block Night', () => {
    const container = document.createElement('div');
    container.innerHTML = renderToStaticMarkup(
      <TimelineBar
        data={[outlookBlock]}
        statuses={['safe']}
        selectedIndex={0}
        onSelectIndex={vi.fn()}
        startIndex={0}
      />,
    );

    const overlay = container.querySelector('.timeline-overlay-cell');
    expect(overlay?.getAttribute('aria-label')).toContain('(Longer range, more uncertain forecast)');
    expect(overlay?.getAttribute('aria-label')).not.toContain('(Night)');
    expect(container.querySelector('.timeline-block')?.classList.contains('is-night')).toBe(false);
  });

  it('exposes one semantic timeline instead of repeating the visual matrix', () => {
    const container = document.createElement('div');
    container.innerHTML = renderToStaticMarkup(
      <TimelineBar
        data={[outlookBlock]}
        statuses={['safe']}
        selectedIndex={0}
        onSelectIndex={vi.fn()}
        startIndex={0}
      />,
    );

    expect(container.querySelector('.timeline-legend-col')?.getAttribute('aria-hidden')).toBe('true');
    expect(container.querySelector('.timeline-track')?.getAttribute('aria-hidden')).toBe('true');
    const visualRows = [...container.querySelectorAll('.meteogram-row')];
    expect(visualRows).toHaveLength(6);
    expect(visualRows.every((row) => row.getAttribute('aria-hidden') === 'true')).toBe(true);
    expect(container.querySelector('.timeline-overlay-grid')?.getAttribute('role')).toBe('listbox');
    expect(container.querySelector('.timeline-overlay-grid')?.hasAttribute('aria-hidden')).toBe(false);
    const cellLabel = container.querySelector('.timeline-overlay-cell')?.getAttribute('aria-label') ?? '';
    expect(cellLabel).toContain('Level -5 to +5 cm');
    expect(cellLabel).toContain('Gusts not forecast');
    expect(cellLabel).toContain('Clear sky, Wind from 180° S');
    expect(cellLabel).not.toMatch(/Gusts\s+[–-]\s*m\/s/);
    expect(container.querySelector('.meteogram-row[title="Water level (cm)"]')).not.toBeNull();
  });

  it('announces localized weather and wind origin, including missing readings', () => {
    const container = document.createElement('div');
    container.innerHTML = renderToStaticMarkup(
      <LanguageProvider>
        <TimelineBar
          data={[
            { ...outlookBlock, isLowConfidence: false, blockSpanHours: undefined, symbolCode: 'fog', windDirection: 90 },
            { ...outlookBlock, time: '2026-10-04T06:00:00Z', symbolCode: 'future_symbol', windDirection: Number.NaN },
          ]}
          statuses={['caution', 'caution']}
          selectedIndex={0}
          onSelectIndex={vi.fn()}
          startIndex={0}
        />
      </LanguageProvider>,
    );

    const [hour, outlook] = container.querySelectorAll('[role="option"]');
    expect(hour.getAttribute('aria-label')).toContain('Tåge, Vind fra 90° Ø');
    expect(outlook.getAttribute('aria-label')).toContain('Ukendt vejr, Vindretning ukendt');
  });

  // The note lives behind a "?" now: it held 19% of a phone screen permanently
  // for something a user reads once. Collapsed by default, same content when opened.
  it('explains block timing without provider jargon, behind the "?"', async () => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);

    try {
      await act(async () => {
        root.render(
          <TimelineBar
            data={[{ ...outlookBlock, windGust: 5.2 }, { ...outlookBlock, time: '2026-10-04T06:00:00Z', blockSpanHours: 12 }]}
            statuses={['safe', 'safe']}
            selectedIndex={0}
            onSelectIndex={vi.fn()}
            startIndex={0}
          />,
        );
      });

      const toggle = host.querySelector('.outlook-note-toggle')!;
      // Short enough to survive uppercase section-label tracking at 320px;
      // the accessible name still carries the full intent.
      expect(toggle.textContent).toContain('Outlook blocks');
      expect(toggle.getAttribute('aria-label')).toBe('How to read the outlook blocks');
      expect(host.querySelectorAll('.timeline-overlay-cell')[0]?.getAttribute('aria-label')).toContain('Gusts 5.2 m/s');
      // Copenhagen is UTC+2 on this date: 06–18 UTC must display 08–20.
      // Use an independent expected value, not the component's formatter.
      expect(host.querySelectorAll('.timeline-overlay-cell')[1]?.getAttribute('aria-label')).toContain('08–20');
      expect(host.querySelector('#timeline-outlook-info')).toBeNull();

      await act(async () => {
        host.querySelector<HTMLButtonElement>('.outlook-note-toggle')!.click();
      });

      const note = host.querySelector('#timeline-outlook-info')?.textContent ?? '';
      expect(note).toContain('Columns show 6-hour blocks, or occasionally 12-hour blocks.');
      expect(note).toContain('Gusts are usually unavailable in these blocks; when present, they are shown.');
      expect(note).toContain('Wind and air temperature show the forecast at the start of the block.');
      expect(note).toContain('Water level: above mean');
      expect(note).toContain('green within limits');
      expect(note).toContain('red not recommended');
      expect(note).not.toContain('high water');
      expect(note).not.toMatch(/\bMET\b/);
    } finally {
      await act(async () => root.unmount());
      host.remove();
      globalThis.IS_REACT_ACT_ENVIRONMENT = false;
    }
  });
});
