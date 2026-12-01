import { fetchFile } from '@ffmpeg/util'
import { ALL_FORMATS, BlobSource, Input } from 'mediabunny'
import { execFFmpeg } from './execFFmpeg'
import { getFFmpeg, releaseFFmpeg } from './ffmpegClient'
import { onAbort, throwIfCancelled } from './cancellation'
import { SubtitleCue } from './subtitleCues'
import { SubtitlePosition, clampedSubtitleY, safeSubtitlePosition, subtitleY, SUBTITLE_VIDEO_HEIGHT } from './subtitlePosition'
import { OUTPUT_FRAME_RATE, OUTPUT_HEIGHT, OUTPUT_WIDTH, canUseWebCodecs, disableWebCodecs } from './webcodecs/support'
import { burnSubtitlesWebCodecs } from './webcodecs/burnSubtitlesWebCodecs'
import { normalizeShotWebCodecs } from './webcodecs/normalizeShot'
import type { SubtitleOverlay } from './webcodecs/subtitleOverlay'
import type { CoverLead } from './webcodecs/coverLead'
import {
  hasFirstShotExtras,
  openingPlan,
  punchInEnd,
  punchInPlan,
  styleCues,
  ZOOM_ANCHOR_Y,
  type HookOptions,
  type PunchInPlan,
  type StyledCue,
  subtitlePositionOf,
} from './subtitleHook'
import { runColor, type Run } from './subtitleEmphasis'
import { EMOJI_FONT_FAMILY, STICKER_IMAGE_HEIGHT, STICKER_SHADOW, stripStickers } from './subtitleSticker'
import { SCENE_FILL, SCENE_IMAGE_HEIGHT, SCENE_LABEL_Y, SCENE_PILL_HEIGHT, SCENE_SHADOW_ROOM, SCENE_TAG, SCENE_TAG_COLOR, SCENE_TAG_FILL, SCENE_TAG_FONT, SCENE_TAG_HEIGHT, SCENE_TAG_INSET, layoutSceneLabel, sceneFont, sceneOf } from './sceneLabel'
import { PHONE_BADGE, SPEAKER_TEXT_COLOR, isThought, onPhone, speakerNameOf, speakerOf } from './speakers'
import { dieCutSticker, squareCanvas } from './stickerCanvas'
import { STICKER_MAX_SCALE, placeSticker } from './stickerMotion'
import type { FairyAppearance } from './fairyPlan'
import type { MidZoomSegment } from './midZoom'
import { CREDIT_FONT, CREDIT_FONT_PX, LINE_IMAGE_RADIUS, LINE_IMAGE_SLOT, layoutLineImage, wrapCredit, type CueImage } from './lineImages'
import { openingFilterStages, type OpeningLook } from './openingLook'
import { QUESTION_CARD_Y, QUESTION_POP_SECONDS, displayedCue, drawQuestionCard, layoutQuestionCard, type QuestionCardPlan } from './questionCard'
import {
  CLOUD_BORDER,
  CLOUD_FILL,
  THOUGHT_BORDER_COLOR,
  THOUGHT_TEXT_COLOR,
  cloudPath,
  type ThoughtCloud,
  BUBBLE_BORDER,
  BUBBLE_FILL,
  EN_STYLE,
  JA_STYLE,
  SPEAKER_ICON_EMOJI_PX,
  PHONE_BADGE_EMOJI_PX,
  PHONE_BADGE_BORDER,
  PHONE_BADGE_RADIUS,
  PHONE_RING_WIDTH,
  phoneBadgeCenter,
  layoutSpeakerName,
  speakerNameFont,
  type SpeakerNameLayout,
  SPEAKER_ICON_RADIUS,
  SUBTITLE_BLOCK_GAP,
  SUBTITLE_PADDING_Y,
  SUBTITLE_REFERENCE_WIDTH,
  SUBTITLE_SHADOW,
  TextBlockLayout,
  fontFor,
  layoutCue,
  outlineWidth,
  bubblePath,
  type MeasureText,
  type SpeakerBubble,
} from './subtitleLayout'

/**
 * Build the chained overlay filtergraph for one subtitle image input per
 * entry of `ys` (indices 1..ys.length, input 0 is the base video), each
 * composited horizontally centered at its own Y (images differ in height
 * with their line count). Each image input is itself time-bounded via
 * `-loop 1 -t <duration>` and an `-itsoffset <start>` at the ffmpeg-input
 * level (see burnSubtitles below), so no `enable=` time-window expression is
 * needed here — simpler and less error-prone than threading per-overlay timing
 * through the filter string itself. `baseFilter` (the zoom in) is applied
 * to the video first, then `opening` (the bars and film look), both under the overlays.
 */
