import { useState } from 'react'
import { StyleSheet, View } from 'react-native'
import { Button, Text, useTheme } from 'react-native-paper'
import policies from '@/content/mobilePrivacyPolicy.json'
import { mobileTokens } from '@/mobileTokens'
import { openPrivacyPolicy } from '@/services/privacyPolicy'
import { SettingsPage } from './SettingsScreen'

export function PrivacyPolicyScreen({ onBack }: { onBack: () => void }) {
  const theme = useTheme()
  const tokens = mobileTokens(theme.dark)
  const [language, setLanguage] = useState<'zh' | 'en'>('zh')
  const policy = policies[language]
  return (
    <SettingsPage title={language === 'zh' ? '隐私政策' : 'Privacy Policy'} onBack={onBack}>
      <View style={styles.languages}>
        {(['zh', 'en'] as const).map(value => {
          const selected = language === value
          return (
            <Button
              key={value}
              testID={`privacy-language-${value}`}
              accessibilityState={{ selected }}
              mode={selected ? 'contained' : 'contained-tonal'}
              buttonColor={selected ? tokens.primaryFill : tokens.compactTagBg}
              textColor={selected ? tokens.primaryInk : theme.colors.onSurface}
              onPress={() => setLanguage(value)}
              contentStyle={styles.action}
              style={styles.pill}
            >
              {value === 'zh' ? '中文' : 'English'}
            </Button>
          )
        })}
      </View>
      <View
        style={[
          styles.card,
          { backgroundColor: tokens.cardSurface, borderColor: tokens.cardBorder },
        ]}
      >
        <Text accessibilityRole="header" variant="headlineSmall" selectable>
          {policy.title}
        </Text>
        <Text variant="bodySmall" selectable style={{ color: theme.colors.onSurfaceVariant }}>
          {policy.updated}
        </Text>
        {policy.introduction.map(paragraph => (
          <Text key={paragraph} variant="bodyLarge" selectable style={styles.paragraph}>
            {paragraph}
          </Text>
        ))}
        {policy.sections.map(section => (
          <View key={section.title} style={styles.section}>
            <Text accessibilityRole="header" variant="titleLarge" selectable>
              {section.title}
            </Text>
            {section.paragraphs.map(paragraph => (
              <Text key={paragraph} variant="bodyLarge" selectable style={styles.paragraph}>
                {paragraph}
              </Text>
            ))}
          </View>
        ))}
      </View>
      <Button
        testID="privacy-public-version"
        mode="contained-tonal"
        buttonColor={tokens.compactTagBg}
        textColor={theme.colors.onSurface}
        onPress={() => void openPrivacyPolicy(language)}
        contentStyle={styles.action}
        style={styles.pill}
      >
        {language === 'zh' ? '查看公开版本' : 'View public version'}
      </Button>
    </SettingsPage>
  )
}

const styles = StyleSheet.create({
  languages: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  card: {
    borderRadius: 20,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 18,
    gap: 12,
  },
  pill: { borderRadius: 22 },
  action: { minHeight: 46 },
  section: { gap: 10 },
  paragraph: { lineHeight: 26 },
})
