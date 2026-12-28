import { mobileTokens } from '@/mobileTokens'
import { conversationBody } from './conversationLayout'
import { useMemo } from 'react'
import { StyleSheet } from 'react-native'
import { useTheme } from 'react-native-paper'
import type { MarkdownStyle } from 'react-native-enriched-markdown'

type MarkdownOptions = {
  variant?: 'conversation' | 'issue'
  muted?: boolean
  plainInlineCode?: boolean
  linkColor?: string
  secondaryColor?: string
}

export function useMarkdownStyle({
  variant = 'issue',
  muted = false,
  plainInlineCode = false,
  linkColor,
  secondaryColor,
}: MarkdownOptions = {}) {
  const theme = useTheme()
  return useMemo<MarkdownStyle>(() => {
    const conversation = variant === 'conversation'
    const secondary =
      secondaryColor ??
      (conversation ? (theme.dark ? '#b0b0b8' : '#63636b') : theme.colors.onSurfaceVariant)
    const textColor = muted ? secondary : theme.colors.onBackground
    const subtleSurface = theme.colors.elevation.level2
    const body = conversation
      ? conversationBody
      : { fontSize: muted ? 15 : 17, lineHeight: muted ? 23 : 27 }
    const paragraph = {
      color: textColor,
      ...body,
      marginTop: 0,
      marginBottom: conversation ? (muted ? 6 : 8) : muted ? 8 : 12,
    }
    const heading = (fontSize: number, lineHeight: number, marginBottom: number) => ({
      color: textColor,
      fontSize,
      lineHeight,
      marginBottom,
      fontWeight: conversation ? ('700' as const) : ('600' as const),
    })
    const inlineCodeBg = theme.dark ? 'rgba(255, 255, 255, 0.11)' : 'rgba(15, 23, 42, 0.055)'
    return {
      paragraph,
      h1: {
        ...(conversation
          ? heading(muted ? 17 : 20, muted ? 24 : 27, 10)
          : heading(muted ? 18 : 22, muted ? 26 : 30, 12)),
        marginTop: 8,
      },
      h2: {
        ...(conversation
          ? heading(muted ? 16 : 18, muted ? 23 : 25, 9)
          : heading(muted ? 17 : 20, muted ? 25 : 28, 10)),
        marginTop: 8,
      },
      h3: {
        ...(conversation
          ? heading(muted ? 15 : 16.5, muted ? 22 : 23.5, 7)
          : heading(muted ? 16 : 18, muted ? 24 : 26, 8)),
        marginTop: 6,
      },
      h4: {
        color: textColor,
        fontSize: conversation ? 15.5 : 17,
        lineHeight: conversation ? 22 : 25,
        fontWeight: conversation ? '700' : '600',
      },
      h5: {
        color: textColor,
        fontSize: conversation ? 15 : 16,
        lineHeight: conversation ? 21 : 24,
        fontWeight: '600',
      },
      h6: {
        color: secondary,
        fontSize: conversation ? 14 : 15,
        lineHeight: conversation ? 20 : 23,
        fontWeight: '600',
      },
      strong: { color: textColor },
      em: { color: textColor },
      list: {
        ...paragraph,
        gapWidth: conversation ? 5 : 8,
        markerColor: secondary,
        ...(conversation
          ? {
              marginLeft: 14,
              markerMinWidth: 12,
              itemSpacing: muted ? 2 : 3,
              bulletSize: muted ? 3 : 3.2,
              bulletColor: textColor,
            }
          : {
              marginLeft: 20,
              markerMinWidth: 16,
              itemSpacing: muted ? 2 : 6,
              bulletSize: muted ? 4 : 5,
              bulletColor: secondary,
            }),
      },
      code: {
        color: conversation ? textColor : theme.colors.onSurface,
        backgroundColor: plainInlineCode
          ? 'transparent'
          : conversation
            ? inlineCodeBg
            : subtleSurface,
        borderColor: plainInlineCode || conversation ? 'transparent' : theme.colors.outlineVariant,
        fontSize: conversation ? 13 : muted ? 14 : 15,
      },
      codeBlock: {
        color: theme.colors.onSurface,
        backgroundColor: subtleSurface,
        borderColor: theme.colors.outlineVariant,
        borderWidth: StyleSheet.hairlineWidth,
        borderRadius: conversation ? 12 : 10,
        padding: 12,
        fontSize: conversation ? 13.5 : 14,
        lineHeight: conversation ? 20 : 21,
        marginTop: 2,
        marginBottom: conversation ? 12 : 14,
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
        gapWidth: conversation ? 10 : 12,
        backgroundColor: theme.colors.elevation.level1,
        borderRadius: conversation ? 10 : 8,
        padding: 10,
        marginTop: 0,
        marginBottom: conversation ? paragraph.marginBottom : 12,
        ...body,
      },
      link: {
        color:
          linkColor ?? (conversation ? mobileTokens(theme.dark).accentInk : theme.colors.primary),
        underline: !conversation,
      },
      thematicBreak: {
        color: theme.colors.outlineVariant,
        height: StyleSheet.hairlineWidth,
        marginTop: 8,
        marginBottom: conversation ? 12 : 14,
      },
      table: {
        color: textColor,
        fontSize: conversation ? body.fontSize : 15,
        lineHeight: conversation ? body.lineHeight : 22,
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
  }, [variant, muted, plainInlineCode, linkColor, secondaryColor, theme.colors, theme.dark])
}
