import type { AppSettings } from '../hooks/useSettings'
import type { SubtitleCue } from './subtitleCues'
import type { CueVariant } from './subtitleLayout'
import { SUBTITLE_POSITION_BOTTOM, type SubtitlePosition } from './subtitlePosition'
import { DEFAULT_STICKER_PLACEMENT, type StickerPlacement } from './subtitleSticker'
import { DEFAULT_STICKER_MOTION, type StickerMotion } from './stickerMotion'
import type { FairyAppearance } from './fairyPlan'
import type { MidZoomSegment } from './midZoom'
import type { CueImage } from './lineImages'
import type { CueSpeaker } from './speakers'
import type { CueScene } from './sceneLabel'
import type { OpeningCardPlan } from './openingCard'
import type { QuestionCardPlan } from './questionCard'
import { LETTERBOX, openingEnd, openingLookFor, type OpeningLook } from './openingLook'
import type { CinemaLook } from '../../shared/cinemaLook'

/**
 * Most viewers decide within the first second or two whether to keep
 * watching, so the first shot gets a "hook" treatment. Which cues get it is
 * decided here, once, on the joined video's timeline, and the preview and
 * both burn paths (per shot, whole video) all go through it so they agree.
 */

export type StyledCue = SubtitleCue & { variant: CueVariant }

/**
 * Where a cue's subtitle is centered: down on the chest when its line has an
 * image, which goes above the head; else at the hook position for a hook cue
 * and at `position` for the rest.
 */
export function subtitlePositionOf(
  cue: StyledCue,
  position: SubtitlePosition,
  hook: Pick<HookOptions, 'position' | 'lineImages' | 'scene' | 'question'>,
): SubtitlePosition {
  // The 質問カード is up top the whole video: every line goes on the chest.
  if (hook.question) return SUBTITLE_POSITION_BOTTOM
  // The 状況のラベル takes line 1's image's place, so line 1 goes on the chest as with one.
  if (hook.lineImages?.some(image => image.cueId === cue.id) || hook.scene?.cueId === cue.id) return SUBTITLE_POSITION_BOTTOM
  return cue.variant === 'hook' ? hook.position : position
}

/** How far the first shot has zoomed in by its end. */
export type PunchInZoom = 1.15 | 1.25 | 1.35 | 1.5
export const PUNCH_IN_ZOOMS: PunchInZoom[] = [1.15, 1.25, 1.35, 1.5]
/**
 * 'in': starts at 1x and pushes in. 'out': the first frame is already
 * zoomed in, so the feed's first frame is a close-up, and it pulls back.
 */
export type ZoomDirection = 'in' | 'out'
/** Seconds the zoom takes to move; null = all the way to the first shot's end. */
export type PunchInDuration = 0.6 | 1.2 | null

export interface PunchIn {
  zoom: PunchInZoom
  direction: ZoomDirection
  /** Seconds into the first shot when the zoom starts. */
  at: number
  duration: PunchInDuration
}

export interface HookOptions {
  /** Hook style for the first shot's cues, the first one from 0 s. */
  style: boolean
  /** 0-100, where hook cues are centered. */
  position: SubtitlePosition
  /** The first shot's zoom in; null = off. */
  punchIn: PunchIn | null
  /** Where the first shot's emoji sticker goes (default: chest). */
  sticker?: StickerPlacement
  /** How the sticker travels during the first shot (default: おまかせ). */
  stickerMotion?: StickerMotion
  /** Re-rolls the sticker's route (ルートを変える); 0 by default. */
  stickerRoute?: number
  /** Mid-video cameos and the finale (default: on). */
  fairies?: boolean
  /** Peaks drift in and the punchline punches in (中盤のズーム, default: on). */
  midZoom?: boolean
  /** The opening look (black bars); null/absent = none. */
  opening?: OpeningLook | null
  /** The film look stays on after the bars (default: off). */
  lookThrough?: boolean
  /** The film look's strength, 0-1 (default: 1). */
  lookStrength?: number
  /** Each line's image, on the cue that times it (see withLineImages); default none. */
  lineImages?: CueImage[]
  /** The 相手のセリフ cues and the icon beside each (see withSpeakers); default none. */
  speakers?: CueSpeaker[]
  /** 心の声: the cues drawn in a thought cloud; absent for none. */
  thoughts?: string[]
  /** 状況のラベル, over line 1 (see withScene); default none. */
  scene?: CueScene
  /**
   * 冒頭カード, typed over line 1's first frame before it (see openingCard.ts):
   * the burn puts it in ahead of the first shot, after the cover. Absent for none.
   */
  openingCard?: OpeningCardPlan
  /** 質問カード, up top for the whole video (see withQuestion); absent for none. */
  question?: QuestionCardPlan
  /** 今日のフレーズ (the 冒頭カード's): painted pink in the user's own English lines wherever it's said (not 相手のセリフ); absent for none. */
  phrase?: string
}

