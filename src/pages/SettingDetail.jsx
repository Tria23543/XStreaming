import React from 'react';
import {
  StyleSheet,
  View,
  ScrollView,
  Platform,
  ToastAndroid,
  Alert,
} from 'react-native';
import {Button, RadioButton, Text, Divider, Snackbar} from 'react-native-paper';
import {useTranslation} from 'react-i18next';
import RNRestart from 'react-native-restart';
import Slider from '@react-native-community/slider';
import {useSelector} from 'react-redux';
import {getSettings, saveSettings} from '../store/settingStore';

import getBases from '../common/settings/bases';
import getDisplay from '../common/settings/display';
import getGamepad from '../common/settings/gamepad';
import getAudio from '../common/settings/audio';
import getXcloud from '../common/settings/xcloud';
import getXhome from '../common/settings/xhome';

function SettingDetailScreen({navigation, route}) {
  const {t} = useTranslation();

  const [current, setCurrent] = React.useState('');
  const [value, setValue] = React.useState('');
  const [value2, setValue2] = React.useState('');
  const [currentMetas, setCurrentMetas] = React.useState(null);
  // P4-14: true once the route id matched no meta — the page then
  // shows NoData + Back and Save stays disabled, instead of a blank
  // page whose Save silently writes an undefined key.
  const [metaMissing, setMetaMissing] = React.useState(false);
  const [settings, setSettings] = React.useState({});
  const [savedVisible, setSavedVisible] = React.useState(false);
  const saveTimer = React.useRef(null);
  const restartTimer = React.useRef(null);
  React.useEffect(() => {
    return () => {
      if (saveTimer.current) {
        clearTimeout(saveTimer.current);
      }
      if (restartTimer.current) {
        clearTimeout(restartTimer.current);
      }
    };
  }, []);

  const regions = React.useRef([]);
  const xgpuRegions = React.useRef([]);

  const streamingTokens = useSelector(state => state.streamingTokens);
  regions.current = streamingTokens.xHomeToken?.getRegions() || [];
  // Symmetric with the home regions above: the old guarded assignment
  // kept a signed-out account's regions in the ref forever.
  xgpuRegions.current = streamingTokens.xCloudToken?.getRegions() || [];

  React.useEffect(() => {
    const _settings = getSettings();
    // Do not log the full settings object.
    setSettings(_settings);

    if (route.params?.id) {
      const name = route.params.id;
      let currentVal = _settings[name];
      // P4-16: metas built at call time (current language).
      const settingsMeta = [
        ...getBases(),
        ...getDisplay(),
        ...getGamepad(),
        ...getAudio(),
        ...getXcloud(),
        ...getXhome(),
      ];
      let metas = {};
      settingsMeta.forEach(item => {
        if (item.name === name) {
          metas = item;
        }
      });

      if (name === 'xhome_bitrate_mode') {
        setValue2(_settings.xhome_bitrate);
      }
      if (name === 'xcloud_bitrate_mode') {
        setValue2(_settings.xcloud_bitrate);
      }
      if (name === 'audio_bitrate_mode') {
        setValue2(_settings.audio_bitrate);
      }

      if (name === 'signaling_home' || name === 'signaling_cloud') {
        const rs =
          name === 'signaling_home' ? regions.current : xgpuRegions.current;
        const savedVal = _settings[name];
        if (savedVal && rs.some(region => region.name === savedVal)) {
          // The user's saved choice wins over the token's current default.
          currentVal = savedVal;
        } else {
          // The saved choice is unusable (Microsoft renamed or
          // removed that region) or absent: fall back to the token's
          // default region, or to nothing selected — never keep the
          // stale name, which the radio group cannot show and Save
          // would silently re-apply to the live token.
          currentVal = '';
          rs.forEach(region => {
            if (region.isDefault) {
              currentVal = region.name;
            }
          });
        }
      }

      setValue(currentVal);
      setCurrent(name);
      setCurrentMetas(metas);
      setMetaMissing(!metas || !metas.name);
      navigation.setOptions({
        title: metas.title || '',
      });
    }
  }, [navigation, route.params?.id]);

  // The page can mount before the streaming tokens exist (Settings
  // is reachable without a completed sign-in): the mount effect then
  // had no regions to derive the signal-server selection from and
  // left the value empty. When the tokens arrive later, derive the
  // same selection the mount effect would have made — unless the
  // user has already picked one.
  React.useEffect(() => {
    if (current !== 'signaling_home' && current !== 'signaling_cloud') {
      return;
    }
    if (value) {
      return;
    }
    const rs =
      current === 'signaling_home' ? regions.current : xgpuRegions.current;
    const savedVal = settings[current];
    if (savedVal && rs.some(region => region.name === savedVal)) {
      setValue(savedVal);
      return;
    }
    rs.forEach(region => {
      if (region.isDefault) {
        setValue(region.name);
      }
    });
  }, [streamingTokens, current, value, settings]);

  // Returns true only when something was actually persisted, so the
  // caller can avoid claiming "Saved" for a save the guard below
  // silently skipped. Builds a new settings object instead of
  // mutating state in place.
  const handleSaveSettings = (extra = null) => {
    if (current === 'signaling_home' || current === 'signaling_cloud') {
      const rs =
        current === 'signaling_home' ? regions.current : xgpuRegions.current;
      // Nothing selected while regions ARE on screen (none carries
      // the default flag and no valid choice is stored): there is
      // no save to make, but the caller's "no servers available"
      // alert would be false — servers are right there. Return a
      // distinct sentinel so the caller can ask for a selection
      // instead. This also covers the stale-stored-value case: never
      // overwrite a saved signal-server choice with an empty value.
      if (!value && rs && rs.length > 0) {
        return 'noselection';
      }
      // Never overwrite a saved signal-server choice with an empty
      // value (can happen if the page mounted before the tokens
      // existed and no region ended up selected).
      if (!value && settings[current]) {
        return false;
      }
      // Nothing is selected because there is nothing TO select (the
      // page was opened before sign-in, so no regions exist): there
      // is no save to make, and claiming "Saved" would be false.
      // This must fire on a fresh install too, where the stored
      // value is the default '' and the check above cannot.
      if (!value && (!rs || rs.length === 0)) {
        return false;
      }
    }
    const next = {...settings, [current]: value, ...(extra || {})};
    setSettings(next);
    saveSettings(next);
    return true;
  };

  const handleSave = () => {
    if (current === 'locale' || current === 'force_region_ip') {
      // These take effect through a restart; save once and stop here so
      // the save/navigation below does not also run.
      handleSaveSettings();
      restart();
      return;
    }
    let extra = null;
    if (current === 'xhome_bitrate_mode') {
      extra = {xhome_bitrate_mode: value, xhome_bitrate: value2};
    } else if (current === 'xcloud_bitrate_mode') {
      extra = {xcloud_bitrate_mode: value, xcloud_bitrate: value2};
    } else if (current === 'audio_bitrate_mode') {
      extra = {audio_bitrate_mode: value, audio_bitrate: value2};
    } else if (currentMetas?.name === 'signaling_home') {
      // Persist the choice in settings (handleSaveSettings below) and
      // apply it to the live token so it takes effect immediately —
      // but only if the region still exists in the token's list: a
      // stale name (region renamed/removed by Microsoft) must not be
      // re-applied.
      if (value && regions.current.some(region => region.name === value)) {
        streamingTokens.xHomeToken &&
          streamingTokens.xHomeToken.setDefaultRegion(value);
      }
    } else if (currentMetas?.name === 'signaling_cloud') {
      if (
        value &&
        xgpuRegions.current.some(region => region.name === value)
      ) {
        streamingTokens.xCloudToken &&
          streamingTokens.xCloudToken.setDefaultRegion(value);
      }
    }
    const saved = handleSaveSettings(extra);
    if (saved === 'noselection') {
      // Servers are listed but none is selected: ask for a selection
      // instead of claiming there are no servers.
      Alert.alert(t('Error'), t('Please select a server first, then save.'));
      return;
    }
    if (!saved) {
      // The empty signal-server guard skipped the save: say so and
      // stay on the page instead of showing "Saved" and leaving.
      Alert.alert(
        t('Error'),
        t('No servers available yet. Please log in first, then reopen this page.'),
      );
      return;
    }
    if (Platform.OS === 'android') {
      ToastAndroid.show(t('Saved'), ToastAndroid.SHORT);
      navigation.goBack();
    } else {
      // iOS has no ToastAndroid; show a brief confirmation, then go back.
      // The timer is tracked so leaving the page first (or saving twice)
      // cannot pop an extra screen afterwards.
      setSavedVisible(true);
      if (saveTimer.current) {
        clearTimeout(saveTimer.current);
      }
      saveTimer.current = setTimeout(() => {
        navigation.goBack();
      }, 700);
    }
  };

  const restart = () => {
    // Tracked and cleared on unmount, like the save timer above —
    // and cleared before re-arming, also like the save timer: two
    // Save taps in quick succession must not leave two live timers
    // calling restart() twice.
    if (restartTimer.current) {
      clearTimeout(restartTimer.current);
    }
    restartTimer.current = setTimeout(() => {
      RNRestart.restart();
    }, 500);
  };

  const renderOptions = () => {
    if (!currentMetas) {
      return null;
    }
    if (
      currentMetas.name === 'xhome_bitrate_mode' ||
      currentMetas.name === 'xcloud_bitrate_mode' ||
      currentMetas.name === 'audio_bitrate_mode'
    ) {
      return (
        <>
          <RadioButton.Group onValueChange={val => setValue(val)} value={value}>
            {currentMetas.data.map((item, idx) => {
              return (
                <RadioButton.Item
                  key={idx}
                  label={item.text}
                  value={item.value}
                />
              );
            })}
          </RadioButton.Group>
          {value === 'custom' && (
            <>
              <Text style={styles.sliderTitle}>
                {t('Current')}: {value2} Mbps
              </Text>
              <Slider
                style={styles.slider}
                value={value2}
                minimumValue={1}
                maximumValue={50}
                step={1}
                lowerLimit={1}
                onValueChange={val => {
                  setValue2(val);
                }}
                minimumTrackTintColor="#16c60c"
                maximumTrackTintColor="grey"
              />
            </>
          )}
        </>
      );
    }
    if (
      currentMetas.name === 'signaling_home' ||
      currentMetas.name === 'signaling_cloud'
    ) {
      const servers =
        currentMetas.name === 'signaling_home'
          ? regions.current
          : xgpuRegions.current;
      if (!servers || servers.length === 0) {
        return (
          <View style={styles.tips}>
            <Text>
              {t(
                'No servers available yet. Please log in first, then reopen this page.',
              )}
            </Text>
          </View>
        );
      }
      return (
        <RadioButton.Group onValueChange={val => setValue(val)} value={value}>
          {servers.map((item, idx) => {
            return (
              <RadioButton.Item key={idx} label={item.name} value={item.name} />
            );
          })}
        </RadioButton.Group>
      );
    }
    if (currentMetas.type === 'radio') {
      return (
        <RadioButton.Group onValueChange={val => setValue(val)} value={value}>
          {currentMetas.data.map((item, idx) => {
              return (
                <RadioButton.Item
                  key={idx}
                  label={item.text}
                  value={item.value}
                />
              );
            })}
        </RadioButton.Group>
      );
    } else if (currentMetas.type === 'slider') {
      return (
        <>
          <Text style={styles.sliderTitle}>
            {t('Current')}: {value}
          </Text>
          <Slider
            style={styles.slider}
            value={value}
            minimumValue={currentMetas.min}
            maximumValue={currentMetas.max}
            step={currentMetas.step}
            onValueChange={val => {
              setValue(parseFloat(val.toFixed(2)));
            }}
            lowerLimit={currentMetas.min}
            minimumTrackTintColor="#16c60c"
            maximumTrackTintColor="grey"
          />
        </>
      );
    } else {
      return null;
    }
  };

  if (metaMissing) {
    return (
      <View style={styles.container}>
        <View style={styles.tips}>
          <Text>{t('NoData')}</Text>
        </View>
        <View style={styles.buttonWrap}>
          <Button
            mode="outlined"
            style={styles.button}
            onPress={() => navigation.goBack()}>
            {t('Back')}
          </Button>
        </View>
      </View>
    );
  }

  return (
    <View style={styles.container}>
      <ScrollView style={styles.scrollView}>
        <View style={styles.tips}>
          <Text>{currentMetas && currentMetas.description}</Text>
        </View>

        {currentMetas && currentMetas.tips && (
          <View style={styles.tips}>
            <Text>
              {t('Tips')}: {currentMetas && currentMetas.tips}
            </Text>
          </View>
        )}

        <Divider />

        {renderOptions()}
      </ScrollView>

      <View style={styles.buttonWrap}>
        <Button
          mode="contained"
          style={styles.button}
          disabled={!currentMetas || !currentMetas.name}
          onPress={handleSave}>
          {t('Save')}
        </Button>
        <Button
          mode="outlined"
          style={styles.button}
          onPress={() => navigation.goBack()}>
          {t('Back')}
        </Button>
      </View>

      <Snackbar
        visible={savedVisible}
        onDismiss={() => setSavedVisible(false)}
        duration={700}>
        {t('Saved')}
      </Snackbar>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  tips: {
    paddingHorizontal: 20,
    paddingVertical: 14,
    color: '#9db3a1',
    lineHeight: 21,
  },
  scrollView: {
    marginBottom: 120,
  },
  sliderTitle: {
    padding: 10,
  },
  slider: {
    width: '100%',
    height: 40,
  },
  buttonWrap: {
    position: 'absolute',
    left: 0,
    width: '100%',
    bottom: 20,
    paddingLeft: 10,
    paddingRight: 10,
  },
  button: {
    marginTop: 10,
    borderRadius: 15,
  },
});

export default SettingDetailScreen;
