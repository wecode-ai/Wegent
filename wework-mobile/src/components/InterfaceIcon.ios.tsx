import { SymbolView } from 'expo-symbols'
import { symbols, type InterfaceIconProps } from './InterfaceIcon.types'

export function InterfaceIcon({ name, size, color, style }: InterfaceIconProps) {
  return (
    <SymbolView
      name={symbols[name]}
      tintColor={color}
      weight={name === 'arrow-up' ? 'bold' : 'medium'}
      size={size}
      resizeMode="scaleAspectFit"
      style={style}
      accessible={false}
    />
  )
}
