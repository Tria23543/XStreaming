import React from 'react';
import {useColorScheme} from 'react-native';
import {
  PaperProvider,
  MD3DarkTheme,
  MD3LightTheme,
  adaptNavigationTheme,
} from 'react-native-paper';
import Ionicons from 'react-native-vector-icons/Ionicons';

import {createStackNavigator} from '@react-navigation/stack';
import {
  NavigationContainer,
  DarkTheme as NavigationDarkTheme,
  DefaultTheme as NavigationDefaultTheme,
} from '@react-navigation/native';
import {createBottomTabNavigator} from '@react-navigation/bottom-tabs';

import merge from 'deepmerge';
import {Provider} from 'react-redux';
import {useMMKVString} from 'react-native-mmkv';
import store from './store';
import {getSettings} from './store/settingStore';
import {storage} from './store/mmkv';

import customLightTheme from './theme/index';
import customDarkTheme from './theme/index.dark';

import HomeScreen from './pages/Home';
import HomeTabScreen from './pages/HomeTab';
import CloudScreen from './pages/Cloud';
import FriendsScreen from './pages/Friends';
import AchivementScreen from './pages/Achivements';
import AchivementDetailScreen from './pages/ArchivementDetail';
import LoginScreen from './pages/Login';
import StreamScreen from './pages/Stream';
import SettingsScreen from './pages/Settings';
import SettingDetailScreen from './pages/SettingDetail';
import TitleDetailScreen from './pages/TitleDetail';
import DisplaySettingsScreen from './pages/DisplaySettings';
import AboutScreen from './pages/About';
import FeedbackScreen from './pages/Feedback';
import VirtualGamepadSettingsScreen from './pages/VirtualGamepadSettings';
import CustomGamepadScreen from './pages/CustomGamepad';

import {useTranslation} from 'react-i18next';
import {useTheme} from 'react-native-paper';

import {SystemBars} from 'react-native-edge-to-edge';

import './i18n';

const Tab = createBottomTabNavigator();
const RootStack = createStackNavigator();

const {LightTheme, DarkTheme} = adaptNavigationTheme({
  reactNavigationLight: NavigationDefaultTheme,
  reactNavigationDark: NavigationDarkTheme,
});

const paperLightTheme = {
  ...MD3LightTheme,
  colors: customLightTheme.colors,
  // v6.3.32 restyle: rounder cards/buttons/sheets (mock radius).
  roundness: 5,
};

const paperDarkTheme = {
  ...MD3DarkTheme,
  colors: customDarkTheme.colors,
  roundness: 5,
};

// React Navigation 7: navigation themes now carry `fonts`
// ({regular, medium, bold, heavy}), which @react-navigation/native's
// Theme type requires. Paper's adaptNavigationTheme spreads the
// navigation theme through (so LightTheme/DarkTheme hold the v7 fonts
// at runtime), but its published types predate the field, so the
// deepmerge result is typed with Paper's MD3Typescale fonts only.
// Restore the navigation fonts explicitly from the v7 base themes —
// at runtime these are exactly the values the merge already produced
// for the navigation-consumed keys (the adapted themes only override
// colors), so behaviour is unchanged.
const CombinedDefaultTheme = {
  ...merge(paperLightTheme, LightTheme),
  fonts: NavigationDefaultTheme.fonts,
};
const CombinedDarkTheme = {
  ...merge(paperDarkTheme, DarkTheme),
  fonts: NavigationDarkTheme.fonts,
};

const TabIcon = (route: any, params: any) => {
  const {focused, color, size} = params;
  let iconName;
  if (route.name === 'HomeTab') {
    iconName = focused ? 'home' : 'home-outline';
  } else if (route.name === 'Home') {
    iconName = focused ? 'game-controller' : 'game-controller-outline';
  } else if (route.name === 'Settings') {
    iconName = focused ? 'settings' : 'settings-outline';
  } else if (route.name === 'Cloud') {
    iconName = 'logo-xbox';
  } else {
    iconName = 'ellipse-outline';
  }
  return <Ionicons name={iconName} size={size} color={color} />;
};

