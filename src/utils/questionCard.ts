import type { ScriptQuestion } from '../types'
import type { SubtitleCue } from './subtitleCues'
import type { HookOptions } from './subtitleHook'
import { letterboxBarHeight } from './openingLook'
import { SUBTITLE_FONT_FAMILY, SUBTITLE_REFERENCE_WIDTH, SUBTITLE_SHADOW, outlineWidth, wrapText, type MeasureText } from './subtitleLayout'

/**
 * 質問カード (2026-12-02): English free talk answers a viewer-style comment,
 * shown up top from the first frame to the last, like a screenshot of one:
 * a white bubble with its tail at the bottom-left corner, a "Replying to
 * ▓▓▓'s comment" line whose round icon and username are scribbled out in
 * black marker (a slightly different hand-drawn shape every video), the
 * comment, and its translation small and outside the bubble, under it.
 *
 * Everything is in px of the 1080px-wide output. The burn draws it on a
 * transparent image as wide as the video and the preview on a canvas the
 * same size, both with drawQuestionCard, so they look alike.
 */

export interface QuestionCardPlan {
  /** The comment as written. */
  text: string
  /** Its translation, under the bubble; absent for none. */
  translation?: string
  /** A Japanese comment: the subtitles then show the Japanese big and the English small, as the card does. */
  jaFirst: boolean
  /** Shapes the marker scribbles: the same for a script every time it's drawn. */
  seed: number
}

/** Kana or kanji: a comment with any is a Japanese one. */
export function isJapaneseText(text: string): boolean {
  return /[぀-ヿ㐀-鿿]/.test(text)
}

/** A string's 32-bit FNV-1a hash. */
function hashOf(text: string): number {
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return h >>> 0
}

/** The card for `question`, its scribbles seeded from the script; null without one. */
export function questionCardPlanOf(question: ScriptQuestion | undefined, scriptId: string): QuestionCardPlan | null {
  const text = question?.text.trim()
  if (!text) return null
  const translation = question?.translation?.trim()
  return { text, ...(translation ? { translation } : {}), jaFirst: isJapaneseText(text), seed: hashOf(scriptId) }
}

