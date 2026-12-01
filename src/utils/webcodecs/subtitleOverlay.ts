import type { VideoSample } from 'mediabunny'
import { punchInScale, type PunchInPlan } from '../subtitleHook'
import { midZoomScale, type MidZoomSegment } from '../midZoom'
import { STICKER_SHADOW } from '../subtitleSticker'
import type { StickerPath } from '../stickerMotion'
import { drawSparkles, type Sparkle } from '../sparkles'
import { drawOpening, drawZoomed } from './pictureEffects'
import { openingActive, type OpeningLook } from '../openingLook'
import { questionPop } from '../questionCard'

export interface SubtitleOverlay {
  start: number
  end: number
  image: Blob
  /** Top edge of the image in the output frame (unused for a sprite). */
  y: number
  /**
   * The 質問カード's pop: from its start it grows out of (x, y), in the
   * image's own px, and fades in (see questionPop). Absent for none.
   */
  pop?: { x: number; y: number; duration: number }
  /**
   * A sticker sprite, travelling or still, or a fairy: `image` is its upright
   * sprite, drawn centered on path(t) with its pose's turn and size, over
   * `shadow` kept below it.
   * `scale` multiplies the pose's size (a fairy is a small cameo) and the
   * pose's opacity fades the shadow and sprite; `sparkles` are drawn under both.
   */
  sprite?: {
    shadow: Blob
    path: StickerPath
    /** Sprite px per px at its normal size. */
    resolution: number
    /** Size multiplier on the pose's, default 1. */
    scale?: number
    sparkles?: Sparkle[]
  }
}

type Ctx = OffscreenCanvasRenderingContext2D

/** Draw `bitmap` centered on (x, y), turned by `rotation` degrees and scaled by `scale`. */
function drawTurned(ctx: Ctx, bitmap: ImageBitmap, x: number, y: number, rotation: number, scale: number) {
  ctx.save()
  ctx.translate(x, y)
  ctx.rotate((rotation * Math.PI) / 180)
  ctx.scale(scale, scale)
  ctx.drawImage(bitmap, -bitmap.width / 2, -bitmap.height / 2)
  ctx.restore()
}

export interface OverlayOptions {
  /** The first shot's zoom in and when it ends; null = never zoom. */
  punchIn?: PunchInPlan | null
  /** The peaks' and the punchline's zoom, in this video's own timeline. */
  midZoom?: MidZoomSegment[]
  /** The opening look (black bars and the picked look); null = none. */
  opening?: OpeningLook | null
}

export interface OverlayProcess {
  /** Mediabunny `video.process`: zooms the frame and composites the active cues onto it. */
  process: (sample: VideoSample) => VideoSample | OffscreenCanvas
  dispose: () => void
}

/**
 * Build a Mediabunny `video.process` callback that composites each cue's
 * pre-rendered PNG at (centered, its y) during [start, end), in the frame's
 * own timeline, over the picture with the first shot's zoom in, and the
 * travelling sticker's sprite at each frame's pose (under its sparkles, at
 * its own scale and faded by the pose's opacity). Only the
 * picture is zoomed, the subtitles keep their size. Frames with no
 * active cue and no zoom are passed through untouched. Mediabunny calls this
 * after resizing to the output size. Call `dispose` once the conversion ends
 * to release the decoded images.
 */
export async function createOverlayProcess(
  overlays: SubtitleOverlay[],
  { punchIn = null, midZoom = [], opening = null }: OverlayOptions = {},
): Promise<OverlayProcess> {
  const bitmaps = await Promise.all(overlays.map(o => createImageBitmap(o.image)))
  const shadows = await Promise.all(overlays.map(o => (o.sprite ? createImageBitmap(o.sprite.shadow) : null)))
  const cues = overlays.map((o, i) => ({ start: o.start, end: o.end, y: o.y, bitmap: bitmaps[i], shadow: shadows[i], sprite: o.sprite, pop: o.pop }))
  let canvas: OffscreenCanvas | null = null
  let ctx: OffscreenCanvasRenderingContext2D | null = null

  return {
    process: (sample: VideoSample) => {
      // Midpoint of the frame, so a cue boundary that falls exactly on a
      // frame edge doesn't flicker on for a single extra frame.
      const t = sample.timestamp + sample.duration / 2
      const active = cues.filter(c => t >= c.start && t < c.end)
      const scale = punchIn && t < punchIn.until ? punchInScale(t, punchIn.punchIn, punchIn.until) : midZoomScale(t, midZoom)
      const opens = openingActive(t, opening)
      if (active.length === 0 && scale === 1 && !opens) return sample
      const width = sample.displayWidth
      const height = sample.displayHeight
      if (!canvas || canvas.width !== width || canvas.height !== height) {
        canvas = new OffscreenCanvas(width, height)
        ctx = canvas.getContext('2d')
        if (!ctx) throw new Error('OffscreenCanvas 2D context unavailable')
        // For the zoom's upscale of the picture.
        ctx.imageSmoothingQuality = 'high'
      }
      drawZoomed(ctx!, sample, scale, width, height)
      if (opens) drawOpening(ctx!, t, opening, width, height)
      for (const cue of active) {
        if (cue.sprite && cue.shadow) {
          const pose = cue.sprite.path(t)
          // Under the sprite, not faded with it, and still there while it is shrunk away.
          if (cue.sprite.sparkles) drawSparkles(ctx!, cue.sprite.sparkles, t, width, height)
          const size = pose.scale * (cue.sprite.scale ?? 1)
          const scale = size / cue.sprite.resolution
          if (scale <= 0) continue
          const x = pose.x * width
          const y = pose.y * height
          ctx!.globalAlpha = pose.opacity ?? 1
          drawTurned(ctx!, cue.shadow, x, y + STICKER_SHADOW.offsetY * size, pose.rotation, scale)
          drawTurned(ctx!, cue.bitmap, x, y, pose.rotation, scale)
          ctx!.globalAlpha = 1
        } else if (cue.pop && t - cue.start < cue.pop.duration) {
          const { scale, opacity } = questionPop(t - cue.start)
          const left = Math.round((width - cue.bitmap.width) / 2)
          const x = left + cue.pop.x
          const y = cue.y + cue.pop.y
          ctx!.save()
          ctx!.globalAlpha = opacity
          ctx!.translate(x, y)
          ctx!.scale(scale, scale)
          ctx!.drawImage(cue.bitmap, left - x, cue.y - y)
          ctx!.restore()
        } else {
          ctx!.drawImage(cue.bitmap, Math.round((width - cue.bitmap.width) / 2), cue.y)
        }
      }
      return canvas
    },
    dispose: () => {
      bitmaps.forEach(b => b.close())
      shadows.forEach(b => b?.close())
    },
  }
}
