import React from 'react';
import {StyleSheet, View, FlatList, RefreshControl} from 'react-native';
import {Card, Text, ProgressBar, Button} from 'react-native-paper';
import Spinner from 'react-native-loading-spinner-overlay';
import Empty from '../components/Empty';
import {debugFactory} from '../utils/debug';
import {useTranslation} from 'react-i18next';
import {useSelector} from 'react-redux';
import WebApi from '../web';

const log = debugFactory('AchivementScreen');

function AchivementScreen({navigation}) {
  const {t} = useTranslation();

  const [loading, setLoading] = React.useState(false);
  const [archivements, setArchivements] = React.useState([]);
  const [refreshing, setRefreshing] = React.useState(false);
  // P4-05: fetch failure gets its own error state + Retry, distinct
  // from the genuine NoData state.
  const [fetchError, setFetchError] = React.useState(false);
  const webToken = useSelector(state => state.webToken);

  React.useEffect(() => {
    let cancelled = false;
    setLoading(true);
    const webApi = new WebApi(webToken);
    webApi
      .getHistoryAchivements()
      .then(data => {
        if (!cancelled) {
          setArchivements(data);
          setFetchError(false);
        }
      })
      .catch(e => {
        log.error('GetHistoryAchivements error:', e?.message || e);
        if (!cancelled) {
          setFetchError(true);
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [webToken]);

  const formatTime = isoString => {
    if (!isoString) {
      return '';
    }
    // P6-04 residual: this was the app's only `moment` use (a
    // single 'YYYY-MM-DD HH:mm:ss' local-time format), so the
    // dependency is gone. Native Date + the local getters below
    // produce the identical string moment's .local().format(...)
    // did, with two parsing differences closed explicitly:
    //  - moment's ISO parser REJECTS overflow components (Feb 29
    //    in a non-leap year, month 13) where native Date silently
    //    rolls them into the next month/day — the component
    //    guard below rejects the same inputs (24:00:00 stays
    //    valid, as ISO and moment both allow it).
    //  - moment reads a date-only string as LOCAL midnight;
    //    native Date reads it as UTC midnight — so a date-only
    //    input is constructed locally below.
    // The API's timestamps are full instants, so neither case
    // occurs in practice; the guards keep the replacement exact
    // for every input anyway.
    const parts = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?/.exec(
      isoString,
    );
    let date;
    if (parts) {
      const year = Number(parts[1]);
      const month = Number(parts[2]);
      const day = Number(parts[3]);
      const hour = parts[4] ? Number(parts[4]) : 0;
      const minute = parts[5] ? Number(parts[5]) : 0;
      const second = parts[6] ? Number(parts[6]) : 0;
      const daysInMonth =
        month >= 1 && month <= 12
          ? new Date(Date.UTC(year, month, 0)).getUTCDate()
          : 0;
      if (
        month < 1 ||
        month > 12 ||
        day < 1 ||
        day > daysInMonth ||
        hour > 24 ||
        (hour === 24 && (minute !== 0 || second !== 0)) ||
        minute > 59 ||
        second > 59
      ) {
        return '';
      }
      date = parts[4]
        ? new Date(isoString)
        : new Date(year, month - 1, day);
    } else {
      date = new Date(isoString);
    }
    if (Number.isNaN(date.getTime())) {
      // An unparseable value used to render moment's literal
      // "Invalid date" on the card.
      return '';
    }
    const pad = n => String(n).padStart(2, '0');
    return (
      `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(
        date.getDate(),
      )} ` +
      `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(
        date.getSeconds(),
      )}`
    );
  };

  // P4-05: pull-to-refresh (this screen had no retry at all before).
  const onRefresh = React.useCallback(async () => {
    setRefreshing(true);
    try {
      const webApi = new WebApi(webToken);
      const data = await webApi.getHistoryAchivements();
      setArchivements(data);
      setFetchError(false);
    } catch (e) {
      log.error('GetHistoryAchivements refresh error:', e?.message || e);
      setFetchError(true);
    } finally {
      setRefreshing(false);
    }
  }, [webToken]);

  const scoreRatio = infos => {
    const max = Number(infos.maxGamerscore) || 0;
    const cur = Number(infos.currentGamerscore) || 0;
    if (max <= 0) {
      return 0;
    }
    return Math.min(Math.max(cur / max, 0), 1);
  };

  return (
    <View style={styles.container}>
      <Spinner
        visible={loading}
        color={'#16c60c'}
        textContent={t('Loading...')}
        textStyle={styles.spinnerTextStyle}
      />

      {!loading && !archivements.length && !fetchError && <Empty />}

      {!loading && !archivements.length && fetchError && (
        <View>
          <Empty />
          <Text style={styles.errorText}>
            {t('Failed to load. Please check your connection and try again.')}
          </Text>
          <Button mode="contained" onPress={onRefresh}>
            {t('Retry')}
          </Button>
        </View>
      )}

      {archivements.length > 0 && (
        <FlatList
          data={archivements}
          keyExtractor={(infos, idx) => String(infos.titleId || idx)}
          initialNumToRender={10}
          maxToRenderPerBatch={10}
          windowSize={5}
          getItemLayout={(data, index) => ({
            length: 124,
            offset: 124 * index,
            index,
          })}
          refreshControl={
            <RefreshControl refreshing={refreshing} onRefresh={onRefresh} />
          }
          renderItem={({item: infos}) => {
            return (
              <Card
                style={styles.card}
                onPress={() => {
                  navigation.navigate('AchievementDetail', {
                    name: infos.name,
                    titleId: infos.titleId,
                  });
                }}>
                <Card.Content style={styles.listItem}>
                  <View style={styles.title}>
                    <Text style={styles.text} variant="titleMedium">
                      {infos.name}
                    </Text>
                  </View>
                  <View style={styles.time}>
                    <Text style={styles.text} variant="titleSmall">
                      {formatTime(infos.lastUnlock)}
                    </Text>
                  </View>
                  <View style={styles.progressBar}>
                    <ProgressBar progress={scoreRatio(infos)} />
                  </View>
                  <View style={styles.footer}>
                    <View style={styles.score}>
                      <Text style={styles.text} variant="titleSmall">
                        {t('Score')}: {Number(infos.currentGamerscore) || 0}/
                        {Number(infos.maxGamerscore) || 0}
                      </Text>
                    </View>
                    <View style={styles.percent}>
                      <Text style={styles.text} variant="titleSmall">
                        {Math.floor(scoreRatio(infos) * 100) + '%'}
                      </Text>
                    </View>
                  </View>
                </Card.Content>
              </Card>
            );
          }}
        />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    padding: 16,
    flex: 1,
  },
  card: {
    marginBottom: 10,
  },
  spinnerTextStyle: {
    color: '#16c60c',
  },
  listItem: {
    flex: 1,
    borderRadius: 20,
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.08)',
    backgroundColor: '#121812',
    padding: 16,
  },
  title: {
    flexDirection: 'row',
  },
  time: {
    flexDirection: 'row',
    marginTop: 2,
  },
  text: {
    fontWeight: 'bold',
    marginBottom: 2,
  },
  progressBar: {
    marginTop: 15,
  },
  footer: {
    display: 'flex',
    justifyContent: 'space-between',
    flexDirection: 'row',
    marginTop: 10,
  },
  score: {
    flex: 1,
  },
  percent: {
    marginLeft: 10,
  },
  errorText: {
    textAlign: 'center',
    marginTop: 12,
    marginBottom: 12,
  },
});

export default AchivementScreen;