export function buildOverlayFilterGraph(
  ys: number[],
  baseFilter?: string,
  opening?: OpeningLook | null,
): { filterGraph: string; outputLabel: string } {
  const prelude: string[] = []
  let base = '[0:v]'
  if (baseFilter) {
    prelude.push(`${base}${baseFilter}[base]`)
    base = '[base]'
  }
  if (opening) {
    // Over the zoomed picture, under the subtitles, as on the hardware path.
    prelude.push(...openingFilterStages(opening, base, '[opened]', OUTPUT_WIDTH, OUTPUT_HEIGHT))
    base = '[opened]'
  }
  if (ys.length === 0) {
    return { filterGraph: prelude.join(';'), outputLabel: base }
  }

  const stages = ys.map((y, i) => {
    const baseInput = i === 0 ? base : `[v${i - 1}]`
    return `${baseInput}[sub${i}]overlay=x=(W-w)/2:y=${y}[v${i}]`
  })

  return { filterGraph: [...prelude, ...stages].join(';'), outputLabel: `[v${ys.length - 1}]` }
}

/**
 * ffmpeg's zoom, as punchInScale does it on the hardware path (eased the
 * same way), about (50%, ZOOM_ANCHOR_Y): pushing in from 1x at `at` to
 * `zoom` at punchInEnd and holding it until `until`, or (direction 'out')
 * held at `zoom` until `at`, then pulled back to 1x at punchInEnd. `in` counts input frames of
 * the joined video, which is normalized to OUTPUT_FRAME_RATE; +0.5 takes
 * the frame's midpoint, as the hardware path does. zoompan crops to whole
 * pixels, so the slow zoom may judder slightly — accepted on this
 * last-resort path, which has no impact effect.
 */
export function punchInFilter({ punchIn, until }: PunchInPlan): string {
  const t = `(in+0.5)/${OUTPUT_FRAME_RATE}`
  const at = punchIn.at.toFixed(3)
  const end = punchInEnd(punchIn, until)
  const span = (end - punchIn.at).toFixed(3)
  const amount = (punchIn.zoom - 1).toFixed(2)
  const zoom = punchIn.zoom.toFixed(2)
  const linear = `((${t}-${at})/${span})`
  // easeZoom's smoothstep, p*p*(3-2p).
  const progress = `${linear}*${linear}*(3-2*${linear})`
  // Pushing in stops short of the cut: hold the zoom from `end` to `until`.
  const after = end < until ? `if(lt(${t},${until.toFixed(3)}),${zoom},1)` : '1'
  const z = punchIn.direction === 'out'
    ? `if(lt(${t},${at}),${zoom},if(lt(${t},${end.toFixed(3)}),${zoom}-${amount}*${progress},1))`
    : `if(lt(${t},${at}),1,if(lt(${t},${end.toFixed(3)}),1+${amount}*${progress},${after}))`
  return `zoompan=z='${z}':x='iw/2-iw/zoom/2':y='ih*${ZOOM_ANCHOR_Y}-ih*${ZOOM_ANCHOR_Y}/zoom'`
    + `:d=1:s=${OUTPUT_WIDTH}x${OUTPUT_HEIGHT}:fps=${OUTPUT_FRAME_RATE}`
}

/** How subtitles look beyond the cues themselves. */
export interface SubtitleLook {
  /** 0-100, where normal cues are centered. */
  position: SubtitlePosition
  hook: HookOptions
  /**
   * The first shot's length, when this video starts with it (the whole
   * joined video, or the first shot's own clip); null for any other shot.
   */
  firstShotDuration: number | null
  /**
   * The length of the clip the first shot starts: longer than it in 一発撮り,
   * where the first shot is only line 1 of the take. Default firstShotDuration.
   */
  firstClipDuration?: number | null
  /** The fairies to burn in, in this video's own timeline; default none. */
  fairies?: FairyAppearance[]
  /** The peaks' and the punchline's zoom, in this video's own timeline; default none. */
  midZoom?: MidZoomSegment[]
  /** This video's length: the 質問カード stays up all of it. Default: to the last cue's end. */
  clipDuration?: number
}

/** Where a cue is centered (see subtitlePositionOf). */
export function cuePosition(cue: StyledCue, look: SubtitleLook): SubtitlePosition {
  return subtitlePositionOf(cue, look.position, look.hook)
}

/**
 * Draw one line's runs centered on `centerX`: first every run's black
 * outline under a soft shadow, then the fills (white, theme yellow, word mint)
 * without one, so the outline sits under the letters and never thins them.
 */
function drawOutlinedRuns(ctx: CanvasRenderingContext2D, runs: Run[], centerX: number, y: number, fontPx: number, plain = '#ffffff'): number {
  const widths = runs.map(run => ctx.measureText(run.text).width)
  const left = centerX - widths.reduce((sum, w) => sum + w, 0) / 2

  ctx.save()
  ctx.shadowColor = SUBTITLE_SHADOW.color
  ctx.shadowBlur = fontPx * SUBTITLE_SHADOW.blurRatio
  ctx.shadowOffsetY = fontPx * SUBTITLE_SHADOW.offsetYRatio
  ctx.strokeStyle = '#000'
  ctx.lineWidth = outlineWidth(fontPx)
  ctx.lineJoin = 'round'
  let x = left
  runs.forEach((run, i) => {
    ctx.strokeText(run.text, x, y)
    x += widths[i]
  })
  ctx.restore()

  x = left
  runs.forEach((run, i) => {
    ctx.fillStyle = run.emphasized ? runColor(run) : plain
    ctx.fillText(run.text, x, y)
    x += widths[i]
  })
  return left
}

