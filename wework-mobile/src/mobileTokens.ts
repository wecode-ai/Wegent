export interface MobileTokens {
  canvasMist: string
  cardSurface: string
  cardBorder: string
  separator: string
  compactTagBg: string
  inactivePillBg: string
  rowHighlight: string
  userBubbleBg: string
  userBubbleBorder: string
  primaryFill: string
  primaryInk: string
  accentTint: string
  accentInk: string
  additions: string
  deletions: string
  danger: string
  onlineDot: string
  offlineDot: string
  sheetHandle: string
  sheetBackdrop: string
}

const lightTokens: MobileTokens = {
  canvasMist: '#f4f5f7',
  cardSurface: '#ffffff',
  cardBorder: 'rgba(0, 0, 0, 0.06)',
  separator: 'rgba(0, 0, 0, 0.07)',
  compactTagBg: '#f1f3f6',
  inactivePillBg: '#ebedf2',
  rowHighlight: '#e8eaef',
  userBubbleBg: '#e8f1fc',
  userBubbleBorder: '#d4e4f7',
  primaryFill: '#181818',
  primaryInk: '#ffffff',
  accentTint: '#e8f1fc',
  accentInk: '#0a66c2',
  additions: '#1e8e4f',
  deletions: '#c81e1e',
  danger: '#c81e1e',
  onlineDot: '#20be8b',
  offlineDot: '#c81e1e',
  sheetHandle: 'rgba(0, 0, 0, 0.16)',
  sheetBackdrop: 'rgba(18, 18, 22, 0.22)',
}

const darkTokens: MobileTokens = {
  canvasMist: '#0b0c0e',
  cardSurface: '#17181c',
  cardBorder: 'rgba(255, 255, 255, 0.08)',
  separator: 'rgba(255, 255, 255, 0.09)',
  compactTagBg: '#1e2026',
  inactivePillBg: '#191b20',
  rowHighlight: '#1c1e24',
  userBubbleBg: '#1e2d42',
  userBubbleBorder: '#2a3f5c',
  primaryFill: '#f5f5f7',
  primaryInk: '#141416',
  accentTint: 'rgba(90, 168, 255, 0.16)',
  accentInk: '#6eb4ff',
  additions: '#5ec985',
  deletions: '#ff7b82',
  danger: '#ff6b6b',
  onlineDot: '#25c88e',
  offlineDot: '#ff6b6b',
  sheetHandle: 'rgba(255, 255, 255, 0.22)',
  sheetBackdrop: 'rgba(0, 0, 0, 0.5)',
}

export function mobileTokens(dark: boolean): MobileTokens {
  return dark ? darkTokens : lightTokens
}
