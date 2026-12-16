import React from 'react';
import {StyleSheet, View, ActivityIndicator} from 'react-native';
import FastImage from 'react-native-fast-image';
import {Text, Icon, ProgressBar} from 'react-native-paper';
import Ionicons from 'react-native-vector-icons/Ionicons';

type Props = {
  item: any;
};

const ArchivementItem: React.FC<Props> = ({item}) => {
  const [loading, setLoading] = React.useState(true);

  let progress = 0;
  if (item.progressState === 'Achieved') {
    progress = 1;
  } else if (
    item.progressState === 'InProgress' &&
    item.progression &&
    item.progression.requirements &&
    item.progression.requirements[0]
  ) {
    const current = Number(item.progression.requirements[0].current) || 0;
    const target = Number(item.progression.requirements[0].target) || 0;
    progress = target > 0 ? current / target : 0;
  }
  if (!isFinite(progress) || isNaN(progress)) {
    progress = 0;
  }
  progress = Math.min(Math.max(progress, 0), 1);

  const score = (item.rewards && item.rewards[0] && item.rewards[0].value) || 0;
  const imageUrl =
    (item.mediaAssets && item.mediaAssets[0] && item.mediaAssets[0].url) || '';

  // Reset the spinner when the instance is reused for a different
  // item: without this the previous item's loaded state leaks into
  // the new row and its (different) image gets no spinner. The same
  // reset TitleItem already had.
  React.useEffect(() => {
    setLoading(true);
  }, [imageUrl]);

  return (
    <View>
      <View style={styles.card}>
        {loading && imageUrl !== '' && (
          <ActivityIndicator
            style={styles.loadingIndicator}
            size="large"
            color="#16c60c"
          />
        )}
        {item.progressState !== 'Achieved' && (
          <View style={styles.maskLock}>
            <Ionicons name="lock-closed-outline" size={40} color={'#ffffff'} />
          </View>
        )}

        <FastImage
          source={{
            uri: imageUrl,
            // P3-08: disk-cached like the title tiles, instead of the
            // stock Image's unreliable cache.
            cache: FastImage.cacheControl.immutable,
          }}
          resizeMode={FastImage.resizeMode.cover}
          onLoad={() => setLoading(false)}
          onError={() => setLoading(false)}
          style={styles.image}
        />
        <View style={styles.descriptionContainer}>
          <Text style={styles.title} numberOfLines={2} ellipsizeMode="tail">
            {item.name}
          </Text>
          <Text
            style={styles.description}
            numberOfLines={2}
            ellipsizeMode="tail">
            {item.description}
          </Text>
        </View>
        <View style={styles.footer}>
          {score > 0 && (
            <View style={styles.score}>
              <Icon source="alpha-g-circle-outline" color={'#fff'} size={15} />
              <Text variant="labelSmall" style={{marginLeft: 5}}>
                {score}
              </Text>
            </View>
          )}
          <View>
            <Text variant="labelSmall">{Math.floor(progress * 100) + '%'}</Text>
          </View>
        </View>
        <View style={styles.progressBar}>
          <ProgressBar progress={progress} />
        </View>
      </View>
    </View>
  );
};

const styles = StyleSheet.create({
  card: {
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.08)',
    borderRadius: 20,
    overflow: 'hidden',
    backgroundColor: '#121812',
    margin: 10,
    position: 'relative',
  },
  maskLock: {
    borderRadius: 20,
    position: 'absolute',
    left: 0,
    right: 0,
    top: 0,
    bottom: 0,
    backgroundColor: 'rgba(0, 0, 0, 0.6)',
    zIndex: 9,
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  loadingIndicator: {
    // Stretched over the image area (150 tall, full card width) so
    // the spinner sits in the middle of the picture instead of the
    // card's top-left corner — the same fix TitleItem got.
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
    padding: 10,
  },
  title: {
    fontSize: 14,
    fontWeight: 'bold',
  },
  description: {
    fontSize: 12,
    marginTop: 8,
  },
  footer: {
    display: 'flex',
    justifyContent: 'space-between',
    flexDirection: 'row',
    paddingLeft: 10,
    paddingRight: 10,
  },
  score: {
    flexDirection: 'row',
  },
  progressBar: {
    paddingTop: 5,
    paddingBottom: 10,
    paddingLeft: 10,
    paddingRight: 10,
  },
});

// P3-08: memoised — list re-renders must not rebuild every row.
export default React.memo(ArchivementItem);
