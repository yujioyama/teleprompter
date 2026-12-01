import { describe, expect, it } from 'vitest'
import {
  QUESTION_CARD_Y,
  QUESTION_LEFT,
  QUESTION_MAX_WIDTH,
  QUESTION_POP_SECONDS,
  QUESTION_TEXT_MAX_PX,
  QUESTION_TEXT_MIN_PX,
  displayedCue,
  isJapaneseText,
  layoutQuestionCard,
  questionBubblePath,
  questionCardPlanOf,
  questionPop,
  withQuestion,
} from './questionCard'
import { subtitlePositionOf, type HookOptions, type StyledCue } from './subtitleHook'
import { SUBTITLE_POSITION_BOTTOM } from './subtitlePosition'
import { LETTERBOX } from './openingLook'
import { SUBTITLE_VIDEO_HEIGHT } from './subtitlePosition'
import { camShotsOf } from './insertCard'
import type { MeasureText } from './subtitleLayout'

const measure: MeasureText = (text, font) => Array.from(text).length * Number(/(\d+)px/.exec(font)![1]) * 0.55
const hook = { style: true, position: 22.5, punchIn: null } as HookOptions
const english = questionCardPlanOf({ text: 'is it true japanese ppl never say no?? like ever 😭', translation: '日本人って本当にNoって言わないの？？一回も？😭' }, 'script-1')!

