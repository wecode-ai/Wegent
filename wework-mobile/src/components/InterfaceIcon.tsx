import Ionicons from '@expo/vector-icons/Ionicons'
import type { InterfaceIconProps } from './InterfaceIcon.types'

export function InterfaceIcon(props: InterfaceIconProps) {
  return <Ionicons {...props} accessible={false} />
}
