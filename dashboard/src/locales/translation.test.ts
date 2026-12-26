import { describe, expect, it } from 'vitest'
import en from './en/translation.json'
import ko from './ko/translation.json'
import ja from './ja/translation.json'
import zh from './zh/translation.json'
import de from './de/translation.json'
import es from './es/translation.json'
import fr from './fr/translation.json'
import pt from './pt/translation.json'
import ru from './ru/translation.json'

function leaves(value: unknown, prefix = ''): Record<string, string> {
  if (typeof value === 'string') return { [prefix]: value }
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).flatMap(([key, child]) =>
    Object.entries(leaves(child, prefix ? `${prefix}.${key}` : key))))
}

describe('translations', () => {
  for (const [lang, dictionary] of Object.entries({ ko, ja, zh, de, es, fr, pt, ru })) {
    it(lang + ' matches the delete dialog keys and placeholders', () => {
      const modal = leaves(dictionary.delete_modal)
      expect(Object.keys(modal).sort()).toEqual(Object.keys(en.delete_modal).sort())
      expect(modal).toHaveProperty('cards_permanent')
      expect(modal).toHaveProperty('cards_permanent_links')
      expect(modal.cards_unknown_link).not.toContain('30')
      const fields = (text: string) => (text.match(/{{[^}]+}}/g) ?? []).sort()
      for (const [key, value] of Object.entries(en.delete_modal))
        expect(fields(modal[key])).toEqual(fields(value))
    })
    it(lang + ' has every deleted card message', () => {
      expect(Object.keys(dictionary.deleted).sort()).toEqual(Object.keys(en.deleted).sort())
      expect(dictionary.deleted.eraseGone).toContain('{{title}}')
      expect(dictionary.deleted.eraseLive).toContain('{{title}}')
    })
  }
  const source = leaves(en)
  for (const [language, dictionary] of Object.entries({ ko, ja, zh })) {
    it(`${language} contains every English key with matching placeholders`, () => {
      const translated = leaves(dictionary)
      for (const [key, value] of Object.entries(source)) {
        expect(translated[key], `${language}: ${key}`).toBeDefined()
        const placeholders = (text: string) => [...text.matchAll(/{{\s*([^{}]+?)\s*}}/g)].map(match => match[1].trim()).sort()
        expect(placeholders(translated[key] ?? ''), `${language}: ${key}`).toEqual(placeholders(value))
      }
    })
  }
  for (const [language, dictionary] of Object.entries({ de, es, fr, pt, ru })) {
    it(`${language} contains every English Permissions key`, () => {
      expect(Object.keys(dictionary.permissions).sort()).toEqual(Object.keys(en.permissions).sort())
    })
  }
})
