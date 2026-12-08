import React from 'react';
import {useColorScheme} from 'react-native';
import {List, Divider, Text} from 'react-native-paper';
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
        right={_props => (
          <>
            {value ? (
              <Text
                style={{alignSelf: 'center', marginRight: 4, opacity: 0.7}}>
                {value}
              </Text>
            ) : null}
            <Ionicons
              name={'chevron-forward-outline'}
              size={20}
              color={theme === 'dark' ? '#fff' : '#333'}
            />
          </>
        )}
        onPress={handlePress}
      />
      <Divider />
    </>
  );
};

export default SettingItem;
