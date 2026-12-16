import React from 'react';
import {StyleSheet, View, Pressable, ActivityIndicator} from 'react-native';
import {Text} from 'react-native-paper';
import FastImage from 'react-native-fast-image';
import {useTranslation} from 'react-i18next';

type Props = {
  titleItem: any;
  onPress: (titleItem: any) => void;
};

// Which badge a title gets. The /v2/titles response is NOT an entitlement
// list: it returns the whole cloud catalog with per-user flags on every
// entry (this is why counting titles that merely have `details` gave
// 2,812). The per-user truth is carried on each entry's `details` object:
// - `details.programs` containing BYOG (and no XCloudTitleId) marks a game
//   the user owns ("Stream your own game") — the app's original rule.
// - `details.isFreeInStore` marks a free-to-play game (e.g. Fortnite):
//   playable by everyone, not "included with a subscription".
// - `details.hasEntitlement` is Microsoft's own per-user flag for "this
//   user can play this title" — the same flag the Xbox website's
//   "Included in your subscription" state is based on, and the filter
//   other clients (e.g. Greenlight) use for their Game Pass library.
// A title with none of these needs to be purchased before it can stream.
export function getTitleBadge(
  titleItem: any,
): 'GP' | 'OWNED' | 'FREE' | null {
  if (!titleItem || !titleItem.details) {
    return null;
  }
  const programs = Array.isArray(titleItem.details.programs)
    ? titleItem.details.programs
    : [];
  const isOwned =
    !titleItem.XCloudTitleId && programs.indexOf('BYOG') > -1;
  if (isOwned) {
    return 'OWNED';
  }
  if (titleItem.details.isFreeInStore) {
    return 'FREE';
  }
  if (titleItem.details.hasEntitlement) {
    return 'GP';
  }
  return null;
}

// Whether the signed-in user can actually stream this title right now.
export function isEntitled(titleItem: any): boolean {
  return getTitleBadge(titleItem) !== null;
}

const TitleItem: React.FC<Props> = ({titleItem, onPress}) => {
  const {t} = useTranslation();
  const [loading, setLoading] = React.useState(true);

  const badge = getTitleBadge(titleItem);

  const imageUrl =
    titleItem.Image_Tile && titleItem.Image_Tile.URL
      ? 'https:' + titleItem.Image_Tile.URL
      : '';

  // A recycled tile (same list key, different game after the data
  // shifted) must show its spinner again while the new picture loads.
  React.useEffect(() => {
    setLoading(true);
  }, [imageUrl]);

  const handlePress = () => {
    onPress && onPress(titleItem);
  };

  return (
    <Pressable
      onPress={handlePress}
      accessibilityRole="button"
      accessibilityLabel={titleItem.ProductTitle}>
      <View style={styles.card}>
        {loading && imageUrl !== '' && (
          <ActivityIndicator
            style={styles.loadingIndicator}
            size="large"
            color="#16c60c"
          />
        )}
        {imageUrl !== '' ? (
          <FastImage
            source={{
              uri: imageUrl,
              // Disk-cached on the phone: once a tile picture has been
              // downloaded it is served from the cache on every later
              // open instead of being fetched fresh (the stock Image
              // component kept no reliable cache, so every open
              // re-downloaded every picture).
              cache: FastImage.cacheControl.immutable,
            }}
            resizeMode={FastImage.resizeMode.cover}
            onLoad={() => setLoading(false)}
            onError={() => setLoading(false)}
            style={styles.image}
          />
        ) : (
          <View style={styles.image} />
        )}
        {badge === 'GP' ? (
          <View style={styles.badge}>
            <Text style={styles.badgeText}>{t('GAME PASS')}</Text>
          </View>
        ) : badge === 'OWNED' ? (
          <View style={[styles.badge, styles.badgeOwned]}>
            <Text style={styles.badgeText}>{t('OWNED')}</Text>
          </View>
        ) : badge === 'FREE' ? (
          <View style={[styles.badge, styles.badgeFree]}>
            <Text style={styles.badgeText}>{t('FREE')}</Text>
          </View>
        ) : null}
        <View style={styles.descriptionContainer}>
          <Text
            style={styles.description}
            numberOfLines={2}
            ellipsizeMode="tail">
            {titleItem.ProductTitle}
          </Text>
        </View>
      </View>
    </Pressable>
  );
};

const styles = StyleSheet.create({
  card: {
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.08)',
    borderRadius: 20,
    margin: 10,
    overflow: 'hidden',
    backgroundColor: '#121812',
  },
  loadingIndicator: {
    // Stretched over the image area (150 tall, full card width) so
    // the spinner sits in the middle of the picture instead of the
    // card's top-left corner.
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    height: 150,
    alignItems: 'center',
    justifyContent: 'center',
    zIndex: 1,
  },
  image: {
    width: '100%',
    height: 150,
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
  },
  descriptionContainer: {
    paddingHorizontal: 14,
    paddingVertical: 12,
  },
  description: {
    fontSize: 15,
    lineHeight: 19,
    fontWeight: '700',
    color: '#f2f7f2',
  },
  badge: {
    position: 'absolute',
    top: 10,
    left: 10,
    zIndex: 2,
    backgroundColor: 'rgba(0,0,0,0.45)',
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.25)',
    borderRadius: 999,
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  badgeOwned: {
    backgroundColor: 'rgba(40,40,40,0.55)',
  },
  badgeFree: {
    backgroundColor: 'rgba(15,108,189,0.55)',
  },
  badgeText: {
    color: '#eaffea',
    fontSize: 10,
    fontWeight: '800',
    letterSpacing: 0.6,
  },
});

// Memoised: the Cloud screen renders 100+ tiles, and without this every
// catalog progress update re-rendered every visible tile.
export default React.memo(TitleItem);
