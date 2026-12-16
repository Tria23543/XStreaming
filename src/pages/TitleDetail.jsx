import React from 'react';
import {StyleSheet, View, ScrollView} from 'react-native';
import FastImage from 'react-native-fast-image';
import {Text, Button, HelperText} from 'react-native-paper';
import {useTranslation} from 'react-i18next';
import {debugFactory} from '../utils/debug';
import {getTitleBadge, isEntitled} from '../components/TitleItem';

const log = debugFactory('TitleDetailScreen');

function TitleDetail({navigation, route}) {
  const {t} = useTranslation();
  // Initialised FROM the route param: starting at null/false made
  // the full-screen spinner flash for the first frame(s) even when a
  // title was passed, and delayed the no-title error by a frame too.
  // The effect below still keeps both in sync when params change.
  const [titleItem, setTitleItem] = React.useState(
    () => route.params?.titleItem || null,
  );
  const [loadFailed, setLoadFailed] = React.useState(
    () => !route.params?.titleItem,
  );

  React.useEffect(() => {
    log.info('TitleDetail titleItem:', route.params?.titleItem);
    if (route.params?.titleItem) {
      setTitleItem(route.params.titleItem);
      setLoadFailed(false);
    } else {
      // Reached without a title (should not happen from the library):
      // show an error with a way back instead of spinning forever.
      // Clear any previously shown title too, or the error view —
      // gated on there being no title — could never appear.
      setTitleItem(null);
      setLoadFailed(true);
    }
    navigation.setOptions({
      // The ?. must cover titleItem too: params present without a
      // titleItem used to throw here.
      title: route.params?.titleItem?.ProductTitle || '',
    });
  }, [route.params?.titleItem, navigation]);

  const handleStartGame = () => {
    log.info('HandleStartCloudGame titleId:', titleItem.XCloudTitleId);
    navigation.navigate({
      name: 'Stream',
      params: {
        sessionId: titleItem.titleId || titleItem.XCloudTitleId,
        // Stream reads the settings itself; the settings param that
        // used to be passed here was never read.
        streamType: 'cloud',
      },
    });
  };

  let isByorg = false;
  if (
    titleItem &&
    !titleItem.XCloudTitleId &&
    titleItem.details &&
    titleItem.details.programs
  ) {
    if (
      Array.isArray(titleItem.details.programs) &&
      titleItem.details.programs.indexOf('BYOG') > -1
    ) {
      isByorg = true;
    }
  }

  const badge = getTitleBadge(titleItem);

  return (
    <View style={styles.container}>
      {/* No loading spinner: titleItem and loadFailed are initialised
          as complementary values and the effect only ever sets them
          as complementary pairs, so a "neither" state cannot occur —
          the title or the error renders on the first frame. */}

      {!titleItem && loadFailed && (
        <View style={styles.errorWrap}>
          <Text variant="titleMedium" style={styles.errorText}>
            {t('NoData')}
          </Text>
          <Button mode="contained" onPress={() => navigation.goBack()}>
            {t('Back')}
          </Button>
        </View>
      )}

      {titleItem && (
        <>
          <ScrollView style={styles.scrollView}>
            {titleItem.Image_Poster && titleItem.Image_Poster.URL ? (
              <FastImage
                source={{
                  uri: 'https:' + titleItem.Image_Poster.URL,
                  cache: FastImage.cacheControl.immutable,
                }}
                resizeMode={FastImage.resizeMode.cover}
                style={styles.image}
              />
            ) : (
              <View style={styles.image} />
            )}
            <View style={styles.textWrap}>
              <Text variant="titleLarge" style={styles.productTitle}>
                {titleItem.ProductTitle}
              </Text>
              <Text variant="titleMedium">{titleItem.PublisherName}</Text>
              {badge === 'GP' && (
                <Text variant="titleMedium" style={styles.gpText}>
                  {t('Included in your subscription')}
                </Text>
              )}
              {badge === 'OWNED' && (
                <Text variant="titleMedium" style={styles.gpText}>
                  {t('Stream your own game')}
                </Text>
              )}
              {badge === 'FREE' && (
                <Text variant="titleMedium" style={styles.gpText}>
                  {t('Free to play')}
                </Text>
              )}
              {badge === null && (
                <Text variant="titleMedium" style={styles.gpText}>
                  {t('Needs to be purchased')}
                </Text>
              )}
            </View>

            <View style={styles.tagsWrap}>
              {isByorg && (
                <HelperText type="info" visible={true}>
                  {t('byorg')}
                </HelperText>
              )}
              {(titleItem.Categories || []).map(item => {
                // P4-15: localise genre tags; i18next returns the key
                // itself when untranslated, so fall back to the raw
                // category string in that case.
                const key = 'genre:' + item;
                const translated = t(key);
                return (
                  <View style={styles.tagContainer} key={item}>
                    <Text variant="titleSmall">
                      {translated === key ? item : translated}
                    </Text>
                  </View>
                );
              })}
            </View>
          </ScrollView>

          <View style={styles.buttonWrap}>
            {isEntitled(titleItem) ? (
              <Button
                mode="contained"
                style={styles.button}
                onPress={handleStartGame}>
                &nbsp;{t('Start game')} &nbsp;
              </Button>
            ) : (
              <Button mode="contained" style={styles.button} disabled={true}>
                {t('Needs to be purchased')}
              </Button>
            )}
            <Button
              mode="outlined"
              style={styles.button}
              onPress={() => navigation.goBack()}>
              {t('Back')}
            </Button>
          </View>
        </>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  errorWrap: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    padding: 20,
  },
  errorText: {
    marginBottom: 20,
    textAlign: 'center',
  },
  container: {
    flex: 1,
  },
  scrollView: {
    flex: 1,
    marginBottom: 120, // Adjust the marginBottom value to accommodate the button height
  },
  image: {
    width: '100%',
    height: 960 / 3,
    borderBottomLeftRadius: 26,
    borderBottomRightRadius: 26,
  },
  textWrap: {
    paddingHorizontal: 20,
    paddingTop: 18,
    paddingBottom: 6,
  },
  tagsWrap: {
    paddingHorizontal: 20,
    paddingVertical: 10,
    display: 'flex',
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
  },
  tagContainer: {
    borderColor: 'rgba(255,255,255,0.14)',
    borderWidth: 1,
    borderRadius: 999,
    backgroundColor: '#121812',
    paddingHorizontal: 12,
    paddingVertical: 7,
    marginRight: 8,
    marginBottom: 10,
  },
  productTitle: {
    marginBottom: 6,
    fontSize: 28,
    fontWeight: '800',
    lineHeight: 32,
  },
  gpText: {
    color: '#9bf00b',
    fontWeight: '800',
    marginTop: 8,
  },
  buttonWrap: {
    position: 'absolute',
    left: 0,
    width: '100%',
    bottom: 20,
    paddingLeft: 18,
    paddingRight: 18,
  },
  button: {
    marginTop: 10,
    borderRadius: 15,
  },
});

export default TitleDetail;
