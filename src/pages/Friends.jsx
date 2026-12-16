import React from 'react';
import {StyleSheet, View, ScrollView, RefreshControl, FlatList} from 'react-native';
import {Card, Text, Avatar, Button} from 'react-native-paper';
import Spinner from 'react-native-loading-spinner-overlay';
import Empty from '../components/Empty';
import {debugFactory} from '../utils/debug';
import {useTranslation} from 'react-i18next';
import {useSelector} from 'react-redux';
import {useIsFocused} from '@react-navigation/native';
import WebApi from '../web';

const log = debugFactory('FriendsScreen');

function FriendsScreen({navigation}) {
  const {t} = useTranslation();

  const [loading, setLoading] = React.useState(false);
  const [refreshing, setRefreshing] = React.useState(false);
  const [friends, setFriends] = React.useState([]);
  // P4-05: a fetch failure is NOT the genuine empty state — it gets
  // its own error view with a Retry button.
  const [fetchError, setFetchError] = React.useState(false);

  const webToken = useSelector(state => state.webToken);
  const isFocused = useIsFocused();

  // Shared with onRefresh below: the pull-to-refresh fetch needs the
  // same unmount guard as the effect's fetches.
  const mountedRef = React.useRef(true);
  // Whether the polling effect below has ever activated: its first
  // activation coincides with the mount fetch, so only later
  // activations fetch immediately.
  const pollActivatedRef = React.useRef(false);
  const lastFetchAtRef = React.useRef(0);

  React.useEffect(() => {
    // Guard the async completions: a fetch that resolves after
    // unmount must not set state on a dead screen.
    let cancelled = false;
    mountedRef.current = true;
    setLoading(true);
    lastFetchAtRef.current = Date.now();
    const webApi = new WebApi(webToken);
    webApi
      .getFriends()
      .then(data => {
        if (!cancelled) {
          setFriends(data);
          setFetchError(false);
        }
      })
      .catch(e => {
        log.error('GetFriends error:', e?.message || e);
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
      mountedRef.current = false;
    };
  }, [webToken]);

  // Poll for presence updates only while this screen is visible:
  // the screen stays mounted under pushed screens, and polling
  // there burns battery and network on a list nobody is looking at.
  React.useEffect(() => {
    if (!isFocused || !webToken) {
      return;
    }
    const webApi = new WebApi(webToken);
    const poll = () => {
      lastFetchAtRef.current = Date.now();
      webApi
        .getFriends()
        .then(data => {
          if (mountedRef.current) {
            setFriends(data);
          }
        })
        .catch(e => {
          log.error('GetFriends polling error:', e?.message || e);
        });
    };
    // Refresh immediately when the user RETURNS to this screen:
    // without it, presence can stay up to 30s stale after coming
    // back, because the interval's first tick is a full period away
    // and the mount fetch does not re-run on focus. The skip for a
    // just-fetched activation is judged by the last fetch's AGE,
    // not by token identity: a token change in the same commit is
    // covered by the mount effect's fetch (fresh stamp, skip), but
    // a token that changed while the screen was unfocused — where
    // this effect early-returns before any identity stamp could
    // update — leaves data as old as the unfocused gap, and the
    // return must poll. The very first activation is also skipped:
    // the mount effect just fetched.
    if (
      pollActivatedRef.current &&
      Date.now() - lastFetchAtRef.current > 5000
    ) {
      poll();
    }
    pollActivatedRef.current = true;
    const id = setInterval(poll, 30 * 1000);
    return () => clearInterval(id);
  }, [webToken, isFocused]);

  const drawPresence = userinfo => {
    for (const app in userinfo.presenceDetails) {
      // A presence entry can be null (a title with no presence): the
      // old dereference threw and blanked the whole friends list.
      const detail = userinfo.presenceDetails[app];
      if (detail && detail.IsGame && detail.IsPrimary) {
        return detail.PresenceText;
      }
    }

    return userinfo.presenceText;
  };

  const onRefresh = React.useCallback(async () => {
    setRefreshing(true);
    try {
      const webApi = new WebApi(webToken);
      const _friends = await webApi.getFriends();
      if (mountedRef.current) {
        setFriends(_friends);
      }
      if (mountedRef.current) {
        setFetchError(false);
      }
    } catch (e) {
      log.error('GetFriends refresh error:', e?.message || e);
      if (mountedRef.current) {
        setFetchError(true);
      }
    } finally {
      if (mountedRef.current) {
        setRefreshing(false);
      }
    }
  }, [webToken]);

  // P3-08: virtualised list — the old ScrollView+map mounted every
  // friend card at once. Row height is fixed by the card layout
  // (64dp avatar + padding + card margin), so getItemLayout is exact
  // enough for the window math.
  const renderFriend = React.useCallback(
    ({item: userinfo}) => {
      return (
        <Card style={styles.card}>
          <Card.Content style={styles.listItem}>
            <Avatar.Image
              style={styles.avatar}
              size={64}
              source={
                userinfo.displayPicRaw
                  ? {uri: userinfo.displayPicRaw}
                  : undefined
              }
            />
            <View>
              <View style={styles.title}>
                <Text style={styles.text} variant="titleMedium">
                  {userinfo.modernGamertag}
                </Text>
                {userinfo.modernGamertagSuffix && (
                  <Text
                    style={[styles.text, styles.suffix]}
                    variant="titleSmall">
                    #{userinfo.modernGamertagSuffix}
                  </Text>
                )}
              </View>
              <View style={styles.title}>
                <Text style={styles.text} variant="labelSmall">
                  {userinfo.displayName}
                </Text>
                {userinfo.realName && (
                  <Text
                    style={[styles.text, styles.realName]}
                    variant="labelSmall">
                    ({userinfo.realName})
                  </Text>
                )}
              </View>
              <View>
                <Text style={styles.text} variant="labelSmall">
                  {drawPresence(userinfo)}
                </Text>
              </View>
            </View>
          </Card.Content>
        </Card>
      );
    },
    // drawPresence is a plain closure over no state; styles are static.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  return (
    <View style={styles.container}>
      <Spinner
        visible={loading}
        color={'#16c60c'}
        textContent={t('Loading...')}
        textStyle={styles.spinnerTextStyle}
      />

      {!loading && !friends.length && !fetchError && (
        <ScrollView
          contentContainerStyle={{flexGrow: 1}}
          refreshControl={
            <RefreshControl refreshing={refreshing} onRefresh={onRefresh} />
          }>
          <Empty />
        </ScrollView>
      )}

      {!loading && !friends.length && fetchError && (
        <ScrollView
          contentContainerStyle={{flexGrow: 1}}
          refreshControl={
            <RefreshControl refreshing={refreshing} onRefresh={onRefresh} />
          }>
          <Empty />
          <Text style={styles.errorText}>
            {t('Failed to load. Please check your connection and try again.')}
          </Text>
          <Button mode="contained" onPress={onRefresh}>
            {t('Retry')}
          </Button>
        </ScrollView>
      )}

      {friends.length > 0 && (
        <FlatList
          data={friends}
          keyExtractor={(userinfo, idx) => userinfo.xuid || String(idx)}
          renderItem={renderFriend}
          initialNumToRender={10}
          maxToRenderPerBatch={10}
          windowSize={5}
          getItemLayout={(data, index) => ({
            length: 110,
            offset: 110 * index,
            index,
          })}
          refreshControl={
            <RefreshControl refreshing={refreshing} onRefresh={onRefresh} />
          }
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
    flexDirection: 'row',
    alignItems: 'center',
    padding: 16,
    marginBottom: 10,
    borderRadius: 20,
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.08)',
    backgroundColor: '#121812',
  },
  avatar: {
    marginRight: 10,
  },
  title: {
    flexDirection: 'row',
  },
  text: {
    fontWeight: 'bold',
    marginBottom: 2,
  },
  suffix: {
    marginTop: 3,
    marginLeft: 5,
  },
  realName: {
    marginLeft: 5,
  },
  errorText: {
    textAlign: 'center',
    marginTop: 12,
    marginBottom: 12,
  },
});

export default FriendsScreen;
