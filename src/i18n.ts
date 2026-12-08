import i18n from 'i18next';
import {initReactI18next} from 'react-i18next';
import en from './languages/en';
import zh from './languages/zh';
import zht from './languages/zht';
import {getSettings} from './store/settingStore';

const settings = getSettings();

const resources = {
  en,
  zh,
  zht,
};

i18n
  .use(initReactI18next) // passes i18n down to react-i18next
  .init({
    // v6.3.19: compatibilityJSON 'v3' removed — i18next 24+ dropped the
    // v3 compat layer; no locale uses v3 plural/context forms (verified),
    // so lookups are unchanged.
    resources,
    lng: settings.locale || 'en',
    fallbackLng: 'en',

    interpolation: {
      escapeValue: false, // react already safes from xss
    },
  });

export default i18n;
