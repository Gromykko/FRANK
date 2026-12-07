import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import TripProfilePanel from '../../src/components/TripProfilePanel';
import { LanguageProvider } from '../../src/i18n';

describe('TripProfilePanel localisation', () => {
  it('keeps one profile keyboard-reachable while weather-only is active', () => {
    const container = document.createElement('div');
    container.innerHTML = renderToStaticMarkup(
      <LanguageProvider>
        <TripProfilePanel tripMode="weather" onTripModeChange={vi.fn()} />
      </LanguageProvider>,
    );

    const radios = [...container.querySelectorAll('[role="radio"]')];
    expect(radios.every((radio) => radio.getAttribute('aria-checked') === 'false')).toBe(true);
    expect(radios.filter((radio) => radio.getAttribute('tabindex') === '0')).toEqual([radios[0]]);
  });

  it('translates every visible profile label in Danish', () => {
    const container = document.createElement('div');
    container.innerHTML = renderToStaticMarkup(
      <LanguageProvider>
        <TripProfilePanel tripMode="default" onTripModeChange={vi.fn()} />
      </LanguageProvider>,
    );

    expect([...container.querySelectorAll('.frank-mode-label')].map((node) => node.textContent))
      .toEqual(['Rolig', 'Mellem', 'Pro', 'Egen']);
  });

  it('opens a sourced About panel with the live IPP-aligned preset values', async () => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    localStorage.setItem('frank_lang', 'en');
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);

    try {
      await act(async () => {
        root.render(
          <LanguageProvider>
            <TripProfilePanel tripMode="default" onTripModeChange={vi.fn()} />
          </LanguageProvider>,
        );
      });
      await act(async () => {
        host.querySelector<HTMLButtonElement>('[aria-label="About the modes"]')!.click();
      });

      const about = host.querySelector('#trip-profile-info-pop')!;
      expect(about.textContent).toContain('Chill · IPP 2: maximum mean wind 5.0 m/s; maximum significant waves 0.50 m.');
      expect(about.textContent).toContain('Medium · IPP 3: maximum mean wind 8.0 m/s; maximum significant waves 1.00 m.');
      expect(about.textContent).toContain('Pro · IPP 4: maximum mean wind 10.0 m/s; maximum significant waves 2.00 m.');
      expect(about.textContent).toContain('not DKF safety guarantees or proof of skill');
      expect(about.textContent).toContain('Optional local wind sectors');
      expect(about.textContent).toContain('training and assessment conditions, not guaranteed safe conditions');
      expect(about.textContent).not.toContain('Take care from');
      expect(about.textContent).not.toContain('Rough from');
      expect(about.querySelector('a[href*="ipp-roeruddannelse/touring-tur"]')).not.toBeNull();
      expect(about.querySelector('a[href*="14lUb_7t5ZV1vp49sOBmCmlXuOnSWmQMX"]')).not.toBeNull();
      expect(about.querySelector('a[href*="1iagdhW-B3ZXvHUmEBSfxVESyne5qevb2"]')).not.toBeNull();
      expect(about.querySelector('a[href*="1YoO6StJ_nfwx2kb9X7lyH5y4gFQqp1O5"]')).not.toBeNull();
    } finally {
      await act(async () => root.unmount());
      host.remove();
      localStorage.clear();
      globalThis.IS_REACT_ACT_ENVIRONMENT = false;
    }
  });

  // The panel is ~700px on a phone, so it can only be read by scrolling — and a
  // touch scroll BEGINS with a pointerdown outside it. Closing on that dismissed
  // the panel mid-read and collapsed ~600px of page under the reader's finger.
  it('survives the pointerdown that starts a touch scroll', async () => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    localStorage.setItem('frank_lang', 'en');
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);

    try {
      await act(async () => {
        root.render(
          <LanguageProvider>
            <TripProfilePanel tripMode="default" onTripModeChange={vi.fn()} />
          </LanguageProvider>,
        );
      });
      await act(async () => {
        host.querySelector<HTMLButtonElement>('[aria-label="About the modes"]')!.click();
      });
      expect(host.querySelector('#trip-profile-info-pop')).not.toBeNull();

      await act(async () => {
        document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      });
      expect(host.querySelector('#trip-profile-info-pop')).not.toBeNull();

      // Escape and the "?" itself remain the whole dismissal contract.
      await act(async () => {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      });
      expect(host.querySelector('#trip-profile-info-pop')).toBeNull();
    } finally {
      await act(async () => root.unmount());
      host.remove();
      localStorage.clear();
      globalThis.IS_REACT_ACT_ENVIRONMENT = false;
    }
  });
});