/**
 * 相手のセリフ: the speech bubble behind the text (tail rising to the icon),
 * then the icon, an emoji on a white disc, over the tail's tip.
 */
function drawBubble(ctx: CanvasRenderingContext2D, bubble: SpeakerBubble) {
  ctx.save()
  const shape = new Path2D(bubblePath(bubble, BUBBLE_BORDER / 2))
  ctx.shadowColor = SUBTITLE_SHADOW.color
  ctx.shadowBlur = 12
  ctx.shadowOffsetY = 3
  ctx.fillStyle = BUBBLE_FILL
  ctx.fill(shape)
  ctx.shadowColor = 'transparent'
  ctx.strokeStyle = SPEAKER_TEXT_COLOR
  ctx.lineWidth = BUBBLE_BORDER
  ctx.lineJoin = 'round'
  ctx.stroke(shape)
  ctx.restore()
}

/** 心の声: the cloud behind the text, and the little circles trailing down from it. */
function drawCloud(ctx: CanvasRenderingContext2D, cloud: ThoughtCloud) {
  ctx.save()
  const shape = new Path2D(cloudPath(cloud))
  for (const dot of cloud.dots) {
    shape.moveTo(dot.x + dot.r, dot.y)
    shape.arc(dot.x, dot.y, dot.r, 0, Math.PI * 2)
  }
  ctx.shadowColor = SUBTITLE_SHADOW.color
  ctx.shadowBlur = 12
  ctx.shadowOffsetY = 3
  ctx.fillStyle = CLOUD_FILL
  ctx.fill(shape)
  ctx.shadowColor = 'transparent'
  ctx.strokeStyle = THOUGHT_BORDER_COLOR
  ctx.lineWidth = CLOUD_BORDER
  ctx.lineJoin = 'round'
  ctx.stroke(shape)
  ctx.restore()
}

function drawSpeakerIcon(ctx: CanvasRenderingContext2D, icon: string, bubble: SpeakerBubble, phone = false) {
  ctx.save()
  ctx.beginPath()
  ctx.arc(bubble.iconX, bubble.iconY, SPEAKER_ICON_RADIUS, 0, Math.PI * 2)
  ctx.shadowColor = SUBTITLE_SHADOW.color
  ctx.shadowBlur = 12
  ctx.shadowOffsetY = 3
  ctx.fillStyle = '#fff'
  ctx.fill()
  ctx.shadowColor = 'transparent'
  ctx.strokeStyle = SPEAKER_TEXT_COLOR
  ctx.lineWidth = phone ? PHONE_RING_WIDTH : BUBBLE_BORDER
  ctx.stroke()
  ctx.font = `${SPEAKER_ICON_EMOJI_PX}px ${EMOJI_FONT_FAMILY}`
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.fillStyle = '#000'
  ctx.fillText(icon, bubble.iconX, bubble.iconY + SPEAKER_ICON_EMOJI_PX * 0.04)
  if (phone) {
    // A small light-blue disc on top of the ring, with the 📞 on it (see phoneBadgeCenter).
    const { x, y } = phoneBadgeCenter(bubble)
    ctx.beginPath()
    ctx.arc(x, y, PHONE_BADGE_RADIUS, 0, Math.PI * 2)
    ctx.fillStyle = SPEAKER_TEXT_COLOR
    ctx.fill()
    ctx.strokeStyle = '#fff'
    ctx.lineWidth = PHONE_BADGE_BORDER
    ctx.stroke()
    ctx.font = `${PHONE_BADGE_EMOJI_PX}px ${EMOJI_FONT_FAMILY}`
    ctx.fillStyle = '#000'
    ctx.fillText(PHONE_BADGE, x, y + PHONE_BADGE_EMOJI_PX * 0.04)
  }
  ctx.restore()
}

/** The other person's role beside their icon: white, outlined and shadowed as the subtitle text is. */
function drawSpeakerName(ctx: CanvasRenderingContext2D, name: SpeakerNameLayout) {
  ctx.save()
  ctx.font = speakerNameFont(name.fontPx)
  ctx.textAlign = 'left'
  ctx.textBaseline = 'middle'
  ctx.shadowColor = SUBTITLE_SHADOW.color
  ctx.shadowBlur = name.fontPx * SUBTITLE_SHADOW.blurRatio
  ctx.shadowOffsetY = name.fontPx * SUBTITLE_SHADOW.offsetYRatio
  ctx.strokeStyle = '#000'
  ctx.lineWidth = outlineWidth(name.fontPx)
  ctx.lineJoin = 'round'
  ctx.strokeText(name.text, name.x, name.y)
  ctx.restore()
  ctx.save()
  ctx.font = speakerNameFont(name.fontPx)
  ctx.textAlign = 'left'
  ctx.textBaseline = 'middle'
  ctx.fillStyle = '#fff'
  ctx.fillText(name.text, name.x, name.y)
  ctx.restore()
}