export type HookSettings = Pick<
  AppSettings,
  | 'hookStyleEnabled'
  | 'hookPosition'
  | 'punchInEnabled'
  | 'punchInZoom'
  | 'punchInDirection'
  | 'punchInAt'
  | 'punchInDuration'
  | 'stickerPlacement'
  | 'stickerMotion'
  | 'stickerRoute'
  | 'fairyEnabled'
  | 'midZoomEnabled'
  | 'cinemaLookThrough'
  | 'cinemaLookStrength'
>

/**
 * A 一発撮り take has no shots in the middle to fly fairies over or zoom on
 * (and its punchline is a line, not a cut), so those two are left out.
 */
export function oneTakeHookSettings(settings: HookSettings): HookSettings {
  return { ...settings, fairyEnabled: false, midZoomEnabled: false }
}

export function hookOptionsOf(settings: HookSettings): HookOptions {
  return {
    style: settings.hookStyleEnabled,
    position: settings.hookPosition,
    punchIn: settings.punchInEnabled
      ? {
          zoom: settings.punchInZoom,
          direction: settings.punchInDirection,
          at: settings.punchInAt,
          duration: settings.punchInDuration,
        }
      : null,
    sticker: settings.stickerPlacement ?? DEFAULT_STICKER_PLACEMENT,
    stickerMotion: settings.stickerMotion ?? DEFAULT_STICKER_MOTION,
    stickerRoute: settings.stickerRoute ?? 0,
    fairies: settings.fairyEnabled ?? true,
    midZoom: settings.midZoomEnabled ?? true,
    lookThrough: settings.cinemaLookThrough ?? false,
    lookStrength: settings.cinemaLookStrength ?? 1,
  }
}

/**
 * Every script gets the opening look instead of the zoom, timed from
 * `cues` (as edited) and kept clear of them where they're shown: at the
 * hook position with the hook style, else at `position`, the subtitles'.
 * `look` is the film look under the bars (none when absent); the hook's
 * lookThrough and lookStrength say whether it outlasts them, and how strong.
 */
export function withOpening(
  hook: HookOptions,
  cues: SubtitleCue[],
  position: SubtitlePosition,
  look?: CinemaLook | null,
): HookOptions {
  // 相手のセリフ cues are taller (bubble and icon): withSpeakers goes first.
  const spoken = new Set((hook.speakers ?? []).map(s => s.cueId))
  const opening = openingLookFor(cues, hook.style ? hook.position : position, look ?? null, undefined, spoken, new Set(hook.thoughts ?? []))
  // Bars alone have no color to keep on or soften.
  const graded = opening.grade ? { ...opening, through: hook.lookThrough ?? false, strength: hook.lookStrength ?? 1 } : opening
  return { ...hook, punchIn: null, opening: graded }
}

// A cue starting where the second shot does is not in the first one.
const EPSILON = 1e-6

export function startsInFirstShot(start: number, firstShotDuration: number): boolean {
  return start < firstShotDuration - EPSILON
}

/**
 * Mark the cues that start within the first shot (`firstShotDuration`
 * seconds, on the joined timeline) as hook cues, including one that runs on
 * into the next shot, so it doesn't change style midway once cut per shot.
 * The earliest hook cue is moved to start at 0: cues transcribed from the
 * audio begin when the talking does, and the feed's first frame (and the
 * cover) should already show the text.
 */
export function styleCues(
  cues: SubtitleCue[],
  firstShotDuration: number | null,
  hookStyle: boolean,
): StyledCue[] {
  const isHook = (c: SubtitleCue) =>
    hookStyle && firstShotDuration !== null && startsInFirstShot(c.start, firstShotDuration)
  // The earliest is picked among all cues, untranslated ones included; fine,
  // because every burn waits for all cues to be translated.
  let earliest = -1
  cues.forEach((c, i) => {
    if (isHook(c) && (earliest < 0 || c.start < cues[earliest].start)) earliest = i
  })
  return cues.map((c, i) => ({
    ...c,
    start: i === earliest ? 0 : c.start,
    variant: isHook(c) ? 'hook' : 'normal',
  }))
}

/** The zoom is about (50%, 40%) of the frame: roughly where the face is. */
export const ZOOM_ANCHOR_Y = 0.4

type PunchInMotion = Pick<PunchIn, 'zoom' | 'at'> & { direction?: ZoomDirection; duration?: PunchInDuration }

/**
 * When the zoom stops moving: `duration` seconds after `at`, but never past
 * the first shot's end (`until`); without a duration, at `until`.
 */
export function punchInEnd(punchIn: PunchInMotion, until: number): number {
  return punchIn.duration == null ? until : Math.min(until, punchIn.at + punchIn.duration)
}