/** A small seeded random (mulberry32), 0-1. */
function randomOf(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** The card image's top on the 1920px frame: where a line's image goes, below what the feeds' UI covers up top. */
export const QUESTION_CARD_Y = 298
/** Room around the bubble in the image, for its shadow. */
export const QUESTION_SHADOW_ROOM = 14
/** The bubble's left: 10% in, past what TikTok crops off a tall phone. */
export const QUESTION_LEFT = 108
/** Its widest: up to 80% across, clear of the like and comment buttons down the right. */
export const QUESTION_MAX_WIDTH = Math.round(SUBTITLE_REFERENCE_WIDTH * 0.8) - QUESTION_LEFT
export const QUESTION_PAD_X = 28
export const QUESTION_PAD_TOP = 22
export const QUESTION_PAD_BOTTOM = 24
export const QUESTION_RADIUS = 18
export const QUESTION_FILL = '#ffffff'
/** The tail, down from the bubble's bottom-left corner (which is square), its tip rounded. */
export const QUESTION_TAIL_WIDTH = 34
export const QUESTION_TAIL_HEIGHT = 30
/** The "Replying to … 's comment" line. */
export const QUESTION_HEADER_PX = 31
export const QUESTION_HEADER_COLOR = '#8a8a8a'
export const QUESTION_ICON_SIZE = 46
export const QUESTION_ICON_GAP = 12
export const QUESTION_SCRIBBLE_WIDTH = 24
export const QUESTION_HEADER_GAP = 12
export const QUESTION_MARKER = '#111111'
/** The comment: as big as fits two lines, down to the smallest; three only past that. */
export const QUESTION_TEXT_MAX_PX = 44
export const QUESTION_TEXT_MIN_PX = 34
export const QUESTION_TEXT_COLOR = '#161616'
export const QUESTION_TEXT_LINE_HEIGHT = 1.28
/** The translation, white and outlined like a subtitle, under the tail. */
export const QUESTION_TRANSLATION_MAX_PX = 32
export const QUESTION_TRANSLATION_MIN_PX = 26
export const QUESTION_TRANSLATION_GAP = 14
export const QUESTION_TRANSLATION_LINE_HEIGHT = 1.3
/** Seconds the card takes to pop in at the start. */
export const QUESTION_POP_SECONDS = 0.3

export const questionHeaderFont = `500 ${QUESTION_HEADER_PX}px ${SUBTITLE_FONT_FAMILY}`
export const questionTextFont = (px: number) => `600 ${px}px ${SUBTITLE_FONT_FAMILY}`
export const questionTranslationFont = (px: number) => `700 ${px}px ${SUBTITLE_FONT_FAMILY}`

const REPLYING_TO = 'Replying to '
const COMMENT_SUFFIX = '’s comment'

interface Point {
  x: number
  y: number
}

export interface QuestionCardLayout {
  /** The image's size (output px): as wide as the video. */
  width: number
  height: number
  /** The bubble's box, square at its bottom-left where the tail comes down. */
  bubble: { left: number; top: number; width: number; height: number }
  /** The tail's rounded tip: the pop grows out from it. */
  tip: Point
  header: {
    /** Vertical middle of the line. */
    y: number
    icon: Point[]
    replyingX: number
    /** The marker stroke over the username. */
    scribble: Point[]
    suffixX: number
  }
  text: { lines: string[]; fontPx: number; left: number; top: number; lineHeightPx: number }
  translation: { lines: string[]; fontPx: number; left: number; top: number; lineHeightPx: number } | null
}

/** The round icon scribbled over: a blob a little off round, centered on (cx, cy). */
function iconBlob(random: () => number, cx: number, cy: number): Point[] {
  const r = QUESTION_ICON_SIZE / 2
  const turn = random() * Math.PI * 2
  return Array.from({ length: 9 }, (_, i) => {
    const angle = turn + (i / 9) * Math.PI * 2 + (random() - 0.5) * 0.3
    const radius = r * (0.9 + random() * 0.18)
    return { x: cx + Math.cos(angle) * radius * (1 + (random() - 0.5) * 0.08), y: cy + Math.sin(angle) * radius }
  })
}

/** One wavy marker line from x0 to x1 around y. */
function scribbleLine(random: () => number, x0: number, x1: number, y: number): Point[] {
  const tilt = (random() - 0.5) * 6
  const count = 5
  return Array.from({ length: count }, (_, i) => {
    const p = i / (count - 1)
    return { x: x0 + (x1 - x0) * p + (i > 0 && i < count - 1 ? (random() - 0.5) * 10 : 0), y: y + tilt * (p - 0.5) + (random() - 0.5) * 7 }
  })
}

export function layoutQuestionCard(plan: Pick<QuestionCardPlan, 'text' | 'translation' | 'seed'>, measure: MeasureText): QuestionCardLayout {
  const random = randomOf(plan.seed)
  const room = QUESTION_MAX_WIDTH - QUESTION_PAD_X * 2

  // As big as two lines allow, then three at the smallest.
  let fontPx = QUESTION_TEXT_MAX_PX
  let lines = wrapText(plan.text, room, s => measure(s, questionTextFont(fontPx)))
  while (fontPx > QUESTION_TEXT_MIN_PX && lines.length > 2) {
    fontPx -= 2
    lines = wrapText(plan.text, room, s => measure(s, questionTextFont(fontPx)))
  }
  const textWidth = Math.max(0, ...lines.map(line => measure(line, questionTextFont(fontPx))))

  const nameWidth = 140 + Math.round(random() * 90)
  const replyingWidth = measure(REPLYING_TO, questionHeaderFont)
  const suffixWidth = measure(COMMENT_SUFFIX, questionHeaderFont)
  // The marker's round ends reach half its width past the line's ends.
  const headerWidth = QUESTION_ICON_SIZE + QUESTION_ICON_GAP + replyingWidth + QUESTION_SCRIBBLE_WIDTH + nameWidth + suffixWidth

  const width = Math.min(QUESTION_MAX_WIDTH, Math.ceil(Math.max(textWidth, headerWidth)) + QUESTION_PAD_X * 2)
  const left = QUESTION_LEFT
  const top = QUESTION_SHADOW_ROOM
  const headerY = top + QUESTION_PAD_TOP + QUESTION_ICON_SIZE / 2
  const lineHeightPx = Math.round(fontPx * QUESTION_TEXT_LINE_HEIGHT)
  const textTop = top + QUESTION_PAD_TOP + QUESTION_ICON_SIZE + QUESTION_HEADER_GAP
  const height = textTop - top + lines.length * lineHeightPx + QUESTION_PAD_BOTTOM

  const iconX = left + QUESTION_PAD_X + QUESTION_ICON_SIZE / 2
  const replyingX = left + QUESTION_PAD_X + QUESTION_ICON_SIZE + QUESTION_ICON_GAP
  const nameLeft = replyingX + replyingWidth + QUESTION_SCRIBBLE_WIDTH / 2
  const header = {
    y: headerY,
    icon: iconBlob(random, iconX, headerY),
    replyingX,
    scribble: scribbleLine(random, nameLeft, nameLeft + nameWidth, headerY),
    suffixX: nameLeft + nameWidth + QUESTION_SCRIBBLE_WIDTH / 2,
  }

  const bottom = top + height
  let translation: QuestionCardLayout['translation'] = null
  let imageBottom = bottom + QUESTION_TAIL_HEIGHT
  const said = plan.translation?.trim()
  if (said) {
    let px = QUESTION_TRANSLATION_MAX_PX
    let rows = wrapText(said, QUESTION_MAX_WIDTH, s => measure(s, questionTranslationFont(px)))
    while (px > QUESTION_TRANSLATION_MIN_PX && rows.length > 2) {
      px -= 2
      rows = wrapText(said, QUESTION_MAX_WIDTH, s => measure(s, questionTranslationFont(px)))
    }
    const rowHeight = Math.round(px * QUESTION_TRANSLATION_LINE_HEIGHT)
    const translationTop = bottom + QUESTION_TAIL_HEIGHT + QUESTION_TRANSLATION_GAP
    translation = { lines: rows, fontPx: px, left: left + 4, top: translationTop, lineHeightPx: rowHeight }
    imageBottom = translationTop + rows.length * rowHeight
  }

  return {
    width: SUBTITLE_REFERENCE_WIDTH,
    height: Math.ceil(imageBottom + QUESTION_SHADOW_ROOM),
    bubble: { left, top, width, height },
    tip: { x: left + 3, y: bottom + QUESTION_TAIL_HEIGHT - 3 },
    header,
    text: { lines, fontPx, left: left + QUESTION_PAD_X, top: textTop, lineHeightPx },
    translation,
  }
}

/**
 * The bubble and its tail as one outline: rounded corners but the
 * bottom-left, where the left edge runs straight on down into the tail, so
 * nothing gaps between them; the tail's tip is rounded.
 */
export function questionBubblePath(layout: Pick<QuestionCardLayout, 'bubble'>): string {
  const { left: l, top: t, width, height } = layout.bubble
  const r = l + width
  const b = t + height
  const k = Math.min(QUESTION_RADIUS, height / 2)
  const n = (v: number) => Math.round(v * 10) / 10
  const tipY = b + QUESTION_TAIL_HEIGHT
  return [
    `M${n(l)} ${n(t + k)}`,
    `Q${n(l)} ${n(t)} ${n(l + k)} ${n(t)}`,
    `L${n(r - k)} ${n(t)}`,
    `Q${n(r)} ${n(t)} ${n(r)} ${n(t + k)}`,
    `L${n(r)} ${n(b - k)}`,
    `Q${n(r)} ${n(b)} ${n(r - k)} ${n(b)}`,
    `L${n(l + QUESTION_TAIL_WIDTH)} ${n(b)}`,
    `L${n(l + 9)} ${n(tipY - 5)}`,
    `Q${n(l)} ${n(tipY + 3)} ${n(l)} ${n(tipY - 9)}`,
    'Z',
  ].join(' ')
}

type Ctx = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D

/** A smooth curve through `points` (through their midpoints), closed or open. */
function tracePoints(ctx: Ctx, points: Point[], closed: boolean) {
  ctx.beginPath()
  if (closed) {
    const mid = (a: Point, b: Point) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 })
    const start = mid(points[points.length - 1], points[0])
    ctx.moveTo(start.x, start.y)
    points.forEach((p, i) => {
      const next = mid(p, points[(i + 1) % points.length])
      ctx.quadraticCurveTo(p.x, p.y, next.x, next.y)
    })
    ctx.closePath()
    return
  }
  ctx.moveTo(points[0].x, points[0].y)
  for (let i = 1; i < points.length - 1; i++) {
    const next = { x: (points[i].x + points[i + 1].x) / 2, y: (points[i].y + points[i + 1].y) / 2 }
    ctx.quadraticCurveTo(points[i].x, points[i].y, next.x, next.y)
  }
  const last = points[points.length - 1]
  ctx.lineTo(last.x, last.y)
}

