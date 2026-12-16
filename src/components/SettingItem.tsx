import React from 'react';
import {useColorScheme} from 'react-native';
import {List, Divider, Text, useTheme} from 'react-native-paper';
import Ionicons from 'react-native-vector-icons/Ionicons';
import {getSettings} from '../store/settingStore';

type Props = {
  title: string;
  description: string;
  onPress: () => void;
  // P4-08: the row's current selected value, shown on the right so
  // the Settings list shows current values without opening each row.
  value?: string;
};

const SettingItem: React.FC<Props> = ({title, description, onPress, value}) => {
  const paperTheme = useTheme();
  const colorScheme = useColorScheme();
  const settings = getSettings();
  const handlePress = () => {
    onPress && onPress();
  };

  let theme = settings.theme ?? 'dark';
  if (settings.theme === 'auto') {
    theme = colorScheme || 'dark';
  }

  return (
    <>
      <List.Item
        title={title}
        description={description}
        descriptionNumberOfLines={4}
        style={{minHeight: 64, paddingHorizontal: 16}}
        titleStyle={{fontSize: 15, fontWeight: '600'}}
        descriptionStyle={{
          fontSize: 12.5,
          color: paperTheme.colors.onSurfaceVariant,
        }}
        right={_props => (
          <>
            {value ? (
              <Text
                style={{
                  alignSelf: 'center',
                  marginRight: 4,
                  color: paperTheme.dark ? '#9bf00b' : '#107c10',
                  fontWeight: '800',
                  fontSize: 13.5,
                }}>
                {value}
              </Text>
            ) : null}
            <Ionicons
              name={'chevron-forward-outline'}
              size={20}
              color={theme === 'dark' ? '#6f8574' : '#4c6150'}
            />
          </>
        )}
        onPress={handlePress}
      />
      <Divider style={{backgroundColor: paperTheme.colors.outlineVariant, marginHorizontal: 16}} />
    </>
  );
};

export default SettingItem;
