import React from 'react';
import {StyleSheet, View, ScrollView} from 'react-native';
import {Button, Snackbar} from 'react-native-paper';
import {getSettings, saveSettings} from '../store/settingStore';
import {useTranslation} from 'react-i18next';
import Display from '../components/Display';

function DisplaySettings({navigation}) {
  const {t} = useTranslation();

  const [settings, setSettings] = React.useState({});
  const [options, setOptions] = React.useState({});
  // P4-12: Save/Reset confirmation, matching SettingDetail's pattern.
  const [savedVisible, setSavedVisible] = React.useState(false);

  React.useEffect(() => {
    const _settings = getSettings();
    setSettings(_settings);

    if (_settings.display_options) {
      setOptions(_settings.display_options);
    }
  }, [navigation]);

  const handleChange = _options => {
    setOptions(_options);
  };

  const handleSave = () => {
    // Persist what the user actually sees: with untouched sliders
    // `options` is still the initial {}, and a partially-filled object
    // (an older stored shape, or one key changed) must not drop the
    // other three values back to undefined either — merge whatever
    // exists over the defaults. Immutable update, like the other
    // settings pages.
    const effectiveOptions = {
      sharpness: 5,
      saturation: 100,
      contrast: 100,
      brightness: 100,
      ...options,
    };
    saveSettings({...settings, display_options: effectiveOptions});
    setSettings({...settings, display_options: effectiveOptions});
    // P4-12: confirm instead of silently going back.
    setSavedVisible(true);
  };

  const handleReset = () => {
    // P4-12: Reset persists immediately (it used to only move the
    // sliders, silently, and was lost unless Save was pressed after).
    const defaults = {
      sharpness: 5,
      saturation: 100,
      contrast: 100,
      brightness: 100,
    };
    setOptions(defaults);
    saveSettings({...settings, display_options: defaults});
    setSettings({...settings, display_options: defaults});
    setSavedVisible(true);
  };

  return (
    <View style={styles.container}>
      <ScrollView style={styles.displayWrap}>
        <Display options={options} onChange={handleChange} />
      </ScrollView>

      <View style={styles.buttonWrap}>
        <Button mode="contained" onPress={handleSave}>
          {t('Save')}
        </Button>
        <Button mode="outlined" style={styles.button} onPress={handleReset}>
          {t('Reset')}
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
        duration={1500}>
        {t('Saved')}
      </Snackbar>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  displayWrap: {
    paddingTop: 30,
    paddingLeft: 10,
    paddingRight: 10,
    marginBottom: 230,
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

export default DisplaySettings;
