import { CSSProperties, Fragment, useEffect, useMemo, useRef, useState } from 'react'
import { SubtitleCue } from '../utils/subtitleCues'
import { SUBTITLE_VIDEO_HEIGHT, SubtitlePosition, safeSubtitlePosition, subtitleY } from '../utils/subtitlePosition'
import { styleCues, subtitlePositionOf, type HookOptions } from '../utils/subtitleHook'
import { runColor } from '../utils/subtitleEmphasis'
import { SCENE_FILL, SCENE_LABEL_Y, SCENE_PILL_HEIGHT, SCENE_SHADOW_ROOM, SCENE_TAG, SCENE_TAG_COLOR, SCENE_TAG_FILL, SCENE_TAG_FONT_PX, SCENE_TAG_HEIGHT, SCENE_TAG_INSET, layoutSceneLabel, sceneOf } from '../utils/sceneLabel'
import { PHONE_BADGE, SPEAKER_TEXT_COLOR, isThought, onPhone, speakerNameOf, speakerOf } from '../utils/speakers'
import {
  BUBBLE_BORDER,
  BUBBLE_FILL,
  BUBBLE_PAD_Y,
  SPEAKER_ICON_EMOJI_PX,
  PHONE_BADGE_EMOJI_PX,
  PHONE_BADGE_BORDER,
  PHONE_BADGE_RADIUS,
  PHONE_RING_WIDTH,
  phoneBadgeCenter,
  layoutSpeakerName,
  SPEAKER_NAME_WEIGHT,
  type SpeakerNameLayout,
  SPEAKER_ICON_RADIUS,
  SUBTITLE_BLOCK_GAP,
  SUBTITLE_FONT_FAMILY,
  SUBTITLE_PADDING_Y,
  SUBTITLE_REFERENCE_WIDTH,
  SUBTITLE_SHADOW,
  SUBTITLE_TEXT_WIDTH,
  TextBlockLayout,
  createCanvasMeasure,
  bubblePath,
  layoutCue,
  outlineWidth,
  type MeasureText,
  type SpeakerBubble,
  CLOUD_BORDER,
  CLOUD_FILL,
  CLOUD_PAD_Y,
  THOUGHT_BORDER_COLOR,
  THOUGHT_TEXT_COLOR,
  cloudPath,
  type ThoughtCloud,
} from '../utils/subtitleLayout'
import { EMOJI_FONT_FAMILY, STICKER_EMOJI_PX, STICKER_OUTLINE_PX, stripStickers } from '../utils/subtitleSticker'
import { placeSticker, type StickerPose } from '../utils/stickerMotion'
import type { FairyAppearance } from '../utils/fairyPlan'
import { useObjectUrl } from '../hooks/useObjectUrl'
import { CREDIT_FONT, CREDIT_FONT_PX, LINE_IMAGE_FRAME, LINE_IMAGE_RADIUS, LINE_IMAGE_SLOT, layoutLineImage, wrapCredit, type CueImage } from '../utils/lineImages'
import { drawSparkles } from '../utils/sparkles'
import { QUESTION_CARD_Y, displayedCue, drawQuestionCard, layoutQuestionCard, questionPop, type QuestionCardPlan } from '../utils/questionCard'
import styles from './SubtitleOverlayPreview.module.css'

interface SubtitleOverlayPreviewProps {
  cues: SubtitleCue[]
  position: SubtitlePosition
  currentTime: number
  /** The first shot's hook treatment; without it every cue is a normal one. */
  hook?: HookOptions
  /** The first shot's length in seconds, which decides the hook cues. */
  firstShotDuration?: number | null
  /** The first clip's length, past the first shot in 一発撮り; the sticker may stay on into it. */
  firstClipDuration?: number | null
  /** The mid-video cameos and the finale, in the joined video's time. */
  fairies?: FairyAppearance[]
}

/** Reference-video px → a length relative to the preview container's width. */
const cqw = (px: number) => `${(px / SUBTITLE_REFERENCE_WIDTH) * 100}cqw`

/** A block's size plus the burn's outline and shadow, scaled to the preview. */
function blockStyle(block: TextBlockLayout): CSSProperties {
  const px = block.fontPx
  return {
    fontFamily: SUBTITLE_FONT_FAMILY,
    fontSize: cqw(px),
    lineHeight: cqw(block.lineHeightPx),
    WebkitTextStroke: `${cqw(outlineWidth(px))} #000`,
    textShadow: `0 ${cqw(px * SUBTITLE_SHADOW.offsetYRatio)} ${cqw(px * SUBTITLE_SHADOW.blurRatio)} ${SUBTITLE_SHADOW.color}`,
  }
}