/** Text measurement on a scratch canvas, matching what gets drawn. */
function canvasMeasure(): MeasureText {
  const ctx = document.createElement('canvas').getContext('2d')
  if (!ctx) throw new Error('Canvas 2D context unavailable')
  return (text, font) => {
    ctx.font = font
    return ctx.measureText(text).width
  }
}

/** A video-wide transparent canvas `height` tall, set up for drawing runs. */
function overlayCanvas(height: number): { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D } {
  const canvas = document.createElement('canvas')
  canvas.width = SUBTITLE_REFERENCE_WIDTH
  canvas.height = height
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('Canvas 2D context unavailable')
  // Runs are laid side by side from the left, centered as a whole line.
  ctx.textAlign = 'left'
  ctx.textBaseline = 'middle'
  return { canvas, ctx }
}

function toPng(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(blob => {
      if (blob) resolve(blob)
      else reject(new Error('Failed to render subtitle image'))
    }, 'image/png')
  })
}

/**
 * Render one cue's subtitle (English above, Japanese smaller below) as a
 * transparent PNG as wide as the video and
 * exactly as tall as its layout: white outlined text, no box. Text is
 * wrapped onto balanced lines (see subtitleLayout); `*theme*` words are
 * yellow, the `{word}` the episode introduces is mint, and 今日のフレーズ
 * (`phrase`, on the user's own lines, and `[[…]]` in the Japanese) is pink. With `speaker`
 * (相手のセリフ) the plain text is tinted and that icon sits beside the
 * first line.
 */
export async function renderCueImage(cue: SubtitleCue, speaker?: string, phone = false, speakerName?: string, thought = false, phrase?: string): Promise<{ image: Blob; height: number }> {
  const measure = canvasMeasure()
  const layout = layoutCue(cue, measure, { speaker: Boolean(speaker) && !thought, thought, phrase })
  const width = SUBTITLE_REFERENCE_WIDTH
  const { canvas, ctx } = overlayCanvas(layout.height)

  const bubble = speaker && !thought ? layout.bubble : undefined
  if (bubble) drawBubble(ctx, bubble)
  const cloud = layout.cloud
  if (cloud) drawCloud(ctx, cloud)
  let top = cloud ? cloud.textTop : bubble ? bubble.textTop : SUBTITLE_PADDING_Y
  const plain = cloud ? THOUGHT_TEXT_COLOR : speaker ? SPEAKER_TEXT_COLOR : undefined
  // A thought is a little slanted.
  const slant = (font: string) => (cloud ? `italic ${font}` : font)
  const drawBlock = (block: TextBlockLayout, font: string) => {
    block.runs.forEach(runs => {
      ctx.font = slant(font)
      const y = top + block.lineHeightPx / 2
      drawOutlinedRuns(ctx, runs, width / 2, y, block.fontPx, plain)
      top += block.lineHeightPx
    })
  }
  drawBlock(layout.en, fontFor(EN_STYLE, layout.en.fontPx))
  if (layout.ja) {
    top += SUBTITLE_BLOCK_GAP
    drawBlock(layout.ja, fontFor(JA_STYLE, layout.ja.fontPx))
  }
  if (bubble && speaker) drawSpeakerIcon(ctx, speaker, bubble, phone)
  const name = bubble && speaker ? layoutSpeakerName(speakerName, bubble, phone, measure) : null
  if (name) drawSpeakerName(ctx, name)
  return { image: await toPng(canvas), height: layout.height }
}

/**
 * Render the first shot's sticker where it stays put: the die-cut emoji
 * with a soft shadow, tilted a little, on a transparent PNG as wide as the
 * video and STICKER_IMAGE_HEIGHT tall (centered on `x`, a fraction of the width).
 */
export async function renderStickerImage(
  emoji: string,
  x: number,
  rotation: number,
): Promise<{ image: Blob; height: number }> {
  const sticker = dieCutSticker(emoji, 1)
  const center = sticker.width / 2

  const { canvas, ctx } = overlayCanvas(STICKER_IMAGE_HEIGHT)
  ctx.translate(SUBTITLE_REFERENCE_WIDTH * x, STICKER_IMAGE_HEIGHT / 2)
  ctx.rotate((rotation * Math.PI) / 180)
  ctx.shadowColor = STICKER_SHADOW.color
  ctx.shadowBlur = STICKER_SHADOW.blur
  ctx.shadowOffsetY = STICKER_SHADOW.offsetY
  ctx.drawImage(sticker, -center, -center)

  sticker.width = 0
  sticker.height = 0
  return { image: await toPng(canvas), height: STICKER_IMAGE_HEIGHT }
}

