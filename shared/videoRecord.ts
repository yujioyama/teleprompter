import { z } from 'zod'
import { CINEMA_LOOKS } from './cinemaLook.js'

// How a saved video was made, so the weekly analysis can tell which videos
// used which opening and pacing. The app sends one on 保存する; Claude reads
// them through the connector (list_video_records).
export const videoRecordSchema = z.object({
  scriptId: z.string().min(1).max(100),
  title: z.string().max(200),
  /** Line 1 as heard: no *emphasis* markers, no emoji (the Obsidian `hook`). */
  hookLine: z.string().max(1_000),
  /** ISO timestamp of the save. */
  savedAt: z.string().max(40),
  /** ISO time a reserved post goes out; absent when it went out at once or was only saved. */
  postAt: z.string().max(40).optional(),
  durationSec: z.number().nonnegative(),
  shotCount: z.number().int().nonnegative(),
  effects: z.object({
    hookStyle: z.boolean(),
    /** 0-100, where the hook cues are centered. */
    hookPosition: z.number(),
    /** The first shot's zoom; null = off. */
    zoom: z
      .object({
        scale: z.number(),
        direction: z.enum(['in', 'out']),
        at: z.number(),
        duration: z.number().nullable(),
      })
      .nullable(),
    /** The first shot's sticker; null = none shown. */
    sticker: z.object({ emoji: z.string().max(40), placement: z.string().max(20), motion: z.string().max(20) }).nullable(),
    fairies: z.object({ enabled: z.boolean(), cameoEmojis: z.array(z.string().max(40)).max(20), finale: z.boolean() }),
    subtitles: z.object({ burned: z.boolean(), japanese: z.boolean() }),
    bgm: z.object({ trackId: z.string().max(100), title: z.string().max(200), volume: z.number() }).nullable(),
    voicePreset: z.string().max(20),
    /** The cuts the 結合 was made with; null for a 結合 from before they were kept. */
    trim: z
      .object({
        firstStart: z.number(),
        start: z.number(),
        end: z.number(),
        lastEnd: z.number(),
        /** How many shots had 間を残す on. */
        pauseShots: z.number().int().nonnegative(),
      })
      .nullable(),
    /** Peaks drifted in and the punchline punched in (中盤のズーム); absent on records from before it. */
    midZoom: z.boolean().optional(),
    /** 一発撮り: recorded in one take, subtitled line by line; absent on records from before it. */
    oneTake: z.boolean().optional(),
    /** Type A (2021-style daily thing) or B (expression-note story); absent = untyped or before 2026-11-02. */
    videoType: z.enum(['A', 'B']).optional(),
    /**
     * The opening (letterbox = black bars; colorPop = color filled in at line 1's keyword, Type B before 2026-11-03);
     * null = none, absent = before it. `look` is the film look graded under the bars; null = none, absent = before it.
     */
    opening: z
      .object({ kind: z.enum(['letterbox', 'colorPop']), at: z.number(), look: z.enum(CINEMA_LOOKS).nullable().optional() })
      .nullable()
      .optional(),
    /** How many line images were shown (that video has no sticker or fairies); absent = none, or before them. */
    lineImages: z.number().int().positive().optional(),
    /** 挿入カード: each card's text and the line it came after (from 1); absent = none, or before them. */
    cards: z.array(z.object({ afterLine: z.number().int().positive(), text: z.string().max(100) })).max(20).optional(),
    /** 心の声: the lines (from 1) thought rather than said; absent = none, or before them. */
    thought: z.array(z.number().int().positive()).max(300).optional(),
    /** 質問カード: a comment card stayed up top the whole video (English free talk); absent = none, or before it. */
    question: z.boolean().optional(),
  }),
})

export type VideoRecord = z.infer<typeof videoRecordSchema>
export type TrimRecord = NonNullable<VideoRecord['effects']['trim']>

export function parseVideoRecord(value: unknown): VideoRecord | null {
  const result = videoRecordSchema.safeParse(value)
  return result.success ? result.data : null
}
