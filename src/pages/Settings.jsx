import React from 'react';
import {StyleSheet, ScrollView, Alert, View} from 'react-native';
import {Text} from 'react-native-paper';
import Spinner from 'react-native-loading-spinner-overlay';
import SettingItem from '../components/SettingItem';
import PlanBanner from '../components/PlanBanner';
import {useSelector, useDispatch} from 'react-redux';
import RNRestart from 'react-native-restart';
import CookieManager from '@react-native-cookies/cookies';
import {useTranslation} from 'react-i18next';
import {clearCatalogCache} from '../store/catalogCache';
import {clearStartupData} from '../store/startupSnapshot';
import {clearPlanCache} from '../subscription/planCache';
import {debugFactory} from '../utils/debug';

import getBases from '../common/settings/bases';
import getDisplay from '../common/settings/display';
import getGamepad from '../common/settings/gamepad';
import getAudio from '../common/settings/audio';
import getXcloud from '../common/settings/xcloud';
import getXhome from '../common/settings/xhome';

import pkg from '../../package.json';
import {getSettings} from '../store/settingStore';

const log = debugFactory('SettingsScreen');

function SettingsScreen({navigation}) {
  const {t} = useTranslation();
  const authentication = useSelector(state => state.authentication);
  const profile = useSelector(state => state.profile);
  const webToken = useSelector(state => state.webToken);

  const [loading, setLoading] = React.useState(false);
  const dispatch = useDispatch();
  // P4-16: build the metas at render time so their t() strings use
  // the current language.
  const bases = getBases();
  const display = getDisplay();
  const gamepad = getGamepad();
  const audio = getAudio();
  const xcloud = getXcloud();
  const xhome = getXhome();
  // P4-08: each row shows its current selected option text.
  const currentSettings = getSettings();
  const valueFor = meta => {
    const current = currentSettings[meta.name];
    const match = (meta.data || []).find(item => item.value === current);
    if (match) {
      return match.text;
    }
    if (current === undefined || current === null || current === '') {
      return undefined;
    }
    return String(current);
  };
  // P1-03: a login exists when there is a web token OR a loaded
  // profile — Logout must render in exactly the broken states where
  // the profile fetch failed, not disappear with it.
  const hasLogin = !!(
    (webToken && (webToken.data || Object.keys(webToken).length > 0)) ||
    (profile && profile.GameDisplayName)
  );

  React.useEffect(() => {
    log.info('settings page show');
  }, [navigation]);

  const handleItemPress = async id => {
    if (id === 'logout') {
      Alert.alert(t('Warning'), t('Do you want to logout?'), [
        {
          text: t('Cancel'),
          style: 'cancel',
        },
        {
          text: t('Confirm'),
          style: 'default',
          onPress: () => {
            setLoading(true);
            // P1-04: clear the in-memory session too (redux slices +
            // the Authentication instance's Xal/token-store caches),
            // not just durable storage — the restart below stays as
            // belt-and-braces.
            try {
              authentication?.clearSession?.();
            } catch (e) {
              log.info('clearSession failed:', (e && e.message) || e);
            }
            dispatch({type: 'RESET_SESSION'});
            authentication?._tokenStore?.clear();
            // The catalog cache carries this account's entitlement
            // flags; a different account signing in next must not
            // inherit them.
            clearCatalogCache();
            // v6.3.27: the startup snapshot + session marker are
            // this account's last-known profile/consoles and its
            // stored-session attestation — they go with the rest
            // of the session's durable state, so the next account
            // never cold-starts into this one's data.
            clearStartupData();
            // The plan banner's cached result belongs to this
            // session too (keyed by account hash, but a re-login
            // should re-check rather than inherit it).
            clearPlanCache();
            CookieManager.clearAll().catch(() => {});
            setTimeout(() => {
              RNRestart.restart();
            }, 1000);
          },
        },
      ]);
    } else {
      navigation.navigate('SettingDetail', {
        id,
      });
    }
  };

  return (
    <View style={styles.container}>
      <Spinner
        visible={loading}
        textContent={t('Loading...')}
        color={'#107C10'}
        textStyle={styles.spinnerTextStyle}
      />

      <ScrollView>
        <PlanBanner webToken={webToken} />
        <View>
          <View style={styles.contentTitle}>
            <Text variant="titleLarge" style={styles.titleText}>
              {t('BasesSettings')}
            </Text>
          </View>

          {bases.map((meta, idx) => {
            return (
              <SettingItem
                key={meta.name || idx}
                title={meta.title}
                description={meta.description}
                value={valueFor(meta)}
                onPress={() => handleItemPress(meta.name)}
              />
            );
          })}
        </View>

        <View>
          <View style={styles.contentTitle}>
            <Text variant="titleLarge" style={styles.titleText}>
              {t('DisplaySettings')}
            </Text>
          </View>

          {display.map((meta, idx) => {
            return (
              <SettingItem
                key={meta.name || idx}
                title={meta.title}
                description={meta.description}
                value={valueFor(meta)}
                onPress={() => handleItemPress(meta.name)}
              />
            );
          })}

          <SettingItem
            title={t('Picture settings')}
            description={t(
              'Adjust sharpness, saturation, contrast and brightness',
            )}
            onPress={() => {
              navigation.navigate('Display');
            }}
          />
        </View>

        <View>
          <View style={styles.contentTitle}>
            <Text variant="titleLarge" style={styles.titleText}>
              {t('GamepadSettings')}
            </Text>
          </View>

          {gamepad.map((meta, idx) => {
            return (
              <SettingItem
                key={meta.name || idx}
                title={meta.title}
                description={meta.description}
                value={valueFor(meta)}
                onPress={() => handleItemPress(meta.name)}
              />
            );
          })}

          <SettingItem
            title={t('Customize virtual buttons')}
            description={t('Customize buttons of virtual gamepad')}
            onPress={() => {
              navigation.navigate('VirtualGamepadSettings');
            }}
          />
        </View>

        <View>
          <View style={styles.contentTitle}>
            <Text variant="titleLarge" style={styles.titleText}>
              {t('AudioSettings')}
            </Text>
          </View>

          {audio.map((meta, idx) => {
            return (
              <SettingItem
                key={meta.name || idx}
                title={meta.title}
                description={meta.description}
                value={valueFor(meta)}
                onPress={() => handleItemPress(meta.name)}
              />
            );
          })}
        </View>

        <View>
          <View style={styles.contentTitle}>
            <Text variant="titleLarge" style={styles.titleText}>
              {t('XcloudSettings')}
            </Text>
          </View>

          {xcloud.map((meta, idx) => {
            return (
              <SettingItem
                key={meta.name || idx}
                title={meta.title}
                description={meta.description}
                value={valueFor(meta)}
                onPress={() => handleItemPress(meta.name)}
              />
            );
          })}
        </View>

        <View>
          <View style={styles.contentTitle}>
            <Text variant="titleLarge" style={styles.titleText}>
              {t('XchomeSettings')}
            </Text>
          </View>

          {xhome.map((meta, idx) => {
            return (
              <SettingItem
                key={meta.name || idx}
                title={meta.title}
                description={meta.description}
                value={valueFor(meta)}
                onPress={() => handleItemPress(meta.name)}
              />
            );
          })}
        </View>

        <View>
          <View style={styles.contentTitle}>
            <Text variant="titleLarge" style={styles.titleText}>
              {t('Others')}
            </Text>
          </View>

          <SettingItem
            title={t('About')}
            description={`${t('About XStreaming')}\nv${pkg.version}`}
            onPress={() => navigation.navigate('About')}
          />

          <SettingItem
            title={t('Feedback')}
            description={t('Community and support the author')}
            onPress={() => navigation.navigate('Feedback')}
          />

          {hasLogin ? (
            <SettingItem
              title={t('Logout')}
              description={
                profile && profile.GameDisplayName
                  ? `${t('Current user')}: ${profile.GameDisplayName}`
                  : t('Logout')
              }
              onPress={() => handleItemPress('logout')}
            />
          ) : null}
        </View>
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  spinnerTextStyle: {
    color: '#FFF',
  },
  contentTitle: {
    padding: 15,
    paddingBottom: 0,
  },
  titleText: {
    color: '#107C10',
  },
});

export default SettingsScreen;