/**
 * Render the travelling sticker as two upright sprites the overlay draws
 * at every frame's pose: the die-cut emoji, and its soft shadow on its own
 * (so the shadow can stay below it while it spins). Both are drawn at
 * STICKER_MAX_SCALE, so it stays sharp when it grows, and padded for the blur.
 */
export async function renderStickerSprite(emoji: string): Promise<{ image: Blob; shadow: Blob }> {
  const resolution = STICKER_MAX_SCALE
  const sticker = dieCutSticker(emoji, resolution)
  const blur = STICKER_SHADOW.blur * resolution
  const size = sticker.width + Math.ceil(blur) * 4
  const offset = (size - sticker.width) / 2

  const image = squareCanvas(size)
  image.ctx.drawImage(sticker, offset, offset)

  // Only the shadow lands on the canvas: the sticker is drawn far off to
  // the left, and its shadow offset by as much back into place.
  const shadow = squareCanvas(size)
  const away = size * 2
  shadow.ctx.shadowColor = STICKER_SHADOW.color
  shadow.ctx.shadowBlur = blur
  shadow.ctx.shadowOffsetX = away
  shadow.ctx.drawImage(sticker, offset - away, offset)

  const out = { image: await toPng(image.canvas), shadow: await toPng(shadow.canvas) }
  for (const c of [sticker, image.canvas, shadow.canvas]) {
    c.width = 0
    c.height = 0
  }
  return out
}

/**
 * Render the 状況のラベル: a dark pill with the yellow SCENE tag at its
 * start and the words in white, centered on a transparent PNG as wide as
 * the video and SCENE_IMAGE_HEIGHT tall.
 */
export async function renderSceneImage(text: string): Promise<{ image: Blob; height: number }> {
  const label = layoutSceneLabel(text, canvasMeasure())
  const { canvas, ctx } = overlayCanvas(SCENE_IMAGE_HEIGHT)
  const left = (SUBTITLE_REFERENCE_WIDTH - label.width) / 2
  const middle = SCENE_SHADOW_ROOM + SCENE_PILL_HEIGHT / 2
  ctx.save()
  ctx.beginPath()
  ctx.roundRect(left, SCENE_SHADOW_ROOM, label.width, SCENE_PILL_HEIGHT, SCENE_PILL_HEIGHT / 2)
  ctx.shadowColor = SUBTITLE_SHADOW.color
  ctx.shadowBlur = 8
  ctx.shadowOffsetY = 2
  ctx.fillStyle = SCENE_FILL
  ctx.fill()
  ctx.restore()
  ctx.beginPath()
  ctx.roundRect(left + SCENE_TAG_INSET, SCENE_SHADOW_ROOM + SCENE_TAG_INSET, label.tagWidth, SCENE_TAG_HEIGHT, SCENE_TAG_HEIGHT / 2)
  ctx.fillStyle = SCENE_TAG_FILL
  ctx.fill()
  ctx.textBaseline = 'middle'
  ctx.textAlign = 'center'
  ctx.font = SCENE_TAG_FONT
  ctx.fillStyle = SCENE_TAG_COLOR
  ctx.fillText(SCENE_TAG, left + SCENE_TAG_INSET + label.tagWidth / 2, middle)
  ctx.textAlign = 'left'
  ctx.font = sceneFont(label.fontPx)
  ctx.fillStyle = '#fff'
  ctx.fillText(label.text, left + label.textLeft, middle)
  return { image: await toPng(canvas), height: SCENE_IMAGE_HEIGHT }
}

/** The 質問カード on a transparent PNG as wide as the video, to go at QUESTION_CARD_Y. */
export async function renderQuestionImage(plan: QuestionCardPlan): Promise<{ image: Blob; tip: { x: number; y: number } }> {
  const layout = layoutQuestionCard(plan, canvasMeasure())
  const { canvas, ctx } = overlayCanvas(layout.height)
  drawQuestionCard(ctx, layout)
  return { image: await toPng(canvas), tip: layout.tip }
}

/**
 * Render a line's image with its credit under it, rounded, on a transparent
 * PNG as wide as the video and only as tall as the two: every overlay is
 * decoded for the whole encode. The image is decoded here and let go again.
 */
