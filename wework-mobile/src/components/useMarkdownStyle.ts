import { conversationBody } from './conversationLayout'
import { useMemo } from 'react'
import { StyleSheet } from 'react-native'
import { useTheme } from 'react-native-paper'
import type { MarkdownStyle } from 'react-native-enriched-markdown'

type MarkdownOptions = {
  conversation?: boolean
  muted?: boolean
  plainInlineCode?: boolean
  linkColor?: string
  secondaryColor?: string
}

export function useMarkdownStyle({
  conversation = false,
  muted = false,
  plainInlineCode = false,
  linkColor,
  secondaryColor,
}: MarkdownOptions = {}) {
  const theme = useTheme()
  return useMemo<MarkdownStyle>(() => {
    const secondary =
      secondaryColor ??
      (conversation ? (theme.dark ? '#b0b0b8' : '#63636b') : theme.colors.onSurfaceVariant)
    const { fontSize, lineHeight } = conversation
      ? conversationBody
      : { fontSize: muted ? 15 : 17, lineHeight: muted ? 23 : 27 }
    const marginBottom = conversation ? (muted ? 6 : 8) : muted ? 8 : 12
    const textColor = muted ? secondary : theme.colors.onBackground
    const subtleSurface = theme.colors.elevation.level2
    return {
      paragraph: {
        color: textColor,
        fontSize,
        lineHeight,
        marginTop: 0,
        marginBottom,
      },
      h1: {
        color: textColor,
        fontSize: muted ? 18 : 22,
        lineHeight: muted ? 26 : 30,
        fontWeight: '600',
        marginTop: 8,
        marginBottom: 12,
      },
      h2: {
        color: textColor,
        fontSize: muted ? 17 : 20,
        lineHeight: muted ? 25 : 28,
        fontWeight: '600',
        marginTop: 8,
        marginBottom: 10,
      },
      h3: {
        color: textColor,
        fontSize: muted ? 16 : 18,
        lineHeight: muted ? 24 : 26,
        fontWeight: '600',
        marginTop: 6,
        marginBottom: 8,
      },
      h4: { color: textColor, fontSize: 17, lineHeight: 25, fontWeight: '600' },
      h5: { color: textColor, fontSize: 16, lineHeight: 24, fontWeight: '600' },
      h6: {
        color: secondary,
        fontSize: 15,
        lineHeight: 23,
        fontWeight: '600',
      },
      strong: { color: textColor },
      em: { color: textColor },
      list: {
        color: textColor,
        fontSize,
        lineHeight,
        marginTop: 0,
        marginBottom,
        marginLeft: conversation ? 14 : 20,
        markerMinWidth: conversation ? 12 : 16,
        gapWidth: conversation ? 5 : 8,
        itemSpacing: muted ? 2 : conversation ? 3 : 6,
        bulletSize: muted ? 4 : 5,
        bulletColor: secondary,
        markerColor: secondary,
      },
      code: {
        color: conversation ? textColor : theme.colors.onSurface,
        backgroundColor: plainInlineCode
          ? 'transparent'
          : conversation
            ? theme.colors.elevation.level1
            : subtleSurface,
        borderColor: plainInlineCode || conversation ? 'transparent' : theme.colors.outlineVariant,
        fontSize: conversation ? 13 : muted ? 14 : 15,
      },
      codeBlock: {
        color: theme.colors.onSurface,
        backgroundColor: subtleSurface,
        borderColor: theme.colors.outlineVariant,
        borderWidth: StyleSheet.hairlineWidth,
        borderRadius: 10,
        padding: 12,
        fontSize: 14,
        lineHeight: 21,
        marginTop: 2,
        marginBottom: 14,
        syntaxColors: theme.dark
          ? {
              keyword: '#c792ea',
              string: '#c3e88d',
              number: '#f78c6c',
              constant: '#ffcb6b',
              comment: '#8a9aa9',
              function: '#82aaff',
              type: '#ffcb6b',
              property: '#89ddff',
              tag: '#f07178',
              attribute: '#c3e88d',
            }
          : {
              keyword: '#7c3aed',
              string: '#15803d',
              number: '#c2410c',
              constant: '#a16207',
              comment: '#64748b',
              function: '#1d4ed8',
              type: '#a16207',
              property: '#0369a1',
              tag: '#be123c',
              attribute: '#15803d',
            },
      },
      blockquote: {
        color: secondary,
        borderColor: theme.colors.outline,
        borderWidth: 3,
        gapWidth: 12,
        backgroundColor: theme.colors.elevation.level1,
        borderRadius: 8,
        padding: 10,
        marginTop: 0,
        marginBottom,
        fontSize,
        lineHeight,
      },
      link: { color: linkColor ?? theme.colors.primary, underline: true },
      thematicBreak: {
        color: theme.colors.outlineVariant,
        height: StyleSheet.hairlineWidth,
        marginTop: 8,
        marginBottom: 14,
      },
      table: {
        color: textColor,
        fontSize: conversation ? fontSize : 15,
        lineHeight: conversation ? lineHeight : 22,
        headerBackgroundColor: subtleSurface,
        headerTextColor: textColor,
        rowEvenBackgroundColor: theme.colors.background,
        rowOddBackgroundColor: theme.colors.elevation.level1,
        borderColor: theme.colors.outlineVariant,
        borderWidth: StyleSheet.hairlineWidth,
        borderRadius: 8,
        cellPaddingHorizontal: 10,
        cellPaddingVertical: 8,
        marginBottom: 14,
      },
      taskList: {
        checkedColor: theme.colors.primary,
        borderColor: theme.colors.outline,
        checkmarkColor: theme.colors.onPrimary,
        checkedTextColor: secondary,
        checkboxSize: 17,
        checkboxBorderRadius: 4,
      },
      image: { maxHeight: 320, resizeMode: 'contain', borderRadius: 10, marginBottom: 14 },
    }
  }, [conversation, muted, plainInlineCode, linkColor, secondaryColor, theme.colors, theme.dark])
}