/** A block's lines, with `*theme*` runs in yellow and `{word}` runs in mint, as burned in. */
function BlockLines({ block }: { block: TextBlockLayout }) {
  return (
    <>
      {block.runs.map((runs, i) => (
        <span key={i} className={styles.line}>
          {runs.map((run, j) =>
            run.emphasized
              ? <span key={j} style={{ color: runColor(run) }}>{run.text}</span>
              : <Fragment key={j}>{run.text}</Fragment>,
          )}
        </span>
      ))}
    </>
  )
}

/** 心の声: the cloud and its trailing circles, drawn as the burn draws them. */
function ThoughtCloudArt({ cloud, height }: { cloud: ThoughtCloud; height: number }) {
  return (
    <svg
      className={styles.bubble}
      data-testid="subtitle-thought"
      viewBox={`0 0 ${SUBTITLE_REFERENCE_WIDTH} ${height}`}
      aria-hidden="true"
    >
      <path d={cloudPath(cloud)} fill={CLOUD_FILL} stroke={THOUGHT_BORDER_COLOR} strokeWidth={CLOUD_BORDER} strokeLinejoin="round" />
      {cloud.dots.map(dot => (
        <circle key={`${dot.x}-${dot.y}`} cx={dot.x} cy={dot.y} r={dot.r} fill={CLOUD_FILL} stroke={THOUGHT_BORDER_COLOR} strokeWidth={CLOUD_BORDER} />
      ))}
    </svg>
  )
}

/**
 * 相手のセリフ: the speech bubble (tail rising to the icon) and the icon on
 * its white disc, drawn as the burn draws them, over the whole cue box.
 */
function SpeakerBubbleArt({ bubble, icon, height, phone = false, name = null }: { bubble: SpeakerBubble; icon: string; height: number; phone?: boolean; name?: SpeakerNameLayout | null }) {
  const { x: badgeX, y: badgeY } = phoneBadgeCenter(bubble)
  return (
    <svg
      className={styles.bubble}
      data-testid="subtitle-bubble"
      viewBox={`0 0 ${SUBTITLE_REFERENCE_WIDTH} ${height}`}
      aria-hidden="true"
    >
      <path
        d={bubblePath(bubble, BUBBLE_BORDER / 2)}
        fill={BUBBLE_FILL}
        stroke={SPEAKER_TEXT_COLOR}
        strokeWidth={BUBBLE_BORDER}
        strokeLinejoin="round"
      />
      <circle
        cx={bubble.iconX}
        cy={bubble.iconY}
        r={SPEAKER_ICON_RADIUS - BUBBLE_BORDER / 2}
        fill="#fff"
        stroke={SPEAKER_TEXT_COLOR}
        strokeWidth={phone ? PHONE_RING_WIDTH : BUBBLE_BORDER}
        data-testid="subtitle-speaker-disc"
      />
      <text
        data-testid="subtitle-speaker"
        x={bubble.iconX}
        y={bubble.iconY + SPEAKER_ICON_EMOJI_PX * 0.04}
        fontSize={SPEAKER_ICON_EMOJI_PX}
        fontFamily={EMOJI_FONT_FAMILY}
        textAnchor="middle"
        dominantBaseline="central"
      >
        {icon}
      </text>
      {phone && (
        <>
          <circle cx={badgeX} cy={badgeY} r={PHONE_BADGE_RADIUS} fill={SPEAKER_TEXT_COLOR} stroke="#fff" strokeWidth={PHONE_BADGE_BORDER} />
          <text
            data-testid="subtitle-phone"
            x={badgeX}
            y={badgeY + PHONE_BADGE_EMOJI_PX * 0.04}
            fontSize={PHONE_BADGE_EMOJI_PX}
            fontFamily={EMOJI_FONT_FAMILY}
            textAnchor="middle"
            dominantBaseline="central"
          >
            {PHONE_BADGE}
          </text>
        </>
      )}
      {name && (
        <text
          data-testid="subtitle-speaker-name"
          x={name.x}
          y={name.y}
          fontSize={name.fontPx}
          fontFamily={SUBTITLE_FONT_FAMILY}
          fontWeight={SPEAKER_NAME_WEIGHT}
          fill="#fff"
          stroke="#000"
          strokeWidth={outlineWidth(name.fontPx)}
          strokeLinejoin="round"
          paintOrder="stroke"
          dominantBaseline="central"
        >
          {name.text}
        </text>
      )}
    </svg>
  )
}

