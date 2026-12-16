import React from 'react';
import {StyleSheet, View} from 'react-native';
import {Avatar, Text, Icon} from 'react-native-paper';

type Props = {
  profile: any;
};

const Profile: React.FC<Props> = ({profile}) => {
  return (
    <View style={styles.container}>
      <Avatar.Image
        style={styles.avatar}
        size={54}
        source={{uri: profile.GameDisplayPicRaw}}
      />
      <View>
        <View>
          <Text style={styles.text} variant="titleMedium">
            {profile.GameDisplayName}
          </Text>
        </View>
        <View style={styles.sorce}>
          <Icon source="alpha-g-circle-outline" color={'#9bf00b'} size={20} />
          <Text style={styles.gamerscore}>{profile.Gamerscore}</Text>
        </View>
      </View>
    </View>
  );
};

const styles = StyleSheet.create({
  container: {
    flexDirection: 'row',
    alignItems: 'center',
    padding: 17,
    backgroundColor: '#182418',
    marginBottom: 20,
    borderRadius: 22,
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.08)',
  },
  avatar: {
    marginRight: 14,
    borderRadius: 17,
  },
  text: {
    color: '#f2f7f2',
    fontSize: 17,
    fontWeight: '800',
    marginBottom: 5,
  },
  gamerscore: {
    color: '#9bf00b',
    fontWeight: '800',
    marginLeft: 5,
  },
  sorce: {
    flexDirection: 'row',
  },
});

export default Profile;
