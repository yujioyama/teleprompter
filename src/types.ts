import type { HeardVoice } from './utils/voiceEffects'
import type { CoverText, VideoType } from '../shared/inbox'
import type { StoredCinemaLook } from '../shared/cinemaLook'

export type { VideoType }

export interface Shot {
  id: string
  text: string
  trimEnabled?: boolean  // undefined = use global setting
  trimPaddingStart?: number  // undefined = use global setting
  trimPaddingEnd?: number    // undefined = use global setting
  /** 間を残す: keep a longer silence after this shot's speech. */
  keepPause?: boolean
  /**
   * 相手のセリフ: the other person's line. Its take is the line said aloud and
   * then listened to in silence; the import puts the voice over the
   * listening (see planHeardShot).
   */
  heard?: boolean
  /** The emoji shown beside a 相手のセリフ line's subtitle; absent for the usual one. */
  speaker?: string
  /** The other person's role, burned small beside the icon (e.g. "Hairdresser"); absent for the icon alone. */
  speakerName?: string
  /** The voice a 相手のセリフ line is given at import; absent for our own. */
  voice?: HeardVoice
  /**
   * 心の声: a line thought, not said. Filmed with the mouth shut while its
   * voice (recorded ahead in the camera app) plays; the import puts that
   * voice, with a little echo, over the thinking face. Never also `heard`.
   */
  thought?: boolean
}

/**
 * 挿入カード: a short full-screen card between two lines ("2 days later").
 * It isn't a line: it sits after shot `afterShotId`, and no line moves.
 */
export interface ScriptCard {
  id: string
  afterShotId: string
  text: string
  /** A CARD_BACKGROUNDS name, or an https image URL; absent for DEFAULT_CARD_BACKGROUND. */
  background?: string
  /** The text in Japanese, small under it; absent for none. */
  ja?: string
}

/** What a card does to the sound; both on when absent. */
export interface CardAudio {
  /** The BGM goes softer and muffled while a card is up. */
  muffle: boolean
  /** A short pop as each card comes up. */
  sound: boolean
}

/** One script line's Japanese subtitle, as Claude sent it with the script. */
export interface LineJapanese {
  /** The English line it was written for. */
  en: string
  ja: string
}

/** The image of one script line. The bytes are on the device (lineImageStore). */
export interface LineImage {
  /** The line it goes with, by its text. */
  en: string
  /** Its key on the device: `url`, or a new id for a picture chosen there. */
  imageId: string
  /** Where to get it again (a restored backup); absent for a picture chosen on the device. */
  url?: string
  /** Shown small under the image; absent when its license asks for none. */
  credit?: string
}

/** The 冒頭カード's words (see Script.opening). */
export interface ScriptOpening {
  text: string
  /** Its Japanese, small under it; absent for none. */
  ja?: string
  /** 今日のフレーズ: the words of `text` the episode teaches (e.g. "I'm down"), set apart in color; absent for none. */
  phrase?: string
}

/** The 質問カード's words (see Script.question). */
export interface ScriptQuestion {
  /** The comment as written: English or Japanese. */
  text: string
  /** Its translation, small under the card; absent for none. */
  translation?: string
}

export interface Script {
  id: string
  title: string
  shots: Shot[]
  /** TikTok caption to post with the video. */
  caption?: string
  /**
   * 一発撮り: the whole script is one shot, recorded in a single take, with
   * one line of it per subtitle (split where the pauses are).
   */
  oneTake?: boolean
  /**
   * The Japanese Claude sent with the script. The subtitle step puts each
   * on the line whose English is still `en`.
   */
  japanese?: LineJapanese[]
  /**
   * Type A (short daily thing) or B (expression-note story). Only labels the
   * video for the weekly comparison; every script gets the opening bars.
   */
  videoType?: VideoType
  /** The film look picked on screen; see filmLookOf for what it means. */
  look?: StoredCinemaLook
  /** Images for some of the lines. With any, the video has no emoji stickers. */
  lineImages?: LineImage[]
  /** A few words on where it happens, shown over line 1 (e.g. "a wrong number"); absent for none. */
  scene?: string
  /**
   * 英語字幕だけ: the lines are read in Japanese and `japanese` holds each
   * line's English; the subtitles show only that English, as the main line.
   */
  translationOnly?: boolean
  /**
   * 冒頭カード: one English sentence typed out over line 1's first frame
   * before line 1 plays (see openingCard.ts). With one, `scene` isn't shown.
   */
  opening?: ScriptOpening
  /**
   * 質問カード: a comment-style card up top for the whole video, answered in
   * free talk (see questionCard.ts). With one, `opening` and `scene` aren't shown.
   */
  question?: ScriptQuestion
  /** The cover's words as Claude sent them, in place of the script's `*…*` and `{…}`; absent for those. */
  cover?: CoverText
  /** 挿入カード between lines; absent for none. Ignored in a 一発撮り script, which is one shot. */
  cards?: ScriptCard[]
  /** How the cards sound; absent for both on. */
  cardAudio?: CardAudio
  createdAt: string
  updatedAt: string
}