export async function renderLineImage(lineImage: CueImage): Promise<{ image: Blob; y: number }> {
  const slot = LINE_IMAGE_SLOT
  const measure = canvasMeasure()
  const credit = wrapCredit(lineImage.credit, slot.width, text => measure(text, CREDIT_FONT))
  const layout = layoutLineImage(lineImage.width, lineImage.height, credit.length, slot)
  const { canvas, ctx } = overlayCanvas(Math.ceil(layout.height))
  ctx.font = CREDIT_FONT

  const bitmap = await createImageBitmap(lineImage.blob)
  ctx.save()
  ctx.beginPath()
  ctx.roundRect(layout.image.x, 0, layout.image.width, layout.image.height, LINE_IMAGE_RADIUS)
  ctx.clip()
  ctx.drawImage(bitmap, layout.image.x, 0, layout.image.width, layout.image.height)
  ctx.restore()
  bitmap.close()

  ctx.textAlign = 'center'
  credit.forEach((line, i) => {
    const lineY = layout.creditTop - slot.top + (i + 0.5) * layout.creditLineHeight
    ctx.strokeStyle = '#000'
    ctx.lineWidth = outlineWidth(CREDIT_FONT_PX)
    ctx.lineJoin = 'round'
    ctx.strokeText(line, layout.creditCenterX, lineY)
    ctx.fillStyle = '#fff'
    ctx.fillText(line, layout.creditCenterX, lineY)
  })
  return { image: await toPng(canvas), y: slot.top }
}

/**
 * Render each cue that has a `ja` translation to its PNG and place it:
 * shown over [start, start + duration), centered on its position (the
 * hook position for hook cues) but kept fully on screen. Cues without a
 * translation aren't burned in. A cue's line image goes under every subtitle,
 * over the same window. An emoji in a hook cue isn't drawn in its
 * text: it becomes the sticker, from 0 s to the end of the first shot,
 * travelling around or sitting still, with its sparkles, as the hook says,
 * unless `still` (the ffmpeg path, which can only place it). No cue draws an emoji in its
 * text. Unless `still`, each of the look's fairies is a scaled sprite with
 * its sparkles over its own window.
 */
export async function renderSubtitleOverlays(
  cues: StyledCue[],
  look: SubtitleLook,
  { still = false }: { still?: boolean } = {},
): Promise<SubtitleOverlay[]> {
  const overlays: SubtitleOverlay[] = []
  const question = look.hook.question
  if (question) {
    // Under everything else, from the first frame to the last; it pops in only where the video starts.
    const { image, tip } = await renderQuestionImage(question)
    const end = look.clipDuration ?? Math.max(0, ...cues.map(c => c.start + cueDuration(c)))
    const pop = look.firstShotDuration !== null ? { ...tip, duration: QUESTION_POP_SECONDS } : undefined
    overlays.push({ start: 0, end, image, y: QUESTION_CARD_Y, ...(pop ? { pop } : {}) })
  }
  for (const cue of cues) {
    const lineImage = cue.ja === null ? undefined : look.hook.lineImages?.find(i => i.cueId === cue.id)
    if (!lineImage) continue
    const { image, y } = await renderLineImage(lineImage)
    overlays.push({ start: cue.start, end: cue.start + cueDuration(cue), image, y })
  }
  for (const cue of cues) {
    if (cue.ja === null) continue
    // A hook cue's emoji became the sticker; in a normal cue it has no place.
    const shown = displayedCue(cue, look.hook)
    const { image, height } = await renderCueImage({ ...shown, en: stripStickers(shown.en) }, speakerOf(look.hook, cue.id), onPhone(look.hook, cue.id), speakerNameOf(look.hook, cue.id), isThought(look.hook, cue.id), speakerOf(look.hook, cue.id) ? undefined : look.hook.phrase)
    const position = safeSubtitlePosition(cuePosition(cue, look), height)
    const y = subtitleY(position, SUBTITLE_VIDEO_HEIGHT, height)
    overlays.push({ start: cue.start, end: cue.start + cueDuration(cue), image, y })
    const scene = sceneOf(look.hook, cue.id)
    if (scene) {
      const label = await renderSceneImage(scene)
      overlays.push({ start: cue.start, end: cue.start + cueDuration(cue), image: label.image, y: SCENE_LABEL_Y })
    }
  }
  const sticker = placeSticker(cues, look.hook, look.firstShotDuration, look.firstClipDuration)
  if (sticker) {
    const window = { start: sticker.start, end: sticker.end }
    if (!still) {
      // One that stays put is a sprite too, so it can still twinkle.
      const { home } = sticker
      const path = sticker.path ?? (() => ({ x: home.x, y: home.y, rotation: home.rotation, scale: 1 }))
      const { image, shadow } = await renderStickerSprite(sticker.emoji)
      overlays.push({ ...window, image, y: 0, sprite: { shadow, path, resolution: STICKER_MAX_SCALE, sparkles: sticker.sparkles } })
    } else {
      const { image, height } = await renderStickerImage(sticker.emoji, sticker.home.x, sticker.home.rotation)
      overlays.push({ ...window, image, y: clampedSubtitleY(sticker.home.y * 100, height) })
    }
  }
  if (!still) {
    // The same emoji in several fairies is rendered once.
    const sprites = new Map<string, { image: Blob; shadow: Blob }>()
    for (const f of look.fairies ?? []) {
      let sprite = sprites.get(f.emoji)
      if (!sprite) sprites.set(f.emoji, (sprite = await renderStickerSprite(f.emoji)))
      const { image, shadow } = sprite
      overlays.push({
        start: f.start,
        end: f.end,
        image,
        y: 0,
        sprite: { shadow, path: f.path, resolution: STICKER_MAX_SCALE, scale: f.scale, sparkles: f.sparkles },
      })
    }
  }
  return overlays
}