/** Draw the card as laid out, in the image's own px (scale the context for another size). */
export function drawQuestionCard(ctx: Ctx, layout: QuestionCardLayout): void {
  ctx.save()
  ctx.shadowColor = 'rgba(0,0,0,0.28)'
  ctx.shadowBlur = 12
  ctx.shadowOffsetY = 3
  ctx.fillStyle = QUESTION_FILL
  ctx.fill(new Path2D(questionBubblePath(layout)))
  ctx.restore()

  const { header } = layout
  ctx.save()
  ctx.fillStyle = QUESTION_MARKER
  tracePoints(ctx, header.icon, true)
  ctx.fill()
  ctx.textBaseline = 'middle'
  ctx.textAlign = 'left'
  ctx.font = questionHeaderFont
  ctx.fillStyle = QUESTION_HEADER_COLOR
  ctx.fillText(REPLYING_TO, header.replyingX, header.y)
  ctx.fillText(COMMENT_SUFFIX, header.suffixX, header.y)
  ctx.strokeStyle = QUESTION_MARKER
  ctx.lineWidth = QUESTION_SCRIBBLE_WIDTH
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'
  tracePoints(ctx, header.scribble, false)
  ctx.stroke()

  ctx.textBaseline = 'middle'
  ctx.font = questionTextFont(layout.text.fontPx)
  ctx.fillStyle = QUESTION_TEXT_COLOR
  layout.text.lines.forEach((line, i) => {
    ctx.fillText(line, layout.text.left, layout.text.top + (i + 0.5) * layout.text.lineHeightPx)
  })

  const translation = layout.translation
  if (translation) {
    ctx.font = questionTranslationFont(translation.fontPx)
    ctx.lineJoin = 'round'
    const ys = translation.lines.map((_, i) => translation.top + (i + 0.5) * translation.lineHeightPx)
    ctx.save()
    ctx.shadowColor = SUBTITLE_SHADOW.color
    ctx.shadowBlur = translation.fontPx * SUBTITLE_SHADOW.blurRatio
    ctx.shadowOffsetY = translation.fontPx * SUBTITLE_SHADOW.offsetYRatio
    ctx.strokeStyle = '#000'
    ctx.lineWidth = outlineWidth(translation.fontPx)
    translation.lines.forEach((line, i) => ctx.strokeText(line, translation.left, ys[i]))
    ctx.restore()
    ctx.fillStyle = '#ffffff'
    translation.lines.forEach((line, i) => ctx.fillText(line, translation.left, ys[i]))
  }
  ctx.restore()
}