describe('質問カード', () => {
  it('is made only from a comment with text, its scribbles seeded by the script', () => {
    expect(questionCardPlanOf(undefined, 'a')).toBeNull()
    expect(questionCardPlanOf({ text: '  ' }, 'a')).toBeNull()
    expect(english.jaFirst).toBe(false)
    expect(questionCardPlanOf({ text: 'hi' }, 'script-1')!.seed).toBe(english.seed)
    expect(questionCardPlanOf({ text: 'hi' }, 'script-2')!.seed).not.toBe(english.seed)
    expect(questionCardPlanOf({ text: 'hi', translation: ' ' }, 'a')).not.toHaveProperty('translation')
  })

  it('takes a comment with kana or kanji for a Japanese one', () => {
    expect(isJapaneseText('英語ってどうやって話せるようになったんですか？')).toBe(true)
    expect(isJapaneseText('ok but why lol 😭')).toBe(false)
    expect(questionCardPlanOf({ text: 'なんで？' }, 'a')!.jaFirst).toBe(true)
  })

  it('stays 10% in from the left and clear of the buttons down the right', () => {
    const layout = layoutQuestionCard(english, measure)
    expect(layout.bubble.left).toBe(QUESTION_LEFT)
    expect(layout.bubble.left + layout.bubble.width).toBeLessThanOrEqual(QUESTION_LEFT + QUESTION_MAX_WIDTH)
    // Below what the feeds cover up top (15%).
    expect(QUESTION_CARD_Y).toBeGreaterThanOrEqual(SUBTITLE_VIDEO_HEIGHT * 0.15)
  })

  it('fits a short comment snugly, with no room left on the right', () => {
    const short = layoutQuestionCard({ ...english, text: 'why tho' }, measure)
    const shorter = layoutQuestionCard({ ...english, text: 'ok' }, measure)
    // As wide as its "Replying to" line needs, not the widest a card can be.
    expect(short.bubble.width).toBe(shorter.bubble.width)
    expect(short.bubble.width).toBeLessThan(QUESTION_MAX_WIDTH)
    expect(short.text.lines).toEqual(['why tho'])
  })

  it('wraps a long comment onto two lines, shrinking before it takes a third', () => {
    const two = layoutQuestionCard({ ...english, text: 'word '.repeat(10).trim() }, measure)
    expect(two.text.lines.length).toBe(2)
    expect(two.text.fontPx).toBe(QUESTION_TEXT_MAX_PX)
    const shrunk = layoutQuestionCard({ ...english, text: 'word '.repeat(13).trim() }, measure)
    expect(shrunk.text.lines.length).toBeLessThanOrEqual(2)
    expect(shrunk.text.fontPx).toBeLessThan(QUESTION_TEXT_MAX_PX)
    const longest = layoutQuestionCard({ ...english, text: 'word '.repeat(40).trim() }, measure)
    expect(longest.text.fontPx).toBe(QUESTION_TEXT_MIN_PX)
  })

  it('puts the translation outside the bubble, under its tail', () => {
    const layout = layoutQuestionCard(english, measure)
    expect(layout.translation!.top).toBeGreaterThan(layout.bubble.top + layout.bubble.height)
    expect(layout.translation!.top).toBeGreaterThan(layout.tip.y)
    expect(layoutQuestionCard({ ...english, translation: undefined }, measure).translation).toBeNull()
  })

  it('draws the scribbles the same for a script every time, different for another', () => {
    const again = layoutQuestionCard(english, measure)
    expect(layoutQuestionCard(english, measure).header).toEqual(again.header)
    const other = layoutQuestionCard({ ...english, seed: english.seed + 1 }, measure)
    expect(other.header.scribble).not.toEqual(again.header.scribble)
  })

  it('runs the bubble straight down its left edge into the tail, with no rounded corner there', () => {
    const layout = layoutQuestionCard(english, measure)
    const path = questionBubblePath(layout)
    const { left, top } = layout.bubble
    expect(path.startsWith(`M${left} `)).toBe(true)
    // Closes back up the left edge from the tail's tip.
    expect(path).toMatch(new RegExp(`Q${left} [\\d.]+ ${left} [\\d.]+ Z$`))
    expect(path).toContain(`Q${left} ${top}`)
  })

  it('pops in over its first moments, then stays as it is', () => {
    expect(questionPop(0).opacity).toBe(0)
    expect(questionPop(0).scale).toBeLessThan(1)
    expect(questionPop(QUESTION_POP_SECONDS)).toEqual({ scale: 1, opacity: 1 })
    expect(questionPop(30)).toEqual({ scale: 1, opacity: 1 })
  })

  it('puts every subtitle on the chest and keeps the bars above the card', () => {
    const opened = { ...hook, opening: { kind: 'letterbox' as const, at: 1.2, height: LETTERBOX.height, grade: null } }
    const withIt = withQuestion(opened, english)
    expect(withIt.question).toBe(english)
    expect(withIt.opening!.height * SUBTITLE_VIDEO_HEIGHT).toBeLessThanOrEqual(QUESTION_CARD_Y)
    const cue = { id: 'a', start: 0, end: 1, en: 'Hi', ja: 'やあ', variant: 'hook' } as StyledCue
    expect(subtitlePositionOf(cue, 22.5, withIt)).toBe(SUBTITLE_POSITION_BOTTOM)
    expect(subtitlePositionOf(cue, 22.5, hook)).toBe(22.5)
    expect(withQuestion(hook, null)).toBe(hook)
  })

  it('shows the Japanese big for a Japanese comment, the English big for an English one', () => {
    const cue = { en: 'I just talked every day.', ja: '毎日しゃべってた。' }
    const japanese = withQuestion(hook, questionCardPlanOf({ text: 'どうやって？' }, 'a'))
    expect(displayedCue(cue, japanese)).toEqual({ en: '毎日しゃべってた。', ja: 'I just talked every day.' })
    expect(displayedCue(cue, withQuestion(hook, english))).toBe(cue)
    // Not before there's a Japanese line to put first.
    expect(displayedCue({ en: 'Hi', ja: null }, japanese)).toEqual({ en: 'Hi', ja: null })
  })

  it("gives the camera no 冒頭カード to record with a question", () => {
    const shots = [{ id: 's1', text: 'Honestly? Kind of.' }]
    expect(camShotsOf({ shots, opening: { text: 'Hi.' }, question: { text: 'why?' } })[0]).not.toHaveProperty('openingBefore')
    expect(camShotsOf({ shots, opening: { text: 'Hi.' } })[0]).toHaveProperty('openingBefore', 'Hi.')
  })
})
