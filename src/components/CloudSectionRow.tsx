import React from 'react';
import {StyleSheet, View, FlatList} from 'react-native';
import {Text} from 'react-native-paper';
import TitleItem from './TitleItem';

// One home-section row for the Cloud tab's virtualised home list
// (extracted from Cloud.jsx, audit P6-12; the row itself was
// memoised under P3-04). The horizontal inner list is unchanged;
// memoising the row means a re-render of the screen does not
// rebuild every section. Its styles moved with it — they were used
// nowhere else in Cloud.jsx.
interface CloudSectionRowProps {
  title: string;
  data: any[] | null | undefined;
  hydrated?: boolean;
  showAllLabel: string;
  onShowAll: () => void;
  onPressItem: (item: any) => void;
}

const CloudSectionRow = React.memo(
  ({
    title,
    data,
    hydrated,
    showAllLabel,
    onShowAll,
    onPressItem,
  }: CloudSectionRowProps) => {
    if (!data || data.length === 0) {
      return null;
    }
    return (
      <View style={styles.section}>
        <View style={styles.sectionHeader}>
          <Text
            variant="titleLarge"
            style={styles.sectionTitle}
            numberOfLines={1}
            ellipsizeMode="tail">
            {title}
          </Text>
          {hydrated && (
            <Text variant="titleLarge" style={styles.sectionCount}>
              {'(' + data.length + ')'}
            </Text>
          )}
          <Text
            style={styles.showAll}
            onPress={onShowAll}
            accessibilityRole="button"
            // Paper's Text prop types omit hitSlop (RN Text honours
            // it at runtime, as it did when this lived in Cloud.jsx);
            // the spread keeps the prop without fighting the types.
            {...({hitSlop: {top: 10, bottom: 10, left: 10, right: 10}} as any)}>
            {showAllLabel}
          </Text>
        </View>
        <FlatList
          horizontal
          data={data.slice(0, 10)}
          initialNumToRender={4}
          maxToRenderPerBatch={4}
          windowSize={3}
          keyExtractor={(item, index) =>
            (item.productId || item.ProductTitle || 'title') + '-' + index
          }
          showsHorizontalScrollIndicator={false}
          renderItem={({item}) => {
            return (
              <View style={styles.rowItem}>
                <TitleItem titleItem={item} onPress={onPressItem} />
              </View>
            );
          }}
        />
      </View>
    );
  },
);

const styles = StyleSheet.create({
  section: {
    marginTop: 8,
    marginBottom: 8,
  },
  sectionHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingLeft: 14,
    paddingRight: 14,
    paddingTop: 10,
    paddingBottom: 4,
  },
  sectionTitle: {
    fontWeight: 'bold',
    // Take the available width and ellipsize, so a long title can no
    // longer push "Show all" off the right edge of the screen.
    flex: 1,
    marginRight: 8,
  },
  sectionCount: {
    fontWeight: 'bold',
    // The count is its own element that never shrinks: when it was
    // appended to the title string, a long title ("Included in your
    // subscription") ellipsized the count itself away.
    flexShrink: 0,
    marginRight: 8,
  },
  showAll: {
    color: '#52B043',
    fontWeight: 'bold',
    flexShrink: 0,
  },
  rowItem: {
    width: 175,
  },
});

export default CloudSectionRow;