/** How far the card has popped in `t` seconds after it appears: its scale and opacity. */
export function questionPop(t: number): { scale: number; opacity: number } {
  const p = Math.min(1, Math.max(0, t / QUESTION_POP_SECONDS))
  // Ease out, with a touch of overshoot.
  const eased = 1 - Math.pow(1 - p, 3)
  const scale = p >= 1 ? 1 : 0.82 + 0.18 * eased + Math.sin(p * Math.PI) * 0.03
  return { scale, opacity: Math.min(1, p * 1.6) }
}

/**
 * `hook` with the card. Every subtitle then goes on the chest (see
 * subtitlePositionOf), and the opening's bars are kept above the card, as
 * above a line's image.
 */
export function withQuestion(hook: HookOptions, plan: QuestionCardPlan | null | undefined): HookOptions {
  if (!plan) return hook
  const bars = letterboxBarHeight([QUESTION_CARD_Y])
  const opening = hook.opening && hook.opening.height > bars ? { ...hook.opening, height: bars } : hook.opening
  return { ...hook, opening, question: plan }
}

/**
 * The cue as its subtitle shows it: with a Japanese comment the Japanese is
 * the big line and the English the small one under it; else as it is.
 */
export function displayedCue<T extends Pick<SubtitleCue, 'en' | 'ja'>>(cue: T, hook: Pick<HookOptions, 'question'> | undefined): T {
  if (!hook?.question?.jaFirst || !cue.ja?.trim()) return cue
  return { ...cue, en: cue.ja, ja: cue.en }
}