/**
 * Burn bilingual subtitles into the video: render one PNG per cue with a
 * `ja` translation and composite each over its time window. Uses the
 * hardware encoder via WebCodecs when available (issue #10), otherwise
 * ffmpeg.wasm's overlay filtergraph.
 *
 * Re-encodes the whole joined video, so FinalizePage only falls back to it
 * when burning shot by shot (burnShotSubtitles) isn't possible. That can
 * take minutes on a phone, hence `onProgress` (0–1) on both backends.
 * Cues are styled here (see styleCues), so pass them as edited.
 */
export async function burnSubtitles(
  videoBlob: Blob,
  cues: SubtitleCue[],
  look: SubtitleLook,
  onProgress?: (ratio: number) => void,
  signal?: AbortSignal,
): Promise<Blob> {
  throwIfCancelled(signal)
  // The whole joined video starts with the first shot, so hook cues are
  // those starting within its length, as in the per-shot path.
  const translated = styleCues(cues, look.firstShotDuration, look.hook.style).filter(c => c.ja !== null)
  const fairies = look.fairies ?? []
  const midZoom = look.midZoom ?? []
  if (translated.length === 0 && !look.hook.question && !hasFirstShotExtras(look.hook, look.firstShotDuration) && fairies.length === 0 && midZoom.length === 0) {
    // Nothing to burn in — return the video unchanged.
    return videoBlob
  }
  const plan = punchInPlan(look.hook, look.firstShotDuration)
  const opening = openingPlan(look.hook, look.firstShotDuration)
  // The 質問カード stays up to the very end, past the last subtitle.
  if (look.hook.question && look.clipDuration === undefined) {
    const length = await containerDuration(videoBlob)
    if (length > 0) look = { ...look, clipDuration: length }
  }

  if (await canUseWebCodecs()) {
    const overlays = await renderSubtitleOverlays(translated, look)
    try {
      return await burnSubtitlesWebCodecs(videoBlob, overlays, onProgress, signal, { punchIn: plan, midZoom, opening })
    } catch (err) {
      // A cancel isn't WebCodecs breaking down: don't fall back or turn it off.
      throwIfCancelled(signal)
      disableWebCodecs(err)
      onProgress?.(0)
    }
  }
  // ffmpeg can't move the sticker: it stays put at its spot. Nor does it
  // get the mid-video zoom, as it gets no fairies.
  const overlays = await renderSubtitleOverlays(translated, look, { still: true })
  return burnSubtitlesFFmpeg(videoBlob, overlays, plan, onProgress, signal, opening)
}

/**
 * Trim and normalize one shot with its subtitles composited in the same
 * hardware encode (see normalizeShotWebCodecs). `cues` are already styled
 * on the joined timeline and moved into the trimmed shot's own (see
 * shotBurnRequests). WebCodecs only — throws when it's unavailable, so the
 * caller can fall back to burnSubtitles on the joined video. `cover` puts the
 * cover frames in ahead of the shot, in the same encode.
 */
export async function burnShotSubtitles(
  blob: Blob,
  start: number,
  end: number,
  cues: StyledCue[],
  look: SubtitleLook,
  onProgress?: (ratio: number) => void,
  signal?: AbortSignal,
  cover?: CoverLead,
): Promise<Blob> {
  throwIfCancelled(signal)
  if (!(await canUseWebCodecs())) throw new Error('WebCodecs unavailable for per-shot burn-in')
  const overlays = await renderSubtitleOverlays(cues, { ...look, clipDuration: end - start })
  return normalizeShotWebCodecs(blob, start, end, onProgress, overlays, signal, {
    punchIn: punchInPlan(look.hook, look.firstShotDuration),
    midZoom: look.midZoom ?? [],
    opening: openingPlan(look.hook, look.firstShotDuration),
    cover,
  })
}

function cueDuration(cue: SubtitleCue): number {
  return Math.max(0.1, cue.end - cue.start)
}

/**
 * The video's duration in seconds read from its container (no <video>
 * player, see issue #12), or 0 if it can't be read.
 */
async function containerDuration(blob: Blob): Promise<number> {
  const input = new Input({ source: new BlobSource(blob), formats: ALL_FORMATS })
  try {
    const duration = await input.computeDuration()
    return Number.isFinite(duration) && duration > 0 ? duration : 0
  } catch {
    return 0
  } finally {
    input.dispose()
  }
}

/**
 * ffmpeg.wasm's own `progress` ratio is measured against its inputs'
 * durations, which the looped subtitle images make meaningless here, so
 * derive it from the output timestamp (`time`, in microseconds) instead.
 */
