import React from 'react';
import {StyleSheet, View} from 'react-native';
import {Card, Text, Button, useTheme} from 'react-native-paper';
import {useTranslation} from 'react-i18next';
import {SvgXml} from 'react-native-svg';
import icons from '../common/svg';
import {getSettings} from '../store/settingStore';

const ConsoleItem = (props: any) => {
  const {t} = useTranslation();
  // P4-10: the Standby colour is theme-aware instead of the old
  // hardcoded yellow, which was unreadable on a light background.
  const theme = useTheme();
  const settings = getSettings();

  const consoleItem = props.consoleItem;

  return (
    <Card style={styles.card}>
      <Card.Content style={styles.cardContent}>
        <View>
          <Text variant="titleLarge" style={styles.textCenter}>
            {consoleItem.name}
          </Text>
          <View style={styles.image}>
            <SvgXml xml={icons.ConsoleIcon} width={'100%'} height={80} />
          </View>
          <View>
            <Text variant="titleMedium" style={styles.textCenter}>
              {consoleItem.consoleType}
            </Text>
            {consoleItem.powerState === 'On' ? (
              <Text style={[styles.green, styles.textCenter]}>
                {t('Powered on')}
              </Text>
            ) : consoleItem.powerState === 'ConnectedStandby' ? (
              <Text
                style={[
                  styles.textCenter,
                  {color: theme.dark ? '#ffb900' : '#8a6200'},
                ]}>
                {t('Standby')}
              </Text>
            ) : consoleItem.powerState === 'Off' ? (
              <Text style={[styles.red, styles.textCenter]}>
                {t('Off')}
              </Text>
            ) : (
              <Text style={[styles.textCenter]}>{t('Unknown')}</Text>
            )}
          </View>
        </View>
        <View style={styles.footer}>
          {settings.power_on &&
          (consoleItem.powerState === 'ConnectedStandby' ||
            consoleItem.powerState === 'Off') ? (
            <Button
              mode="contained"
              style={styles.cta}
              contentStyle={styles.ctaContent}
              labelStyle={styles.ctaLabel}
              onPress={props.onPoweronStream}>
              {t('Power on and start stream')}
            </Button>
          ) : (
            <Button
              mode="contained"
              style={styles.cta}
              contentStyle={styles.ctaContent}
              labelStyle={styles.ctaLabel}
              onPress={props.onPress}>
              {t('Start stream')}
            </Button>
          )}
        </View>
      </Card.Content>
    </Card>
  );
};

const styles = StyleSheet.create({
  card: {
    borderRadius: 26,
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.08)',
    overflow: 'hidden',
  },
  cardContent: {
    padding: 20,
  },
  green: {
    color: '#16c60c',
    fontWeight: '800',
  },
  yellow: {
    color: '#ffb900',
  },
  red: {
    color: '#ff5c5c',
    fontWeight: '800',
  },
  image: {
    paddingVertical: 18,
    marginVertical: 12,
    borderRadius: 20,
    backgroundColor: '#151d16',
  },
  textCenter: {
    textAlign: 'left',
    marginBottom: 5,
    fontWeight: '800',
  },
  footer: {
    paddingTop: 14,
  },
  cta: {
    borderRadius: 15,
  },
  ctaContent: {
    minHeight: 48,
  },
  ctaLabel: {
    marginHorizontal: 0,
    fontWeight: '800',
    fontSize: 15,
  },
});

// P3-12: memoised — Home re-renders must not rebuild every console card.
export default React.memo(ConsoleItem);
