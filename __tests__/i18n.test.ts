// v6.3.19: i18next 23 -> 26 + react-i18next 14 -> 16 (Dependabot
// alert #152 — the only patched i18next line is 26.x). The app uses
// i18next for plain key lookups only: no plural forms, no context
// keys, no interpolation placeholders in any locale (verified by
// grepping src/languages and call sites), so the v24+ removal of the
// compatibilityJSON 'v3' layer cannot change rendering. This suite
// pins the behaviour that must survive the major bump: the bundled
// resources load, lookups resolve per language, and switching
// language at runtime works.

jest.mock('../src/store/mmkv', () => {
  class MockMMKV {
    _map = new Map<string, string>();
    getString(key: string) {
      return this._map.get(key);
    }
    set(key: string, value: string) {
      this._map.set(key, value);
    }
    delete(key: string) {
      this._map.delete(key);
    }
  }
  return {storage: new MockMMKV(), tokenStorage: new MockMMKV()};
});

import i18n from '../src/i18n';

describe('i18n (i18next 26)', () => {
  it('initialises with the bundled resources, defaulting to en', () => {
    expect(i18n.isInitialized).toBe(true);
    expect(i18n.language).toBe('en');
    expect(i18n.t('Consoles')).toBe('Consoles');
    expect(i18n.t('Settings')).toBe('Settings');
  });

  it('resolves zh lookups after changeLanguage', async () => {
    await i18n.changeLanguage('zh');
    expect(i18n.t('Consoles')).toBe('主机');
    await i18n.changeLanguage('en');
    expect(i18n.t('Consoles')).toBe('Consoles');
  });

  it('falls back to en for a key missing from the active language', async () => {
    // All bundled locales carry identical key sets, so the fallback
    // contract is exercised on a fresh instance whose zh resource is
    // deliberately partial — this is the i18next behaviour the app's
    // fallbackLng: 'en' config relies on.
    const {createInstance} = require('i18next');
    const en = require('../src/languages/en').default;
    const instance = createInstance();
    await instance.init({
      resources: {
        en,
        zh: {translation: {Consoles: '主机'}},
      },
      lng: 'zh',
      fallbackLng: 'en',
    });
    expect(instance.t('Consoles')).toBe('主机');
    // 'Settings' is absent from the partial zh resource: en must serve.
    expect(instance.t('Settings')).toBe(en.translation.Settings);
  });
});