export function ffmpegProgressRatio(timeMicros: number, durationSec: number): number {
  if (!(durationSec > 0) || !Number.isFinite(timeMicros)) return 0
  return Math.min(Math.max(timeMicros / 1e6 / durationSec, 0), 1)
}

/**
 * ffmpeg.wasm path: feed each overlay's PNG in as a time-bounded image input
 * and composite them via a chained overlay filtergraph, over the zoom in
 * when there is one.
 */
async function burnSubtitlesFFmpeg(
  videoBlob: Blob,
  overlays: SubtitleOverlay[],
  plan: PunchInPlan | null,
  onProgress?: (ratio: number) => void,
  signal?: AbortSignal,
  opening: OpeningLook | null = null,
): Promise<Blob> {
  throwIfCancelled(signal)
  const duration = onProgress ? await containerDuration(videoBlob) : 0
  const ff = await getFFmpeg()
  // getFFmpeg() can take a while on first load; if the abort landed while it
  // was pending, bail before registering onAbort below — otherwise it would
  // fire immediately and terminate the shared instance a retry may already
  // be using (issue #34).
  throwIfCancelled(signal)
  // Terminating ffmpeg is the only way to stop an exec() midway (issue #34).
  const unregister = onAbort(signal, releaseFFmpeg)
  try {
    await ff.writeFile('in.mp4', await fetchFile(videoBlob))

    const args: string[] = ['-i', 'in.mp4']
    for (let i = 0; i < overlays.length; i++) {
      const overlay = overlays[i]
      const name = `sub${i}.png`
      await ff.writeFile(name, await fetchFile(overlay.image))
      // `-itsoffset` (not `-ss`) is what delays this input's presentation
      // timestamps so it starts compositing at overlay.start: `-ss` before `-i`
      // seeks into the SOURCE's own content, which is meaningless for a
      // `-loop 1` static image (there is nothing to seek past) and so does
      // NOT delay when the overlay appears in the composited output — every
      // image would otherwise start compositing at t=0.
      args.push('-loop', '1', '-itsoffset', overlay.start.toFixed(3), '-t', (overlay.end - overlay.start).toFixed(3), '-i', name)
    }

    const { filterGraph, outputLabel } = buildOverlayFilterGraph(
      overlays.map(o => o.y),
      plan !== null ? punchInFilter(plan) : undefined,
      opening,
    )

    // buildOverlayFilterGraph's chain references each overlay's image input by an
    // arbitrary label ([sub0], [sub1], ...), but ffmpeg only recognizes an
    // input by its positional stream specifier ([1:v], [2:v], ...) unless a
    // filter stage explicitly defines that label first. Without this alias
    // preamble, ffmpeg fails immediately with "Invalid stream specifier" /
    // "matches no streams" and the whole -filter_complex is rejected. Each
    // overlay's PNG is input index i+1 (input 0 is the base video), so alias it
    // to the label the chain expects via a no-op `copy` filter.
    //
    // Each overlay stage also needs `eof_action=pass`: once an overlay's
    // (duration-bounded) image stream ends, overlay's default eof_action is
    // `repeat`, which freezes and keeps showing that image's last frame for
    // the rest of the output — so an overlay that already ended would otherwise
    // stay burned in (and, being the topmost stage, visually hide every
    // later overlay too) all the way to the end of the video. `pass` makes the
    // stage fall back to showing its unmodified input once the overlay
    // stream ends, so the caption correctly disappears at overlay.end.
    const aliasStages = overlays.map((_, i) => `[${i + 1}:v]copy[sub${i}]`)
    const overlayStages = filterGraph.replace(/overlay=/g, 'overlay=eof_action=pass:')
    const fullFilterGraph = [...aliasStages, overlayStages].filter(Boolean).join(';')

    args.push(
      '-filter_complex', fullFilterGraph,
      '-map', outputLabel,
      '-map', '0:a',
      '-c:v', 'libx264',
      '-preset', 'veryfast',
      '-crf', '17',
      '-c:a', 'copy',
      '-shortest',
      '-movflags', '+faststart',
      'out.mp4',
    )

    const reportProgress = ({ time }: { time: number }) => onProgress?.(ffmpegProgressRatio(time, duration))
    if (onProgress && duration > 0) ff.on('progress', reportProgress)
    try {
      await execFFmpeg(ff, args)
    } finally {
      ff.off('progress', reportProgress)
    }
    const data = await ff.readFile('out.mp4')

    ff.deleteFile('in.mp4')
    for (let i = 0; i < overlays.length; i++) ff.deleteFile(`sub${i}.png`)
    ff.deleteFile('out.mp4')

    return new Blob([data as Uint8Array], { type: 'video/mp4' })
  } catch (err) {
    throwIfCancelled(signal)
    throw err
  } finally {
    unregister()
  }
}