/** An emoji sprite with the die-cut white border, posed as the burn draws it. */
function StickerSprite({ emoji, pose, scale, testId }: { emoji: string; pose: StickerPose; scale: number; testId: string }) {
  // The die-cut white border, approximated with hard white shadows on every side.
  // The shadows sit inside the scaled element, so they shrink with the sprite as the burn's do.
  const o = cqw(STICKER_OUTLINE_PX)
  return (
    <span
      className={styles.sticker}
      data-testid={testId}
      style={{
        left: `${pose.x * 100}%`,
        top: `${pose.y * 100}%`,
        fontFamily: EMOJI_FONT_FAMILY,
        fontSize: cqw(STICKER_EMOJI_PX),
        transform: `translate(-50%, -50%) rotate(${pose.rotation}deg) scale(${pose.scale * scale})`,
        opacity: pose.opacity ?? 1,
        filter: [
          `drop-shadow(${o} 0 0 #fff)`,
          `drop-shadow(-${o} 0 0 #fff)`,
          `drop-shadow(0 ${o} 0 #fff)`,
          `drop-shadow(0 -${o} 0 #fff)`,
          `drop-shadow(0 ${cqw(8)} ${cqw(12)} rgba(0,0,0,0.35))`,
        ].join(' '),
      }}
    >
      {emoji}
    </span>
  )
}

/** A line's image and its credit, where and how big the burn draws them. */
function LineImageBox({ image, measure }: { image: CueImage; measure: MeasureText }) {
  const url = useObjectUrl(image.blob)
  const slot = LINE_IMAGE_SLOT
  const credit = wrapCredit(image.credit, slot.width, text => measure(text, CREDIT_FONT))
  const box = layoutLineImage(image.width, image.height, credit.length, slot)
  return (
    <>
      {url && (
        <img
          className={styles.lineImage}
          data-testid="subtitle-line-image"
          alt=""
          src={url}
          style={{
            left: `${(box.image.x / LINE_IMAGE_FRAME.width) * 100}%`,
            top: `${(box.image.y / LINE_IMAGE_FRAME.height) * 100}%`,
            width: cqw(box.image.width),
            height: cqw(box.image.height),
            borderRadius: cqw(LINE_IMAGE_RADIUS),
          }}
        />
      )}
      {credit.map((line, i) => (
        <span
          key={i}
          className={styles.lineImageCredit}
          data-testid="subtitle-line-image-credit"
          style={{
            left: `${(box.creditCenterX / LINE_IMAGE_FRAME.width) * 100}%`,
            top: `${((box.creditTop + i * box.creditLineHeight) / LINE_IMAGE_FRAME.height) * 100}%`,
            fontFamily: SUBTITLE_FONT_FAMILY,
            fontSize: cqw(CREDIT_FONT_PX),
            lineHeight: cqw(box.creditLineHeight),
            WebkitTextStroke: `${cqw(outlineWidth(CREDIT_FONT_PX))} #000`,
          }}
        >
          {line}
        </span>
      ))}
    </>
  )
}

/**
 * Cheap DOM/CSS mirror of the burned-in subtitle: the same outlined text,
 * line breaks and sizes (scaled to the preview's width), at the same
 * vertical percent. Cues go through the same styleCues as the burn, so the first shot's hook style
 * and its 0 s start show here too. Lets the user see where the subtitle
 * will land without re-running the expensive burn-in on every change.
 */
