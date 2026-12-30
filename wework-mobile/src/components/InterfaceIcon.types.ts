import type Ionicons from '@expo/vector-icons/Ionicons'
import type { SFSymbol } from 'expo-symbols'
import type { StyleProp, ViewStyle } from 'react-native'

export const symbols = {
  'checkbox-outline': 'checkmark.square',
  'people-outline': 'person.2',
  briefcase: 'briefcase.fill',
  'briefcase-outline': 'briefcase',
  layers: 'square.stack.3d.up.fill',
  'layers-outline': 'square.stack.3d.up',
  sparkles: 'sparkles',
  'sparkles-outline': 'sparkles',
  search: 'magnifyingglass',
  close: 'xmark',
  add: 'plus',
  'lock-closed-outline': 'lock',
  'checkmark-circle-outline': 'checkmark.circle',
  'chatbubble-ellipses-outline': 'ellipsis.bubble',
  'time-outline': 'clock',
  'ellipse-outline': 'circle',
  'document-text-outline': 'doc.text',
  'chevron-forward': 'chevron.forward',
  'chevron-down': 'chevron.down',
  'chevron-up': 'chevron.up',
  'image-outline': 'photo',
  'archive-outline': 'doc.zipper',
  'document-outline': 'doc',
  'link-outline': 'link',
  'chatbubble-outline': 'bubble.left',
  'git-pull-request-outline': 'arrow.triangle.merge',
  'open-outline': 'arrow.up.right.square',
  'hardware-chip-outline': 'cpu',
  'arrow-undo-outline': 'arrowshape.turn.up.left',
  'play-circle-outline': 'play.circle',
  'arrow-up': 'arrow.up',
  checkmark: 'checkmark',
  'person-outline': 'person',
  'desktop-outline': 'desktopcomputer',
  'list-outline': 'list.bullet',
} as const satisfies Partial<Record<keyof typeof Ionicons.glyphMap, SFSymbol>>

export type InterfaceIconProps = {
  name: keyof typeof symbols
  size: number
  color: string
  style?: StyleProp<ViewStyle>
}