function HomeTabs() {
  const {t} = useTranslation();
  const theme = useTheme();

  return (
    <Tab.Navigator
      initialRouteName="HomeTab"
      screenOptions={({route}) => ({
        tabBarIcon: ({focused, color, size}) =>
          TabIcon(route, {focused, color, size}),
        // v6.3.32 restyle: floating pill nav from the mock. The bar
        // stays deep green-black in both themes, like the mock.
        tabBarActiveTintColor: '#dff5d8',
        tabBarInactiveTintColor: '#9db3a1',
        tabBarActiveBackgroundColor: 'rgba(22, 198, 12, 0.28)',
        tabBarStyle: {
          position: 'absolute',
          left: 12,
          right: 12,
          bottom: 12,
          height: 64,
          borderRadius: 20,
          backgroundColor: 'rgba(18, 24, 18, 0.92)',
          borderTopWidth: 0,
          borderWidth: 1,
          borderColor: 'rgba(255, 255, 255, 0.08)',
          paddingHorizontal: 6,
          paddingBottom: 6,
          paddingTop: 6,
          elevation: 8,
          shadowColor: '#000',
          shadowOpacity: 0.5,
          shadowRadius: 24,
          shadowOffset: {width: 0, height: 12},
        },
        tabBarItemStyle: {
          borderRadius: 15,
          marginHorizontal: 2,
        },
        tabBarLabelStyle: {
          fontSize: 11,
          fontWeight: '700',
        },
        headerStyle: {
          backgroundColor: theme.colors.background,
        },
        headerTintColor: theme.colors.onBackground,
        headerTitleStyle: {
          fontWeight: '800',
        },
        headerShadowVisible: false,
      })}>
      {/* v6.3.33: the mock's Home tab, first and the default
          landing. Its route is 'HomeTab' because 'Home' is the
          Consoles screen's long-standing route name — Stream's
          exit and Login's return nested-navigate to it by that
          name (the v6.3.25 nav-7 forms), so it must not move. */}
      <Tab.Screen
        name="HomeTab"
        component={HomeTabScreen}
        options={{
          headerShown: false,
          tabBarLabel: t('Home'),
          title: t('Home'),
        }}
      />
      <Tab.Screen
        name="Home"
        component={HomeScreen}
        options={{
          headerShown: false,
          tabBarLabel: t('Consoles'),
          title: t('Consoles'),
          // The Consoles screen owns the Authentication instance,
          // the splash hide and the startup snapshot: it must
          // mount at startup exactly as it did when it was the
          // first tab, even though Home now lands first. Its
          // sign-in check stays focus-gated; HomeTab asks the
          // shared instance to run it (the Cloud tab's pattern).
          lazy: false,
        }}
      />
      <Tab.Screen
        name="Cloud"
        component={CloudScreen}
        options={{
          headerShown: false,
          tabBarLabel: t('Xcloud'),
          title: t('Xcloud'),
        }}
      />
      <Tab.Screen
        name="Settings"
        component={SettingsScreen}
        options={{tabBarLabel: t('Settings'), title: t('Settings')}}
      />
    </Tab.Navigator>
  );
}

function App() {
  const {t} = useTranslation();
  const colorScheme = useColorScheme();
  // P3-09: subscribe ONLY to the dedicated theme key. saveSettings
  // writes 'user.theme' whenever the theme changes, so the app
  // re-renders (and the theme applies immediately) on a theme change
  // — but no longer on every settings save. One-time fallback: when
  // the key is absent (no save since this build), read the theme
  // from the full settings once.
  const [themeKey] = useMMKVString('user.theme', storage);
  const settings = {theme: themeKey !== undefined && themeKey !== null && themeKey !== '' ? themeKey : getSettings().theme};

  let paperTheme = paperDarkTheme;
  let navigationTheme = CombinedDarkTheme;
  let isDarkTheme = true;

  if (settings.theme === 'auto') {
    isDarkTheme = colorScheme === 'dark';
    paperTheme = isDarkTheme ? paperDarkTheme : paperLightTheme;
    navigationTheme = isDarkTheme ? CombinedDarkTheme : CombinedDefaultTheme;
  } else if (settings.theme === 'light') {
    isDarkTheme = false;
    paperTheme = paperLightTheme;
    navigationTheme = CombinedDefaultTheme;
  }

  return (
    <>
      <Provider store={store}>
        <PaperProvider theme={paperTheme}>
          <NavigationContainer theme={navigationTheme}>
            <RootStack.Navigator
              screenOptions={{
                headerStyle: {
                  backgroundColor: paperTheme.colors.background,
                },
                headerTintColor: paperTheme.colors.onBackground,
                headerTitleStyle: {fontWeight: '800'},
                headerShadowVisible: false,
              }}>
              <RootStack.Group>
                <RootStack.Screen
                  name="Main"
                  component={HomeTabs}
                  options={{headerShown: false}}
                />
                <RootStack.Screen
                  name="Login"
                  component={LoginScreen}
                  options={{title: t('Login')}}
                />
                <RootStack.Screen
                  name="Stream"
                  component={StreamScreen}
                  options={{headerShown: false}}
                />
                <RootStack.Screen
                  name="CustomGamepad"
                  component={CustomGamepadScreen}
                  options={{headerShown: false}}
                />
                <RootStack.Screen
                  name="VirtualGamepadSettings"
                  component={VirtualGamepadSettingsScreen}
                  options={{title: t('Custom')}}
                />
                <RootStack.Screen
                  name="Display"
                  component={DisplaySettingsScreen}
                  options={{title: t('Display')}}
                />
                <RootStack.Screen
                  name="Friends"
                  component={FriendsScreen}
                  options={{title: t('Friends')}}
                />
                <RootStack.Screen
                  name="Achievements"
                  component={AchivementScreen}
                  options={{title: t('Achievements')}}
                />
                <RootStack.Screen
                  name="About"
                  component={AboutScreen}
                  options={{title: t('About')}}
                />
                <RootStack.Screen
                  name="Feedback"
                  component={FeedbackScreen}
                  options={{title: t('Feedback')}}
                />
                <RootStack.Screen
                  name="SettingDetail"
                  component={SettingDetailScreen}
                />
              </RootStack.Group>

              <RootStack.Group screenOptions={{presentation: 'modal'}}>
                <RootStack.Screen
                  name="TitleDetail"
                  component={TitleDetailScreen}
                />
                <RootStack.Screen
                  name="AchievementDetail"
                  component={AchivementDetailScreen}
                />
              </RootStack.Group>
            </RootStack.Navigator>
          </NavigationContainer>
        </PaperProvider>
      </Provider>
      <SystemBars style={isDarkTheme ? 'light' : 'dark'} hidden={false} />
    </>
  );
}

export default App;
