import i18next from '../../i18n';

const {t} = i18next;

// P4-16: per-render factory — built with t() at call time, not
// frozen at import time, so a language change applies on re-render.
const buildMetas = () => [
  {
    name: 'audio_bitrate_mode',
    type: 'radio',
    title: t('Audio bitrate'),
    description: t('Set the streaming audio bitrate'),
    data: [
      {value: 'auto', text: t('Auto')},
      {value: 'custom', text: t('Custom')},
    ],
  },
];

export default buildMetas;
