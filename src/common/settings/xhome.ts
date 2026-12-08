import i18next from '../../i18n';

const {t} = i18next;

// P4-16: per-render factory — built with t() at call time, not
// frozen at import time, so a language change applies on re-render.
const buildMetas = () => [
  {
    name: 'power_on',
    type: 'radio',
    title: t('Power on when streaming'),
    description: t('power_on_description'),
    data: [
      {value: true, text: t('Enable')},
      {value: false, text: t('Disable')},
    ],
  },
  {
    name: 'ipv6',
    type: 'radio',
    title: t('IPv6'),
    description: t('Prioritize using IPv6 connection'),
    data: [
      {value: true, text: t('Enable')},
      {value: false, text: t('Disable')},
    ],
  },
  {
    name: 'signaling_home',
    type: 'radio',
    title: t('Signal server') + ' (xHome)',
    description: t(
      'The signaling server is a server for stream negotiation. If the host cannot connect, please try modifying this option',
    ),
    data: [],
  },
];

export default buildMetas;