export default function SubtitleOverlayPreview({
  cues,
  position,
  currentTime,
  hook,
  firstShotDuration = null,
  firstClipDuration = firstShotDuration,
  fairies,
}: SubtitleOverlayPreviewProps) {
  const measure = useMemo(() => createCanvasMeasure(), [])
  const hookStyle = hook?.style ?? false
  const styled = useMemo(
    () => styleCues(cues, firstShotDuration, hookStyle),
    [cues, firstShotDuration, hookStyle],
  )
  const cue = styled.find(c => currentTime >= c.start && currentTime < c.end)
  const isThinking = Boolean(cue && isThought(hook, cue.id))
  const isSpoken = Boolean(cue && speakerOf(hook, cue.id)) && !isThinking
  // 今日のフレーズ is painted only on the user's own lines, not the other side's.
  const phrase = isSpoken ? undefined : hook?.phrase
  const layout = useMemo(
    // No emoji in any cue's text: they are drawn as stickers and fairies instead.
    () => {
      if (!cue) return null
      const shown = displayedCue(cue, hook)
      return layoutCue({ ...shown, en: stripStickers(shown.en) }, measure, { speaker: isSpoken, thought: isThinking, phrase })
    },
    [cue, measure, isSpoken, isThinking, phrase, hook],
  )
  // As burned: only translated cues count, and it shows over the window placeSticker gives it.
  const stickerOpening = hook?.opening ?? null
  const stickerMotion = hook?.stickerMotion
  const stickerRoute = hook?.stickerRoute
  const stickerPlacement = hook?.sticker
  const sticker = useMemo(
    () => placeSticker(styled, { sticker: stickerPlacement, stickerMotion, stickerRoute, opening: stickerOpening }, firstShotDuration, firstClipDuration),
    [styled, stickerPlacement, stickerMotion, stickerRoute, stickerOpening, firstShotDuration, firstClipDuration],
  )
  const showSticker = sticker !== null && currentTime >= sticker.start && currentTime < sticker.end
  const pose = sticker && (sticker.path ? sticker.path(currentTime) : { ...sticker.home, scale: 1 })

  // As burned: only a translated cue shows its image.
  const lineImage = cue && cue.ja !== null ? hook?.lineImages?.find(i => i.cueId === cue.id) : undefined

  // 相手のセリフ: tinted, in a speech bubble with the other person's icon above it.
  const speaker = cue && isSpoken ? speakerOf(hook, cue.id) : undefined
  // 心の声: paler and a little slanted, in a cloud.
  const cloud = layout?.cloud
  const spokenColor = cloud ? { color: THOUGHT_TEXT_COLOR, fontStyle: 'italic' as const } : speaker ? { color: SPEAKER_TEXT_COLOR } : undefined
  const bubble = speaker ? layout?.bubble : undefined
  const phone = cue ? onPhone(hook, cue.id) : false
  // 状況のラベル: in line 1's image's place, as burned.
  const sceneText = cue && cue.ja !== null ? sceneOf(hook, cue.id) : undefined
  const sceneLabel = sceneText ? layoutSceneLabel(sceneText, measure) : null
  const speakerName = bubble ? layoutSpeakerName(cue ? speakerNameOf(hook, cue.id) : undefined, bubble, phone, measure) : null

  const cuePosition = cue && layout
    ? safeSubtitlePosition(subtitlePositionOf(cue, position, { position: hook?.position ?? position, lineImages: hook?.lineImages, scene: hook?.scene, question: hook?.question }), layout.height)
    : null

  // The cue box's top on the 1920px frame, as burned (the label's place is worked out from it).
  const cueTop = cuePosition !== null && layout ? subtitleY(cuePosition, SUBTITLE_VIDEO_HEIGHT, layout.height) : 0

  const cueBox = cue && layout && cuePosition !== null && (
    <div
      className={styles.wrapper}
      style={{
        top: `${cuePosition}%`,
        width: cqw(bubble || cloud ? SUBTITLE_REFERENCE_WIDTH : SUBTITLE_TEXT_WIDTH),
        padding: cloud
          ? `${cqw(cloud.textTop)} 0 ${cqw(layout.height - cloud.top - cloud.height + CLOUD_PAD_Y)}`
          : bubble
            ? `${cqw(bubble.textTop)} 0 ${cqw(layout.height - bubble.top - bubble.height + BUBBLE_BORDER + BUBBLE_PAD_Y)}`
            : `${cqw(SUBTITLE_PADDING_Y)} 0`,
      }}
      data-testid="subtitle-overlay-box"
      data-variant={cue.variant}
    >
      {cloud && <ThoughtCloudArt cloud={cloud} height={layout.height} />}
      {bubble && speaker && <SpeakerBubbleArt bubble={bubble} icon={speaker} height={layout.height} phone={phone} name={speakerName} />}
      <p className={styles.en} style={{ ...blockStyle(layout.en), ...spokenColor }}>
        <BlockLines block={layout.en} />
      </p>
      {layout.ja && (
        <p className={styles.ja} style={{ ...blockStyle(layout.ja), ...spokenColor, marginTop: cqw(SUBTITLE_BLOCK_GAP) }}>
          <BlockLines block={layout.ja} />
        </p>
      )}
      {sceneLabel && (
        <span
          className={styles.scene}
          data-testid="subtitle-scene"
          style={{
            top: cqw(SCENE_LABEL_Y - cueTop + SCENE_SHADOW_ROOM),
            width: cqw(sceneLabel.width),
            height: cqw(SCENE_PILL_HEIGHT),
            fontFamily: SUBTITLE_FONT_FAMILY,
            borderRadius: cqw(SCENE_PILL_HEIGHT / 2),
            background: SCENE_FILL,
          }}
        >
          <span
            className={styles.sceneTag}
            style={{
              left: cqw(SCENE_TAG_INSET),
              top: cqw(SCENE_TAG_INSET),
              width: cqw(sceneLabel.tagWidth),
              height: cqw(SCENE_TAG_HEIGHT),
              lineHeight: cqw(SCENE_TAG_HEIGHT),
              fontSize: cqw(SCENE_TAG_FONT_PX),
              borderRadius: cqw(SCENE_TAG_HEIGHT / 2),
              background: SCENE_TAG_FILL,
              color: SCENE_TAG_COLOR,
            }}
          >
            {SCENE_TAG}
          </span>
          <span
            className={styles.sceneText}
            style={{ left: cqw(sceneLabel.textLeft), lineHeight: cqw(SCENE_PILL_HEIGHT), fontSize: cqw(sceneLabel.fontPx) }}
          >
            {sceneLabel.text}
          </span>
        </span>
      )}
    </div>
  )

  const stickerBox = showSticker && sticker && pose && (
    <StickerSprite emoji={sticker.emoji} pose={pose} scale={1} testId="subtitle-sticker" />
  )

  const activeFairies = (fairies ?? []).filter(f => currentTime >= f.start && currentTime < f.end)
  const fairyBoxes = activeFairies.map(f => (
    <StickerSprite key={f.key} emoji={f.emoji} pose={f.path(currentTime)} scale={f.scale} testId="subtitle-fairy" />
  ))

  // The canvas is sized in device px from the preview's own size, and redrawn when the playhead or the plan moves.
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const [size, setSize] = useState({ width: 0, height: 0 })
  const showCanvas = showSticker || activeFairies.length > 0
  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(([entry]) => {
      const dpr = window.devicePixelRatio || 1
      const { width, height } = entry.contentRect
      setSize(prev => {
        const next = { width: Math.round(width * dpr), height: Math.round(height * dpr) }
        return prev.width === next.width && prev.height === next.height ? prev : next
      })
    })
    observer.observe(canvas)
    return () => observer.disconnect()
  }, [showCanvas])
  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas || size.width === 0) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    // Assigning a size also clears and resets the canvas, so only do it when it changed.
    if (canvas.width !== size.width) canvas.width = size.width
    if (canvas.height !== size.height) canvas.height = size.height
    ctx.clearRect(0, 0, size.width, size.height)
    if (showSticker && sticker) drawSparkles(ctx, sticker.sparkles, currentTime, size.width, size.height)
    for (const f of activeFairies) drawSparkles(ctx, f.sparkles, currentTime, size.width, size.height)
    // activeFairies is derived from [fairies, currentTime]
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentTime, sticker, showSticker, fairies, size])

  const question = hook?.question
  if (!cueBox && !showCanvas && !question) return null
  return (
    <>
      {question && <QuestionCardBox plan={question} measure={measure} sinceStart={firstShotDuration !== null ? currentTime : null} />}
      {lineImage && <LineImageBox key={lineImage.cueId} image={lineImage} measure={measure} />}
      {cueBox}
      {showCanvas && <canvas ref={canvasRef} className={styles.sparkles} />}
      {stickerBox}
      {fairyBoxes}
    </>
  )
}