/**
 * Smoothstep: eases the zoom out of the hold and into its stop. A linear
 * move starts and stops at full speed, which reads as a jerk on the short
 * (速い, 普通) moves. punchInFilter writes the same curve for ffmpeg.
 */
export function easeZoom(progress: number): number {
  return progress * progress * (3 - 2 * progress)
}

/**
 * How far the picture is zoomed at `t` seconds during the first shot (which
 * ends at `until`; from there on it is 1x).
 * - 'in': 1x until `at`, then an eased push in that reaches `zoom` at
 *   punchInEnd and holds it until the cut drops it back to 1x.
 * - 'out': `zoom` from the first frame until `at`, then an eased pull back
 *   that reaches 1x at punchInEnd, so the cut changes nothing.
 */
export function punchInScale(t: number, punchIn: PunchInMotion, until: number): number {
  if (t >= until) return 1
  const out = punchIn.direction === 'out'
  if (t < punchIn.at) return out ? punchIn.zoom : 1
  const end = punchInEnd(punchIn, until)
  const progress = easeZoom(Math.min(1, (t - punchIn.at) / (end - punchIn.at)))
  return out ? punchIn.zoom - (punchIn.zoom - 1) * progress : 1 + (punchIn.zoom - 1) * progress
}

/** Seconds past the first shot's end that frame-accurate time still matters, so the cut back to 1x lands. */
const FRAME_FOLLOW_TAIL = 0.1

/** Seconds around a fairy that frame-accurate time matters, for its sparkles to fade in and out. */
const FAIRY_FOLLOW_MARGIN = 0.1

/**
 * Whether the preview needs frame-accurate time at `t`: while the first
 * shot animates (the zoom, or the sticker, which always has sparkles) and
 * the playhead is in (or just past) it, until `stickerEnd` when the sticker
 * stays on past it (placeSticker), and around each fairy. Elsewhere
 * the normal timeupdate rate is enough, so per-frame re-renders are skipped.
 */
export function followsFrames(
  t: number,
  hook: HookOptions,
  firstShotDuration: number | null,
  fairies: FairyAppearance[] = [],
  midZoom: MidZoomSegment[] = [],
  stickerEnd: number | null = null,
): boolean {
  const stickerAnimates = hook.sticker !== 'off'
  const inFirstShot = (hook.punchIn !== null || stickerAnimates || Boolean(hook.opening)) && firstShotDuration !== null && t < firstShotDuration + FRAME_FOLLOW_TAIL
  const withSticker = stickerAnimates && stickerEnd !== null && t < stickerEnd + FRAME_FOLLOW_TAIL
  // A drift moves all through its shot; a punch only changes at its cut.
  const zooming = midZoom.some(s =>
    s.kind === 'drift'
      ? s.start - FRAME_FOLLOW_TAIL <= t && t <= s.end + FRAME_FOLLOW_TAIL
      : Math.abs(t - s.start) <= FRAME_FOLLOW_TAIL,
  )
  return inFirstShot || withSticker || zooming || fairies.some(f => f.start - FAIRY_FOLLOW_MARGIN <= t && t <= f.end + FAIRY_FOLLOW_MARGIN)
}

/** The punch-in a video gets and until when (the first shot's end). */
export interface PunchInPlan {
  punchIn: PunchIn
  until: number
}

/** Only a video starting with the first shot (`firstShotDuration` set) gets the punch-in. */
export function punchInPlan(hook: HookOptions, firstShotDuration: number | null): PunchInPlan | null {
  return hook.punchIn && firstShotDuration !== null ? { punchIn: hook.punchIn, until: firstShotDuration } : null
}

/**
 * Only a video starting with the first shot gets the opening look, moved
 * earlier when needed so it has finished by the first shot's end: it's
 * drawn on that shot alone, and would snap off at the cut.
 * A film look kept to the end (`through`) is the exception: any other shot
 * gets it too, with the bars already gone, so the color runs unbroken.
 */
export function openingPlan(hook: HookOptions, firstShotDuration: number | null): OpeningLook | null {
  if (!hook.opening) return null
  if (firstShotDuration === null) {
    return hook.opening.grade && hook.opening.through ? { ...hook.opening, at: -LETTERBOX.duration, height: 0 } : null
  }
  const late = openingEnd(hook.opening) - firstShotDuration
  return late > 0 ? { ...hook.opening, at: Math.max(0, hook.opening.at - late) } : hook.opening
}

/** Whether a video starting with the first shot needs an encode even without subtitles. */
export function hasFirstShotExtras(hook: HookOptions, firstShotDuration: number | null): boolean {
  return punchInPlan(hook, firstShotDuration) !== null || openingPlan(hook, firstShotDuration) !== null
}
