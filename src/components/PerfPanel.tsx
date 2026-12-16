import React from 'react';
import {StyleSheet, View, NativeModules} from 'react-native';
import {Text} from 'react-native-paper';
import {useTranslation} from 'react-i18next';
import {getSettings} from '../store/settingStore';

const {BatteryModule} = NativeModules;

type Props = {
  performance: any;
  // P3-16: whether the overlay is actually on screen. The battery
  // poll only runs while visible — a hidden panel must not keep a
  // 2-minute interval (and its state updates) alive.
  visible?: boolean;
};

const PerfPanel: React.FC<Props> = ({performance = {}, visible = true}) => {
  const {t} = useTranslation();
  const settings = getSettings();
  const [battery, setBattery] = React.useState(-1);
  const batteryInterval = React.useRef<any>(null);

  const isHorizon = settings.performance_style;

  React.useEffect(() => {
    // P3-16: no polling at all while the panel is not visible.
    if (!visible) {
      return;
    }
    let mounted = true;
    const getBattery = () => {
      if (!BatteryModule?.getBatteryLevel) {
        return;
      }
      BatteryModule.getBatteryLevel()
        .then((level: any) => {
          // The promise can resolve after unmount; setting state then
          // is a no-op warning in React 18 — guard it properly.
          if (!mounted) {
            return;
          }
          const num = Number(level);
          if (level !== null && level !== undefined && !isNaN(num)) {
            setBattery(num);
          } else {
            setBattery(-1);
          }
        })
        .catch((e: any) => {
          console.log(e);
        });
    };
    getBattery();

    // Catch battery every 2 mins
    batteryInterval.current = setInterval(getBattery, 2 * 60 * 1000);

    return () => {
      mounted = false;
      batteryInterval.current && clearInterval(batteryInterval.current);
    };
  }, [visible]);

  const renderBattery = (level: number) => {
    if (level < 0) {
      return '🔋: --';
    }
    if (level < 20) {
      return `🪫: ${Math.round(level)}%`;
    } else {
      return `🔋: ${Math.round(level)}%`;
    }
  };

  // Show real values (including a genuine 0); only missing data shows '--'.
  const showVal = (v: any) => {
    if (v === undefined || v === null || v === '') {
      return '--';
    }
    if (typeof v === 'number' && isNaN(v)) {
      return '--';
    }
    return v;
  };

  let resolutionText = '';
  if (performance.resolution) {
    resolutionText = performance.resolution;
    if (settings.resolution === 1081) {
      resolutionText = resolutionText + '(HQ)';
    }
  }

  return (
    <View style={isHorizon ? styles.containerH : styles.containerV}>
      <View style={isHorizon ? styles.wrapperH : styles.wrapperV}>
        <View>
          <Text style={styles.text}>
            {resolutionText || '--'} {isHorizon ? '| ' : ''}{' '}
          </Text>
        </View>
        <View>
          <Text style={styles.text}>
            {t('RTT')}: {showVal(performance.rtt)} {isHorizon ? '| ' : ''}
          </Text>
        </View>
        <View>
          <Text style={styles.text}>
            {t('FPS')}: {showVal(performance.fps)} {isHorizon ? '| ' : ''}
          </Text>
        </View>
        <View>
          <Text style={styles.text}>
            {t('FD')}: {showVal(performance.fl)} {isHorizon ? '| ' : ''}
          </Text>
        </View>
        <View>
          <Text style={styles.text}>
            {t('PL')}: {showVal(performance.pl)} {isHorizon ? '| ' : ''}
          </Text>
        </View>
        <View>
          <Text style={styles.text}>
            {t('Bitrate')}: {showVal(performance.br)} {isHorizon ? '| ' : ''}
          </Text>
        </View>
        <View>
          <Text style={styles.text}>
            {t('DT')}: {showVal(performance.decode)}
            {isHorizon ? ' | ' : ''}
          </Text>
        </View>
        <View>
          <Text style={styles.text}>{renderBattery(battery)}</Text>
        </View>
      </View>
    </View>
  );
};

const styles = StyleSheet.create({
  containerH: {
    flex: 1,
    justifyContent: 'flex-start',
    alignItems: 'center',
    position: 'absolute',
    top: 0,
    left: 0,
    width: '100%',
    zIndex: 5,
  },
  wrapperH: {
    backgroundColor: 'rgba(0, 0, 0, 0.42)',
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.22)',
    borderRadius: 999,
    paddingHorizontal: 12,
    paddingVertical: 7,
    marginTop: 8,
    flexDirection: 'row',
  },
  containerV: {
    flex: 1,
    justifyContent: 'flex-start',
    position: 'absolute',
    top: 0,
    left: 0,
    zIndex: 5,
    padding: 5,
  },
  wrapperV: {
    backgroundColor: 'rgba(0, 0, 0, 0.42)',
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.22)',
    borderRadius: 16,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  text: {
    fontSize: 12,
    fontWeight: '800',
    color: '#fff',
  },
});

// P3-16: memoised — Stream mirrors performance state at most
// every 500 ms (P3-10), and memo keeps any other Stream re-render
// from rebuilding this panel's stat blocks.
export default React.memo(PerfPanel);