/**
 * 質問カード: drawn on a canvas the size the burn's image is, with the
 * same drawing, at its place on the frame. It pops in over its first
 * moments when the preview is at the video's start (`sinceStart`).
 */
function QuestionCardBox({ plan, measure, sinceStart }: { plan: QuestionCardPlan; measure: MeasureText; sinceStart: number | null }) {
  const layout = useMemo(() => layoutQuestionCard(plan, measure), [plan, measure])
  const canvasRef = useRef<HTMLCanvasElement>(null)
  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas || /jsdom/.test(navigator.userAgent)) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    canvas.width = layout.width
    canvas.height = layout.height
    ctx.clearRect(0, 0, layout.width, layout.height)
    drawQuestionCard(ctx, layout)
  }, [layout])
  const pop = sinceStart === null ? { scale: 1, opacity: 1 } : questionPop(sinceStart)
  return (
    <canvas
      ref={canvasRef}
      data-testid="subtitle-question"
      aria-label={plan.text}
      style={{
        position: 'absolute',
        left: 0,
        top: `${(QUESTION_CARD_Y / SUBTITLE_VIDEO_HEIGHT) * 100}%`,
        width: cqw(layout.width),
        height: cqw(layout.height),
        pointerEvents: 'none',
        transformOrigin: `${cqw(layout.tip.x)} ${cqw(layout.tip.y)}`,
        transform: pop.scale === 1 ? undefined : `scale(${pop.scale})`,
        opacity: pop.opacity,
      }}
    />
  )
}
