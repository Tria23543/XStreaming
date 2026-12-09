import {genreLabel} from '../utils/catalog';

// P6-12 extraction (pure move from Cloud.jsx): the home view's
// section-list composition. Cloud builds this array in a memo so
// section rows keep stable identities across renders (P3-04);
// the composition itself — which sections exist, in which order,
// with which keys, titles, data lists and Show-all handlers —
// lives here so the giant screen file does not carry it. Nothing
// about the composition changed in the move: same sections, same
// order, same keys, same handlers wired to the same callbacks.

export type CloudHomeSection = {
  key: string;
  title: string;
  data: any[];
  onShowAll: () => void;
};

export type HomeSectionLists = {
  recentTitles: any[];
  includedTitles: any[];
  popularTitles: any[];
  newTitles: any[];
  leavingTitles: any[];
  ownTitles: any[];
  mkbTitles: any[];
  touchTitles: any[];
  allTitles: any[];
  genreSections: string[];
  genreMap: {[genre: string]: any[]};
};

export function buildHomeSections(
  t: (key: string) => string,
  lists: HomeSectionLists,
  onSelectCategories: (val: number) => void,
  onShowSection: (sectionTitle: string, source: string) => void,
): CloudHomeSection[] {
  return [
    {
      key: 'recent',
      title: t('Jump back in'),
      data: lists.recentTitles,
      onShowAll: () => onSelectCategories(0),
    },
    {
      key: 'included',
      title: t('Included in your subscription'),
      data: lists.includedTitles,
      onShowAll: () =>
        onShowSection(t('Included in your subscription'), 'included'),
    },
    {
      key: 'popular',
      title: t('Most popular'),
      data: lists.popularTitles,
      onShowAll: () => onShowSection(t('Most popular'), 'popular'),
    },
    {
      key: 'new',
      title: t('Recently added'),
      data: lists.newTitles,
      onShowAll: () => onSelectCategories(1),
    },
    {
      key: 'leaving',
      title: t('Leaving soon'),
      data: lists.leavingTitles,
      onShowAll: () => onShowSection(t('Leaving soon'), 'leaving'),
    },
    {
      key: 'own',
      title: t('Stream your own game'),
      data: lists.ownTitles,
      onShowAll: () => onSelectCategories(2),
    },
    {
      key: 'mkb',
      title: t('Mouse and keyboard'),
      data: lists.mkbTitles,
      onShowAll: () => onShowSection(t('Mouse and keyboard'), 'mkb'),
    },
    {
      key: 'touch',
      title: t('Touch controls'),
      data: lists.touchTitles,
      onShowAll: () => onShowSection(t('Touch controls'), 'touch'),
    },
    ...lists.genreSections.map(cat => ({
      key: 'genre:' + cat,
      // P4-15: genre section headers are localised like the tags.
      title: genreLabel(t, cat),
      data: lists.genreMap[cat],
      onShowAll: () => onShowSection(genreLabel(t, cat), 'genre:' + cat),
    })),
    {
      key: 'all',
      title: t('All games'),
      data: lists.allTitles,
      onShowAll: () => onSelectCategories(3),
    },
  ];
}
