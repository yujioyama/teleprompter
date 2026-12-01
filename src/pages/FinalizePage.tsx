import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import { useScripts } from '../hooks/useScripts'
import { listShotVideos } from '../utils/shotVideoStore'
import { listShotAnalyses, updateShotAnalysis, type ShotAnalysis } from '../utils/shotAnalysisStore'
import {
  burnedForSubtitles,
  combinedClipsSignature,
  combinedForTakes,
  loadFinalizeProgress,
  updateFinalizeProgress,
  type FinalizeProgress,
  type SavedBurn,
  type SavedCombinedClip,
  type SavedSubtitles,
} from '../utils/finalizeProgressStore'
import { ShotEncodeCache, blobId } from '../utils/shotEncodeCache'
import { burnRequestsWithOpening, burnSubtitlesByShot, normalizeRequest, shotBurnRequests, type BurnCover, type ShotClip } from '../utils/shotEncoding'
import { useOpeningCard } from '../hooks/useOpeningCard'
import { openingCoverPng } from '../utils/webcodecs/openingClip'
import OpeningCardPreview from '../components/OpeningCardPreview'
import type { OpeningCardPlan } from '../utils/openingCard'
import type { HookOptions } from '../utils/subtitleHook'
import type { OpeningAudioKey } from '../utils/preparedAudio'
import { canUseWebCodecs } from '../utils/webcodecs/support'
import { releaseCinemaLookCaches } from '../utils/drawCinemaLook'
import { filmLookOf } from '../../shared/cinemaLook'
import { probeVideoDuration } from '../utils/probeVideoDuration'
import { detectSpeech, type SpeechBounds, type SpeechRegion } from '../utils/detectSpeechBounds'
import { autoTrimOf, clampTrimRange, isConversation, resolveShotTrimSettings } from '../utils/shotTrim'
import { shareAllOrDownload, shareOrDownload, type ShareItem } from '../utils/shareOrDownload'
import { PreparedAudio, mixForExport, type FinalAudioKey } from '../utils/preparedAudio'
import { bgmEnding, punchlineStart } from '../utils/bgmStop'
import { transcribeSpeech } from '../utils/transcribeSpeech'
import { fetchTrack } from '../utils/fetchTrack'
import { defaultBgmTrack, useSettings, youtubeBgmTrack } from '../hooks/useSettings'
import { useCombine, type CombinePhase } from '../hooks/useCombine'
import { useExport } from '../hooks/useExport'
import { useCoverFrames, type CoverChange } from '../hooks/useCoverFrames'
import { useYoutubeExport } from '../hooks/useYoutubeExport'
import type { YoutubeBgmSwap } from '../utils/youtubeVersion'
import { useSaveWhenSettled } from '../hooks/useSaveWhenSettled'
import { hookOptionsOf, oneTakeHookSettings, withOpening, type HookSettings } from '../utils/subtitleHook'
import { withLineImages } from '../utils/lineImages'
import { DEFAULT_SPEAKER_ICON, withSpeakers } from '../utils/speakers'
import { withScene } from '../utils/sceneLabel'
import { questionCardPlanOf, withQuestion } from '../utils/questionCard'
import { isPhoneVoice } from '../utils/voiceEffects'
import { cardClipsOf, withCardClips, type CardClip } from '../utils/cardClips'
import { cardAudioOf, cardCueInput, cardSpansOf, cardsInOrder, isCardClip, spookyCardClipsOf } from '../utils/insertCard'
import type { Shot } from '../types'
import { useLineImages } from '../hooks/useLineImages'
import { stripEmphasis } from '../utils/subtitleEmphasis'
import ShotTrimmer from '../components/ShotTrimmer'
import CancelProcessing from '../components/CancelProcessing'
import SubtitleWorkflow, { INITIAL_SUBTITLE_STATE, SubtitleState } from '../components/SubtitleWorkflow'
import { ShotCueInput, cuesFromShotEntries, lineStartsInTake, takeLinesOf, withScriptJapanese, type SubtitleCue } from '../utils/subtitleCues'
import type { SubtitlePosition } from '../utils/subtitlePosition'
import MusicMixer, { type MixedVideo } from '../components/MusicMixer'
import CoverMaker from '../components/CoverMaker'
import CoverFrameSettings from '../components/CoverFrameSettings'
import YoutubeExportSettings from '../components/YoutubeExportSettings'
import PostToSns from '../components/PostToSns'
import { coverOffsetMs, youtubeScheduleHint, youtubeTitle } from '../utils/postToSns'
import { coverStickerSpot, coverWordsOf } from '../utils/coverImage'
import { makeCover } from '../utils/autoCover'
import { clampCoverFrameCount, insertCoverFrames } from '../utils/coverFrames'
import { swapBurnedCover } from '../utils/burnedCover'
import { FinalizeTimings } from '../components/FinalizeTimings'
import { coverLeadSeconds } from '../utils/webcodecs/coverLead'
import WizardSteps, { WizardStepId } from '../components/WizardSteps'
import type { TrimRecord } from '../../shared/videoRecord'
import { buildVideoRecord, type BurnInputs, type MixInputs } from '../utils/videoRecord'
import { postVideoRecord } from '../utils/records'
import styles from './FinalizePage.module.css'

interface ShotEntry {
  shotId: string
  text: string
  blob: Blob | null
  url: string | null
  duration: number
  trimStart: number
  trimEnd: number
  // Where the speech is; undefined until detected, null when there's none.
  speech: SpeechRegion | null | undefined
  // The cut found around the speech (issue #21); null when there's none.
  autoTrim: SpeechBounds | null
  autoTrimPending: boolean
  // Once the user drags a handle, a late detection result must not move it.
  trimEdited: boolean
}


const STEP_ORDER: WizardStepId[] = ['trim', 'subtitle', 'bgm', 'export']

// How long trims or subtitles must stay unchanged before their shots start
// encoding in the background, so a drag or a burst of typing doesn't queue
// an encode per intermediate value.
const BACKGROUND_ENCODE_DELAY_MS = 800
// Likewise for saving hand-set cuts and subtitle work, but short: leaving
// the page right after a drag or an edit must not lose it.
const PROGRESS_SAVE_DELAY_MS = 300

// Stands in for the clips of a 結合 not made yet; one array, so effects
// that depend on the clips don't re-run on every render.
const NO_CLIPS: ShotClip[] = []

function clipOf(entry: ShotEntry): ShotClip {
  return { shotId: entry.shotId, blob: entry.blob!, start: entry.trimStart, end: entry.trimEnd || entry.duration }
}

function trimSignatureOf(clips: Pick<ShotClip, 'shotId' | 'start' | 'end'>[]): string {
  return clips.map(c => `${c.shotId}:${c.start}:${c.end}`).join('|')
}

// The text each shot of a combined video is subtitled with, and for how long.
// A 一発撮り take is subtitled line by line, split at the pauses in its speech.
// A 挿入カード has no text, only its length.
function cueInputsOf(entries: ShotEntry[], clips: ShotClip[], oneTake = false, shots: Shot[] = []): ShotCueInput[] {
  return clips.map(clip => {
    const duration = clip.end - clip.start
    if (isCardClip(clip)) return cardCueInput(duration)
    const entry = entries.find(e => e.shotId === clip.shotId)!
    const input: ShotCueInput = { text: entry.text, duration }
    if (!oneTake) {
      const shot = shots.find(s => s.id === entry.shotId)
      // 心の声: its subtitles go in a thought bubble.
      if (shot?.thought) return { ...input, thought: true }
      // 相手のセリフ: its subtitles are drawn as the other person's.
      return shot?.heard
        ? { ...input, speaker: shot.speaker ?? DEFAULT_SPEAKER_ICON, ...(shot.speakerName ? { speakerName: shot.speakerName } : {}), ...(isPhoneVoice(shot.voice) ? { phone: true } : {}) }
        : input
    }
    const lines = takeLinesOf(entry.text)
    return { ...input, lineStarts: lineStartsInTake(lines, clip.start, clip.end, entry.speech) }
  })
}

// A 一発撮り take has nothing to join: the same work only cuts it.
function combineLabel(phase: CombinePhase, progress: number, oneTake: boolean): string {
  // Rounded down, so 100% only shows once that phase's work is really done.
  const percent = Math.floor(progress * 100)
  if (phase === 'joining') return '仕上げ中...'
  if (phase === 'unifying') return `再変換中... ${percent}%`
  return `${oneTake ? '準備中' : '結合中'}... ${percent}%`
}

function shotMeta(entry: ShotEntry): string {
  if (!entry.url) return '動画なし'
  if (entry.duration === 0) return '…'
  return `${((entry.trimEnd || entry.duration) - entry.trimStart).toFixed(1)}秒`
}

// The detected cut fitted to the shot's duration, or the whole shot.
function autoTrimRange(entry: ShotEntry): Pick<ShotEntry, 'trimStart' | 'trimEnd'> {
  if (!entry.autoTrim) return { trimStart: 0, trimEnd: entry.duration }
  const { start, end } = clampTrimRange(entry.autoTrim.start, entry.autoTrim.end, entry.duration)
  return { trimStart: start, trimEnd: end }
}

function handSetTrimsOf(entries: ShotEntry[]): Pick<ShotClip, 'shotId' | 'start' | 'end'>[] {
  return entries
    .filter(e => e.blob && e.trimEdited)
    .map(e => ({ shotId: e.shotId, start: e.trimStart, end: e.trimEnd }))
}

// Compared to skip writing subtitle work that hasn't changed since loaded or saved.
function subtitlesSignatureOf(subtitles: SavedSubtitles): string {
  return JSON.stringify(subtitles)
}

/** Said when some cards' voices couldn't be read and they were drawn without them. */
function unreadVoicesNotice(texts: string[]): string {
  const short = texts.map(text => (text.length > 20 ? `${text.slice(0, 20)}…` : text))
  return `カードの声を読めなかったので、声なしで作りました（${short.join('、')}）`
}

// The clips of a 結合 tied to the takes they were cut from, for saving.
// A card has no take: it's tied to how it looks and sounds instead.
function savedClipsOf(clips: ShotClip[], takes: Map<string, string>, cards: CardClip[] = []): SavedCombinedClip[] {
  return clips.map(({ shotId, start, end }) => ({
    shotId, start, end,
    videoUpdatedAt: isCardClip({ shotId }) ? (cards.find(c => c.clip.shotId === shotId)?.signature ?? 'card') : takes.get(shotId)!,
  }))
}

/** The hook with `plan` as its 冒頭カード, or with none. */
function withOpeningCard(hook: HookOptions, plan: OpeningCardPlan | null): HookOptions {
  if (!plan) {
    if (!hook.openingCard) return hook
    const rest = { ...hook }
    delete rest.openingCard
    return rest
  }
  return { ...hook, openingCard: plan }
}

/** The hook with 今日のフレーズ painted in the lines, or as it is without one. */
function withPhrase(hook: HookOptions, phrase: string | undefined): HookOptions {
  return phrase ? { ...hook, phrase } : hook
}

/** The finished audio's part of the 冒頭カード (see FinalAudioKey.opening); nothing for none or not known yet. */
function openingAudioKeyOf(plan: OpeningCardPlan | null | undefined): { opening?: OpeningAudioKey } {
  if (!plan) return {}
  return { opening: { seconds: plan.timing.seconds, voiceAt: plan.timing.voiceAt, ...(plan.voiceKey ? { voiceKey: plan.voiceKey } : {}) } }
}

function findLastIndexBefore(entries: ShotEntry[], index: number): number {
  for (let i = index - 1; i >= 0; i--) {
    if (entries[i].url) return i
  }
  return -1
}

export default function FinalizePage() {
  const navigate = useNavigate()
  const { id } = useParams<{ id: string }>()
  const { getScript, updateScript } = useScripts()
  // One settings instance for the page: the subtitle step changes the hook
  // settings through it, so the burn below always sees the current ones.
  const [settings, updateSettings] = useSettings()
  const { hookStyleEnabled, hookPosition, punchInEnabled, punchInZoom, punchInDirection, punchInAt, punchInDuration, stickerPlacement, stickerMotion, stickerRoute, fairyEnabled, midZoomEnabled, cinemaLookThrough, cinemaLookStrength } = settings
  const { normalizeAudio, voicePreset } = settings
  const { bgmVolume, bgmStopBeforePunchline } = settings
  // A re-combine (or a fresh visit) starts the subtitles at the usual spot.
  const initialSubtitleState = (): SubtitleState => ({ ...INITIAL_SUBTITLE_STATE, position: settings.subtitlePosition })
  const script = id ? getScript(id) : undefined
  const defaultTrack = defaultBgmTrack(settings, isConversation(script))
  // The script as of now, for work that finishes after a 間を残す switch.
  const scriptRef = useRef(script)
  scriptRef.current = script
  // The film look keeps ~17 MB between frames; give it back when leaving the page.
  useEffect(() => releaseCinemaLookCaches, [])

  const [entries, setEntries] = useState<ShotEntry[]>([])
  const [selectedShotId, setSelectedShotId] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const { status: combineStatus, combined, show: showCombined, combine, cancel: cancelCombine } = useCombine()
  // Said when the cards couldn't be made and the 結合 went ahead without them,
  // or when some cards' voices couldn't be read.
  const [cardNotice, setCardNotice] = useState<string | null>(null)
  const combinedBlob = combined?.blob ?? null
  const combinedUrl = combined?.url ?? null
  const combinedClips = combined?.clips ?? NO_CLIPS
  // The burned video, and the cover its burn put in ahead of the first shot (null: none).
  const [burned, setBurned] = useState<{ blob: Blob; cover: BurnCover | null } | null>(null)
  const burnedBlob = burned?.blob ?? null
  const burnedCover = burned?.cover ?? null
  // The cover the burn in flight put in, for onBurned.
  const burnedCoverRef = useRef<BurnCover | null>(null)
  // The cover made for the burn, per what it's drawn from (see burnCoverFor).
  const burnCoverRef = useRef<{ key: string; png: Promise<Blob | null> } | null>(null)
  // The burn without the cover, for the YouTube version; made at the export.
  const [plainBurned, setPlainBurned] = useState<{ of: Blob; blob: Blob | null } | null>(null)
  // The burn saved on an earlier visit, until it's known whether it still stands.
  const [savedBurn, setSavedBurn] = useState<SavedBurn | null>(null)
  const [mixed, setMixed] = useState<MixedVideo | null>(null)
  // What `burnedBlob` and `mixed` were made from, for the video record; only
  // read while those are set. The refs hold the run in flight.
  const [burnInputs, setBurnInputs] = useState<BurnInputs | null>(null)
  const [mixInputs, setMixInputs] = useState<MixInputs | null>(null)
  const burnInputsRef = useRef<BurnInputs | null>(null)
  const mixInputsRef = useRef<MixInputs | null>(null)
  // What `mixed`'s BGM was mixed with, for the YouTube version to mix its own the same way.
  const [mixKey, setMixKey] = useState<FinalAudioKey | null>(null)
  const mixKeyRef = useRef<FinalAudioKey | null>(null)
  // Lifted up from SubtitleWorkflow so its cues/position/stage/paste-text
  // survive the component unmounting when the wizard leaves the subtitle
  // step and remounting when it comes back (e.g. via goToStep) — otherwise
  // all translation/subtitle work would be lost on back-navigation.
  const [subtitleState, setSubtitleState] = useState<SubtitleState>(initialSubtitleState)
  const [step, setStep] = useState<WizardStepId>('trim')
  const [completedSteps, setCompletedSteps] = useState<WizardStepId[]>([])
  // The BGM step was just entered from a finished burn with a usual BGM
  // set: it mixes that straight away. Coming back to it later never does.
  const [bgmAutoPending, setBgmAutoPending] = useState(false)
  const [preparedAudio] = useState(() => new PreparedAudio())
  // The YouTube version's audio, built the same way once that's done (see below).
  const [youtubeAudio] = useState(() => new PreparedAudio())
  // Settles once the audio built ahead has been started (see below), for
  // transcription to wait on it.
  const audioAheadRef = useRef<Promise<void>>(Promise.resolve())
  const urlsRef = useRef<string[]>([])
  const [captionCopy, setCaptionCopy] = useState<'idle' | 'copied' | 'failed'>('idle')
  // The export step's cover maker, open below the final preview.
  const [coverOpen, setCoverOpen] = useState(false)
  // The image picked for the export to put in as frames of its own; picked per video.
  const [pickedCover, setPickedCover] = useState<File | null>(null)
  // The cover カバー画像を作る drew last, and whether a change to it is still being drawn.
  const [madeCover, setMadeCover] = useState<{ png: Blob | null; drawing: boolean }>({ png: null, drawing: false })
  // The made cover's starting point, drawn without opening カバー画像を作る (see makeCover).
  const [autoCover, setAutoCover] = useState<'idle' | 'making' | 'failed'>('idle')
  // What it was last made from (結合 and film look); a made one for anything else is dropped.
  const autoCoverForRef = useRef<string | null>(null)
  // Which of the two versions the export step's preview plays.
  const [previewYoutube, setPreviewYoutube] = useState(false)
  // The time 投稿する reserved this video at, for YouTube to be scheduled at by hand.
  const [reservation, setReservation] = useState<{ video: Blob | null; at: string } | null>(null)
  const captionCopyTimerRef = useRef<ReturnType<typeof setTimeout>>()
  useEffect(() => () => clearTimeout(captionCopyTimerRef.current), [])
  const encodeCacheRef = useRef<ShotEncodeCache | null>(null)
  // Each shot's current take (StoredShotVideo.updatedAt), which saved cuts
  // and the saved 結合 are tied to.
  const takesRef = useRef<Map<string, string>>(new Map())

  // Keep the hand-set cuts, so they survive leaving the page or iOS
  // reloading it. Not until they're loaded, or the saved ones would be
  // overwritten with none.
  const handSetTrims = handSetTrimsOf(entries)
  const markTrimsSaved = useSaveWhenSettled(
    script && !loading && !loadError ? trimSignatureOf(handSetTrims) : null,
    () => {
      const trims = Object.fromEntries(
        handSetTrims.map(t => [t.shotId, { videoUpdatedAt: takesRef.current.get(t.shotId)!, start: t.start, end: t.end }]),
      )
      updateFinalizeProgress(script!.id, { trims }).catch(err =>
        console.warn('[FinalizePage] could not save the trims:', err),
      )
    },
    PROGRESS_SAVE_DELAY_MS,
  )

  // Keep the subtitle work on the current 結合 the same way.
  const subtitlesToSave: SavedSubtitles | null =
    combinedClips.length === 0
      ? null
      : {
          combinedClips: combinedClipsSignature(savedClipsOf(combinedClips, takesRef.current)),
          cues: subtitleState.cues,
          pasteText: subtitleState.pasteText,
          position: subtitleState.position,
          source: subtitleState.source,
        }
  const markSubtitlesSaved = useSaveWhenSettled(
    script && subtitlesToSave ? subtitlesSignatureOf(subtitlesToSave) : null,
    () => {
      updateFinalizeProgress(script!.id, { subtitles: subtitlesToSave! }).catch(err =>
        console.warn('[FinalizePage] could not save the subtitles:', err),
      )
    },
    PROGRESS_SAVE_DELAY_MS,
  )

  // Encodes run in the background only on the hardware (WebCodecs) path:
  // ffmpeg.wasm's memory use made iOS drop the on-screen previews (issue #12).
  function getEncodeCache(): ShotEncodeCache {
    if (!encodeCacheRef.current) {
      encodeCacheRef.current = new ShotEncodeCache(canUseWebCodecs)
    }
    return encodeCacheRef.current
  }

  useEffect(() => {
    return () => {
      encodeCacheRef.current?.dispose()
      encodeCacheRef.current = null
    }
  }, [])

  useEffect(() => {
    if (!script) return
    let cancelled = false

    listShotVideos(script.id).then(async stored => {
      const takes = new Map(stored.map(v => [v.shotId, v.updatedAt]))
      // An unreadable cache only means analysing every shot again.
      const analyses = await listShotAnalyses(script.id, takes).catch(err => {
        console.warn('[FinalizePage] could not read stored shot analyses:', err)
        return new Map<string, ShotAnalysis>()
      })
      // Likewise an unreadable save only means trimming and combining again.
      const progress = await loadFinalizeProgress(script.id).catch((err): FinalizeProgress => {
        console.warn('[FinalizePage] could not read the saved trims and 結合:', err)
        return { trims: {}, combined: null, subtitles: null, burned: null }
      })
      // The cards are drawn again (once each) to restore a saved 結合 with them in it.
      const cards = progress.combined?.clips.some(isCardClip)
        ? await cardClipsOf(script, settings.inboxKey).then(made => made.clips, (err): CardClip[] => {
          console.warn('[FinalizePage] could not draw the cards again:', err)
          return []
        })
        : []
      return { stored, takes, analyses, progress, cards }
    }).then(({ stored, takes, analyses, progress, cards }) => {
      if (cancelled) return
      takesRef.current = takes
      const byShotId = new Map(stored.map(v => [v.shotId, v.blob]))
      // The first and last shots with a take open and close the video, and
      // get their own lead-in and ending.
      const firstShotId = script.shots.find(shot => byShotId.has(shot.id))?.id
      const lastShotId = script.shots.filter(shot => byShotId.has(shot.id)).at(-1)?.id
      const trimSettings = new Map(
        script.shots.map(shot => [
          shot.id,
          resolveShotTrimSettings(shot, settings, shot.id === firstShotId, shot.id === lastShotId, isConversation(script)),
        ]),
      )
      const next = script.shots.map(shot => {
        const blob = byShotId.get(shot.id) ?? null
        const url = blob ? URL.createObjectURL(blob) : null
        if (url) urlsRef.current.push(url)
        const trim = trimSettings.get(shot.id)!
        // What earlier visits already found for this take (see shotAnalysisStore).
        const known = analyses.get(shot.id)
        // A 一発撮り take is split into its lines at the pauses in its speech,
        // so its speech is found even when it isn't trimmed.
        const speech = trim.trimEnabled || script.oneTake ? known?.speech : null
        // A cut set by hand on an earlier visit, unless the shot was retaken since.
        const saved = progress.trims[shot.id]
        const handSet = blob && saved?.videoUpdatedAt === takes.get(shot.id) ? saved : undefined
        const entry: ShotEntry = {
          shotId: shot.id, text: shot.text, blob, url, duration: known?.duration ?? 0,
          trimStart: handSet?.start ?? 0, trimEnd: handSet?.end ?? 0,
          speech,
          autoTrim: speech && trim.trimEnabled ? autoTrimOf(speech, trim) : null,
          autoTrimPending: blob !== null && speech === undefined,
          trimEdited: handSet !== undefined,
        }
        return entry.duration > 0 && !entry.trimEdited ? { ...entry, ...autoTrimRange(entry) } : entry
      })
      setEntries(next)
      markTrimsSaved(trimSignatureOf(handSetTrimsOf(next)))
      // Back where 結合 left off, as long as it's still these takes.
      const withVideo = next.filter(e => e.blob)
      const expected = withCardClips(
        withVideo.map(e => ({ shotId: e.shotId, at: takes.get(e.shotId)! })),
        cards,
        card => ({ shotId: card.clip.shotId, at: card.signature }),
      )
      const combined = combinedForTakes(progress.combined, expected.map(e => [e.shotId, e.at]))
      if (combined) {
        const clips = combined.clips.map(clip => ({
          ...clip,
          blob: isCardClip(clip) ? cards.find(c => c.clip.shotId === clip.shotId)!.clip.blob : withVideo.find(e => e.shotId === clip.shotId)!.blob!,
        }))
        showCombined({ blob: combined.blob, clips, cueInputs: cueInputsOf(withVideo, clips, Boolean(script.oneTake), script.shots), trim: combined.trim ?? null })
        // And the subtitles made on that very 結合, back on their step.
        const subtitles = progress.subtitles
        if (subtitles && subtitles.combinedClips === combinedClipsSignature(combined.clips)) {
          const { cues, pasteText, position, source } = subtitles
          markSubtitlesSaved(subtitlesSignatureOf(subtitles))
          setSubtitleState({ stage: cues.length > 0 ? 'reviewing' : 'idle', cues, pasteText, position, source })
          if (cues.length > 0) {
            setCompletedSteps(['trim'])
            setStep('subtitle')
          }
          // And the video they were burned into, once the look it would be
          // burned with now is known (see below).
          if (cues.length > 0) setSavedBurn(progress.burned)
        }
      }
      setLoading(false)

      const remember = (shotId: string, changes: ShotAnalysis) => {
        updateShotAnalysis(script.id, shotId, takes.get(shotId)!, changes).catch(err =>
          console.warn('[FinalizePage] could not store a shot analysis:', err),
        )
      }

      // Only the selected shot has a live <video> (issue #12), so shots never
      // selected would otherwise never report a duration — which combining
      // needs. Probe them one at a time.
      ;(async () => {
        for (const entry of next) {
          if (cancelled) return
          if (!entry.blob || entry.duration > 0) continue
          const duration = await probeVideoDuration(entry.blob)
          if (cancelled) return
          if (duration > 0) {
            setDurationOnce(entry.shotId, duration)
            remember(entry.shotId, { duration })
          }
        }
      })()

      // Find where each shot's speech starts and ends, so it opens already
      // cut past the record-button press and the pause before stopping.
      // One at a time: each decodes the shot's whole audio track.
      ;(async () => {
        for (const entry of next) {
          if (cancelled) return
          if (!entry.autoTrimPending) continue
          const speech = await detectSpeech(entry.blob!).then(
            found => {
              remember(entry.shotId, { speech: found })
              return found
            },
            // Left untrimmed, but not remembered: it may well decode next time.
            err => {
              console.warn('[FinalizePage] speech detection failed, skipping auto-trim:', err)
              return null
            },
          )
          if (cancelled) return
          // 間を残す may have been switched while this shot was being checked.
          const shot = scriptRef.current?.shots.find(s => s.id === entry.shotId)
          const trim = resolveShotTrimSettings(
            shot,
            settings,
            entry.shotId === firstShotId,
            entry.shotId === lastShotId,
            isConversation(scriptRef.current),
          )
          setAutoTrim(entry.shotId, speech, speech && trim.trimEnabled ? autoTrimOf(speech, trim) : null)
        }
      })()
    }).catch(err => {
      if (cancelled) return
      console.error('Failed to load stored shot videos', err)
      setLoadError('動画の読み込みに失敗しました。ページを再読み込みしてください。')
      setLoading(false)
    })

    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [script?.id])

  useEffect(() => {
    const urls = urlsRef.current
    return () => {
      urls.forEach(url => URL.revokeObjectURL(url))
    }
  }, [])

  // A duration can arrive twice — from the probe and from the ShotTrimmer
  // player loading that shot — so only the first one initializes the trim range.
  function setDurationOnce(shotId: string, duration: number) {
    setEntries(prev =>
      prev.map(e => {
        if (e.shotId !== shotId || e.duration !== 0) return e
        const withDuration = { ...e, duration }
        return withDuration.trimEdited ? withDuration : { ...withDuration, ...autoTrimRange(withDuration) }
      }),
    )
  }

  function setAutoTrim(shotId: string, speech: SpeechRegion | null, autoTrim: SpeechBounds | null) {
    setEntries(prev =>
      prev.map(e => {
        if (e.shotId !== shotId) return e
        const next = { ...e, speech, autoTrim, autoTrimPending: false }
        return next.duration > 0 && !next.trimEdited ? { ...next, ...autoTrimRange(next) } : next
      }),
    )
  }

  // 間を残す: the shot keeps a longer silence after its speech. A cut set by
  // hand stays as it is (see setAutoTrim).
  function setKeepPause(entry: ShotEntry, keepPause: boolean) {
    if (!script) return
    const shots = script.shots.map(shot => (shot.id === entry.shotId ? { ...shot, keepPause } : shot))
    updateScript(script.id, { shots })
    if (!entry.speech) return
    const withVideo = entries.filter(e => e.blob)
    const trim = resolveShotTrimSettings(
      shots.find(shot => shot.id === entry.shotId),
      settings,
      withVideo[0]?.shotId === entry.shotId,
      withVideo.at(-1)?.shotId === entry.shotId,
      isConversation({ ...script, shots }),
    )
    if (trim.trimEnabled) setAutoTrim(entry.shotId, entry.speech, autoTrimOf(entry.speech, trim))
  }

  function updateEntry(shotId: string, changes: Partial<ShotEntry>) {
    setEntries(prev => prev.map(e => (e.shotId === shotId ? { ...e, ...changes } : e)))
  }

  function markStepDone(done: WizardStepId, next: WizardStepId) {
    setCompletedSteps(prev => (prev.includes(done) ? prev : [...prev, done]))
    setStep(next)
  }

  function goToStep(target: WizardStepId) {
    // Going back to an earlier step invalidates every step after it, since
    // its input may change (e.g. re-combining after adjusting a trim).
    const targetIndex = STEP_ORDER.indexOf(target)
    setCompletedSteps(prev => prev.filter(s => STEP_ORDER.indexOf(s) < targetIndex))
    if (STEP_ORDER.indexOf('subtitle') >= targetIndex) {
      setBurned(null)
      // Not to be reopened on: the subtitles are being worked on again.
      if (script && burned) {
        updateFinalizeProgress(script.id, { burned: null }).catch(err =>
          console.warn('[FinalizePage] could not forget the burned video:', err),
        )
      }
    }
    if (STEP_ORDER.indexOf('bgm') >= targetIndex) setMixed(null)
    setBgmAutoPending(false)
    setStep(target)
  }

  // Block back-navigation via the wizard indicator (and the page's own back
  // button) while a burn-in or transcription is in flight: it updates lifted subtitle state
  // after its await resolves, and navigating away mid-flight (especially
  // re-combining, which resets that lifted state) can leave the eventual
  // resolution merging onto a state it no longer matches.
  const subtitleProcessing = subtitleState.stage === 'burning' || subtitleState.stage === 'transcribing'

  const availableEntries = entries.filter(e => e.blob)
  // One player for the whole trim step: every live <video> holds a decoder,
  // and iOS fails to decode once a handful exist at once (issue #12).
  const pickedIndex = entries.findIndex(e => e.url && e.shotId === selectedShotId)
  const selectedIndex = pickedIndex >= 0 ? pickedIndex : entries.findIndex(e => e.url)
  const selected = selectedIndex >= 0 ? entries[selectedIndex] : undefined
  // A long script makes a list of every shot a long scroll away from the
  // player (issue #18), so shots are picked from a select above it instead,
  // with prev/next for the usual one-after-another trimming pass.
  const prevIndex = findLastIndexBefore(entries, selectedIndex)
  const nextIndex = entries.findIndex((e, i) => i > selectedIndex && e.url)
  const detectingCount = availableEntries.filter(e => e.autoTrimPending).length
  const canCombine =
    availableEntries.length > 0 && availableEntries.every(e => e.duration > 0) && detectingCount === 0
  const finalBlob = mixed?.blob ?? burnedBlob ?? combinedBlob

  // Encode shots ahead while the user is still trimming, so 結合 only has
  // to join them. Waits for speech detection to finish (it decodes every
  // shot too) and for the trims to settle; a shot re-trimmed later is
  // re-queued and its stale queued encode skipped (see ShotEncodeCache).
  const trimSignature = trimSignatureOf(availableEntries.map(clipOf))
  // Nothing to encode ahead when 結合 already has these exact cuts — e.g.
  // reopened from a save, where encoding every shot again would only cost
  // memory iOS reloads the page over.
  const combining = combineStatus.state === 'combining'
  const combinedIsCurrent = combineStatus.state === 'done' && trimSignatureOf(combinedClips.filter(clip => !isCardClip(clip))) === trimSignature
  useEffect(() => {
    if (step !== 'trim' || !canCombine || combining || combinedIsCurrent) return
    const timer = setTimeout(() => {
      const cache = getEncodeCache()
      for (const entry of availableEntries) cache.prefetch(normalizeRequest(clipOf(entry)))
    }, BACKGROUND_ENCODE_DELAY_MS)
    return () => clearTimeout(timer)
    // availableEntries is captured through trimSignature.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step, canCombine, combining, trimSignature, combinedIsCurrent])

  // Likewise burn subtitles into each shot once every cue is translated,
  // while the user checks the preview and position, so 次へ only has to
  // join them. Editing a cue or moving the subtitles re-queues just the
  // shots that changed.
  const { stage: subtitleStage, cues: subtitleCues, position: subtitlePosition } = subtitleState
  const hookSettings: HookSettings = useMemo(
    () => ({ hookStyleEnabled, hookPosition, punchInEnabled, punchInZoom, punchInDirection, punchInAt, punchInDuration, stickerPlacement, stickerMotion, stickerRoute, fairyEnabled, midZoomEnabled, cinemaLookThrough, cinemaLookStrength }),
    [hookStyleEnabled, hookPosition, punchInEnabled, punchInZoom, punchInDirection, punchInAt, punchInDuration, stickerPlacement, stickerMotion, stickerRoute, fairyEnabled, midZoomEnabled, cinemaLookThrough, cinemaLookStrength],
  )
  const oneTake = Boolean(script?.oneTake)
  // A 一発撮り take has no fairies or mid-video zooms (see oneTakeHookSettings).
  // Every script gets the opening look instead of the zoom.
  const cinemaLook = filmLookOf(script?.look)
  // A script with line images shows those instead of any sticker.
  const hasLineImages = Boolean(script?.lineImages?.length)
  const { stored: storedLineImages, loading: lineImagesLoading } = useLineImages(script?.lineImages, settings.inboxKey)
  const lineImages = useMemo(
    () => ({
      images: script?.lineImages ?? [],
      stored: storedLineImages,
      lines: (script?.shots ?? []).flatMap(s => takeLinesOf(s.text)),
      loading: lineImagesLoading,
    }),
    [script, storedLineImages, lineImagesLoading],
  )
  const speakerInputs = combined?.cueInputs
  // 冒頭カード: with one, the 状況のラベル isn't shown.
  // 質問カード: with one, neither the 冒頭カード nor the 状況のラベル is shown.
  const questionText = script?.question?.text
  const questionTranslation = script?.question?.translation
  const scriptId = script?.id
  const question = useMemo(
    () => (scriptId && questionText ? questionCardPlanOf({ text: questionText, translation: questionTranslation }, scriptId) : null),
    [scriptId, questionText, questionTranslation],
  )
  const { plan: openingCard, ready: openingCardReady } = useOpeningCard(question && script ? { id: script.id } : script, settings.openingStyle)
  const scene = question || script?.opening?.text.trim() ? undefined : script?.scene
  const phrase = question ? undefined : script?.opening?.phrase?.trim() || undefined
  const hookFor = useCallback(
    (cues: SubtitleCue[], position: SubtitlePosition) => withPhrase(withOpeningCard(withLineImages(
      withQuestion(withScene(
        // The speakers first: the opening keeps clear of their taller, bubbled cues.
        withOpening(
          withSpeakers(hookOptionsOf(oneTake ? oneTakeHookSettings(hookSettings) : hookSettings), cues, speakerInputs ?? []),
          cues,
          position,
          cinemaLook,
        ),
        cues,
        scene,
      ), question),
      { ...lineImages, cues },
    ), openingCard ?? null), phrase),
    [hookSettings, oneTake, cinemaLook, lineImages, speakerInputs, scene, question, openingCard, phrase],
  )
  const hook = useMemo(() => hookFor(subtitleCues, subtitlePosition), [hookFor, subtitleCues, subtitlePosition])
  // The subtitles the subtitle step will open with, known as soon as the
  // 結合 is: the script's lines with the Japanese that came with it (as
  // SubtitleWorkflow makes them on arrival). Once that step has cues of its
  // own, those.
  const cueInputs = combined?.cueInputs
  const scriptJapanese = script?.japanese
  const aheadCues = useMemo(
    () => subtitleCues.length > 0 || !cueInputs
      ? subtitleCues
      : withScriptJapanese(cuesFromShotEntries(cueInputs), scriptJapanese ?? []),
    [subtitleCues, cueInputs, scriptJapanese],
  )
  const aheadHook = useMemo(
    () => (aheadCues === subtitleCues ? hook : hookFor(aheadCues, subtitlePosition)),
    [aheadCues, subtitleCues, hook, hookFor, subtitlePosition],
  )
  // The cover's picture wears the video's film look.
  const coverGrade = hook.opening?.grade ?? null
  const coverStrength = hook.opening?.strength ?? 1
  const coverLook = useMemo(() => (coverGrade ? { grade: coverGrade, strength: coverStrength } : null), [coverGrade, coverStrength])

  // YouTube用も書き出す, and the BGM it swaps in for the usual one.
  const youtubeEnabled = settings.youtubeExportEnabled
  const youtubeTrack = youtubeBgmTrack(settings, isConversation(script))

  // With the cover frames set to 最初 and 作ったカバー, the burn puts the
  // cover in ahead of the first shot, in that shot's encode: the export then
  // has nothing to insert. It's the cover カバー画像を作る starts with (see
  // makeCover), made once per 結合 and words; null when it can't be made,
  // and the export puts it in as before.
  const { coverTextPosition, coverStickerSpot: movedCoverSticker, coverFramePlacement, coverFrameSource, coverFrameCount } = settings
  // 冒頭カード: the closed 暖簾, both lines typed, is the cover, first, whatever the cover settings say.
  const openingCover = Boolean(openingCard)
  const coverInBurn = openingCover || (coverFramePlacement === 'first' && coverFrameSource === 'made')
  const coverPlacement = openingCover ? 'first' : coverFramePlacement
  const burnCoverCount = clampCoverFrameCount(coverFrameCount)
  const burnCoverFor = useCallback(
    async (cues: SubtitleCue[], opening: OpeningCardPlan | null | undefined): Promise<BurnCover | undefined> => {
      if (opening && combinedBlob) {
        const key = JSON.stringify(['opening', blobId(combinedBlob), opening])
        if (burnCoverRef.current?.key !== key) {
          const png = openingCoverPng(combinedBlob, 0, opening).catch(err => {
            console.warn('[FinalizePage] could not draw the opening card for the cover:', err)
            return null
          })
          burnCoverRef.current = { key, png }
        }
        const image = await burnCoverRef.current.png
        return image ? { image, count: burnCoverCount } : undefined
      }
      if (!coverInBurn || !combinedBlob || !script) return undefined
      const words = coverWordsOf(script.shots.map(s => s.text), cues.map(c => c.ja), Boolean(script.lineImages?.length), script.cover)
      const sticker = coverStickerSpot(stickerPlacement, movedCoverSticker)
      const key = JSON.stringify([blobId(combinedBlob), words, coverTextPosition, sticker, coverLook, question])
      if (burnCoverRef.current?.key !== key) {
        const png = makeCover(combinedBlob, words, coverTextPosition, sticker, coverLook, question).catch(err => {
          console.warn('[FinalizePage] could not make the cover for the burn:', err)
          return null
        })
        burnCoverRef.current = { key, png }
      }
      const image = await burnCoverRef.current.png
      return image ? { image, count: burnCoverCount } : undefined
    },
    [coverInBurn, combinedBlob, script, stickerPlacement, movedCoverSticker, coverTextPosition, burnCoverCount, coverLook, question],
  )

  // It starts sooner when the Japanese came with the script: while the 結合
  // result is still being watched on the trim step, as the subtitles that
  // step will open with are known by then. Not before the lines' images are
  // in, which the look depends on.
  const reviewingSubtitles = step === 'subtitle' && subtitleStage === 'reviewing'
  // A 一発撮り take's hook lasts just the first line rather than the whole take.
  const aheadHookEnd = oneTake && aheadCues.length > 0 ? aheadCues[0].end : undefined
  const watchingCombined = step === 'trim' && combinedIsCurrent && !lineImagesLoading && openingCard !== undefined
  useEffect(() => {
    if (!(reviewingSubtitles || watchingCombined) || combinedClips.length === 0 || openingCard === undefined) return
    if (aheadCues.length === 0 || !aheadCues.every(c => c.ja !== null && c.ja.trim() !== '')) return
    let cancelled = false
    const timer = setTimeout(() => {
      void burnCoverFor(aheadCues, aheadHook.openingCard).then(cover => {
        if (cancelled) return
        const cache = getEncodeCache()
        for (const request of burnRequestsWithOpening(combinedClips, aheadCues, subtitlePosition, aheadHook, aheadHookEnd, cover)) {
          cache.prefetch(request)
        }
        // The YouTube version has no cover: its first shot is burned without it.
        if (cover && youtubeEnabled && !aheadHook.openingCard) {
          cache.prefetch(burnRequestsWithOpening(combinedClips, aheadCues, subtitlePosition, aheadHook, aheadHookEnd)[0])
        }
      })
    }, BACKGROUND_ENCODE_DELAY_MS)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [reviewingSubtitles, watchingCombined, aheadCues, subtitlePosition, combinedClips, aheadHook, aheadHookEnd, burnCoverFor, youtubeEnabled, openingCard])

  // Where the BGM drops out (or is lowered, for a soft genre): just before
  // the last shot, the punchline — in a 一発撮り take, just before its last line.
  // 挿入カード: where the BGM goes soft and muffled (silent through a spooky card), unless that's switched off for the script.
  const muffleCards = cardAudioOf(script).muffle
  const scriptCards = script?.cards
  const cardSpans = useMemo(
    () => (muffleCards ? cardSpansOf(combinedClips, spookyCardClipsOf({ cards: scriptCards })) : []),
    [muffleCards, combinedClips, scriptCards],
  )
  const bgmStopAt = useMemo(
    () => oneTake
      ? (bgmStopBeforePunchline && subtitleCues.length > 1 ? subtitleCues[subtitleCues.length - 1].start : null)
      : punchlineStart(combinedClips.map(c => c.end - c.start), bgmStopBeforePunchline),
    [oneTake, subtitleCues, combinedClips, bgmStopBeforePunchline],
  )

  // Build the finished audio (usual BGM + loudness) while the subtitles
  // are worked on: they only change the picture, so after the burn the
  // BGM step just joins this audio to the burned video. Hardware path
  // only; the ffmpeg.wasm fallback mixes after the burn as before.
  // With YouTube用も書き出す, the YouTube version's audio (its BGM in the
  // usual one's place, no cover frames) is built next, so the export only
  // has to join it too. One after the other: both at once is more memory
  // than an iPhone gives the page.
  useEffect(() => {
    if (step !== 'subtitle' || !combinedBlob || !defaultTrack || openingCard === undefined) return
    let cancelled = false
    audioAheadRef.current = canUseWebCodecs().then(async ok => {
      if (cancelled || !ok) return
      const key: FinalAudioKey = {
        trackId: defaultTrack.id,
        volume: bgmVolume,
        normalize: normalizeAudio,
        voice: voicePreset,
        ending: bgmEnding(defaultTrack.genre, bgmStopAt, cardSpans),
        // The cover the burn is to put in comes first, over silence.
        lead: coverInBurn ? coverLeadSeconds(burnCoverCount) : 0,
        ...openingAudioKeyOf(openingCard),
      }
      preparedAudio.prepare(combinedBlob, key, () => fetchTrack(defaultTrack))
      if (!youtubeEnabled) return
      await preparedAudio.settled()
      if (cancelled) return
      // With a 冒頭カード the YouTube version is the same burn, its cover and all (see openingInBurn).
      youtubeAudio.prepare(combinedBlob, { ...key, trackId: youtubeTrack.id, lead: openingCard ? key.lead : 0 }, () => fetchTrack(youtubeTrack))
    })
    return () => {
      cancelled = true
    }
  }, [step, combinedBlob, defaultTrack, bgmVolume, normalizeAudio, voicePreset, bgmStopAt, cardSpans, preparedAudio, coverInBurn, burnCoverCount, youtubeEnabled, youtubeTrack, youtubeAudio, openingCard])

  // Loudness is corrected once, on the finished video: the BGM mix halves
  // the voice (see mixMusicWebCodecs) and per-shot levels drift, so only the
  // final audio can be brought to the level Instagram/TikTok play back at.
  // The voice preset goes on the voice before any BGM under it, so this pass
  // applies it only when no mix did.
  const { blob: finishedBlob, loudness: loudnessState } = useExport(
    step === 'export' ? finalBlob : null,
    { voice: mixed ? 'none' : voicePreset, normalize: normalizeAudio },
  )
  // The shots burned again with another cover or none, from the cache: only
  // the first is encoded again. For the export when the burn's cover is
  // changed there, and for the YouTube version, which has none.
  const reburn = useCallback(
    (cover?: BurnCover) => {
      if (!combinedBlob || !burnInputs) return Promise.reject(new Error('nothing burned to burn again'))
      const { cues, position, hook: burnHook } = burnInputs
      return burnSubtitlesByShot(
        getEncodeCache(),
        combinedClips,
        combinedBlob,
        cues,
        position,
        burnHook,
        undefined,
        undefined,
        oneTake && cues.length > 0 ? cues[0].end : undefined,
        cover,
      )
    },
    [combinedBlob, combinedClips, burnInputs, oneTake],
  )
  // Last, the cover image as frames of their own, on the finished video:
  // the voice, the BGM and the subtitles move with it as one. When the burn
  // already put the cover in, nothing is left to do unless it's changed here.
  const madeCoverFrames = coverFrameSource === 'made'
  const coverImage = openingCover ? (burnedCover?.image ?? null) : madeCoverFrames ? madeCover.png : pickedCover
  const coverChange = useMemo<CoverChange | null>(() => {
    if (burnedCover) {
      const unchanged =
        coverInBurn &&
        clampCoverFrameCount(coverFrameCount) === burnedCover.count &&
        (coverImage === null || coverImage === burnedCover.image)
      if (unchanged) return null
      const choice = { image: coverImage, placement: coverPlacement, count: coverFrameCount }
      return { run: (video, onProgress) => swapBurnedCover(video, burnedCover, choice, reburn, onProgress) }
    }
    // The 冒頭カード's cover only goes in with the burn.
    if (!coverImage || coverPlacement === 'none' || openingCover) return null
    return {
      run: (video, onProgress) => insertCoverFrames(video, coverImage, coverPlacement, coverFrameCount, onProgress),
    }
  }, [burnedCover, coverInBurn, coverImage, coverPlacement, coverFrameCount, reburn, openingCover])
  const { blob: exportBlob, url: finalUrl, state: coverFrameState, progress: coverFrameProgress } = useCoverFrames(
    finishedBlob,
    coverChange,
  )
  const madeCoverWanted = !openingCover && madeCoverFrames && coverFramePlacement !== 'none'
  // The made cover is still being made, or changed and isn't in the frames
  // yet: the saves wait, so the video never goes out without it or with the
  // cover as it was before.
  const savable =
    exportBlob !== null && !(madeCoverWanted && (madeCover.drawing || (!madeCover.png && autoCover !== 'failed')))

  // A cover made for another 結合 shows another video, and one made under another film look another color.
  // Not the one its burn put in, though: a 結合 reopened along with its burn keeps that cover.
  useEffect(() => {
    const kept = burnedCover?.image ?? null
    setMadeCover(c => (c.png !== kept || c.drawing ? { png: kept, drawing: false } : c))
    setAutoCover('idle')
    // So a look picked again is made again: the saves wait for a cover, and the old one is gone.
    autoCoverForRef.current = null
    // burnedCover is read as of the 結合 arriving; a burn made later sets the cover itself.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [combinedBlob, coverLook])

  // A burn saved on an earlier visit, back on the BGM step: unless burning
  // now would come out different (a setting changed since, or a line's
  // image isn't on this device). Decided once the images are in, as the
  // look depends on them; anything done to the subtitles meanwhile wins.
  // Below the effect above on purpose: run in the same pass, that one would
  // clear the cover this one brings back.
  useEffect(() => {
    if (!savedBurn || lineImagesLoading || openingCard === undefined) return
    setSavedBurn(null)
    if (step !== 'subtitle' || subtitleStage !== 'reviewing') return
    const combinedNow = combinedClipsSignature(savedClipsOf(combinedClips, takesRef.current))
    const burn = burnedForSubtitles(savedBurn, combinedNow, subtitleCues, subtitlePosition, hook)
    if (!burn) return
    setBurned({ blob: burn.blob, cover: burn.cover })
    // The export's made cover is the one already in, as after the burn.
    if (burn.cover) setMadeCover({ png: burn.cover.image, drawing: false })
    setBurnInputs(burn.inputs)
    // The BGM isn't kept: the usual one is mixed in again, as after the burn.
    setBgmAutoPending(defaultTrack !== null)
    setCompletedSteps(['trim', 'subtitle'])
    setStep('bgm')
    // Only the saved burn arriving and the images settling decide this.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [savedBurn, lineImagesLoading, openingCard])

  // The cover frames want the made cover but none has been drawn: make the
  // one カバー画像を作る would start with, so it goes in without opening it.
  // Once per 結合 and film look; the maker's own cover, when it comes, takes its place.
  useEffect(() => {
    if (step !== 'export' || !combinedBlob || !script || !madeCoverWanted) return
    const madeFrom = JSON.stringify([blobId(combinedBlob), coverLook, question])
    if (madeCover.png || coverOpen || autoCoverForRef.current === madeFrom) return
    autoCoverForRef.current = madeFrom
    setAutoCover('making')
    makeCover(
      combinedBlob,
      coverWordsOf(script.shots.map(s => s.text), subtitleCues.map(c => c.ja), hasLineImages, script.cover),
      settings.coverTextPosition,
      coverStickerSpot(stickerPlacement, settings.coverStickerSpot),
      coverLook,
      question,
    ).then(
      png => {
        if (autoCoverForRef.current !== madeFrom) return
        setMadeCover(c => (c.png ? c : { ...c, png }))
        setAutoCover('idle')
      },
      err => {
        console.warn('[FinalizePage] could not make the cover:', err)
        if (autoCoverForRef.current === madeFrom) setAutoCover('failed')
      },
    )
    // The words and spots are read once, as the maker reads them on opening.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step, combinedBlob, madeCoverWanted, madeCover.png, coverOpen, coverLook])
  // YouTube用も書き出す: the same video with the YouTube BGM in place of
  // the usual one, mixed the same way, and no cover frames. Made once the
  // normal version is ready, not alongside it.
  // When the burn put the cover in, the YouTube version starts from the
  // burn without it: made once the normal version is ready.
  const youtubeWanted = youtubeEnabled && exportBlob !== null
  // A burn with the 冒頭カード is the YouTube version's too, cover frames (the card itself) and all:
  // burning it again without them is one more heavy encode, and on an iPhone a failed one falls
  // back to burning the whole video at once, which leaves the card out.
  const openingInBurn = burnedBlob !== null && Boolean(burnInputs?.hook.openingCard)
  const youtubeCover = burnedCover !== null && !openingInBurn
  const needsPlain = youtubeWanted && burnedBlob !== null && youtubeCover
  const plain = needsPlain && plainBurned?.of === burnedBlob ? plainBurned : null
  useEffect(() => {
    if (!needsPlain || !burnedBlob || plainBurned?.of === burnedBlob) return
    let cancelled = false
    reburn().then(
      ({ blob }) => {
        if (!cancelled) setPlainBurned({ of: burnedBlob, blob })
      },
      err => {
        if (cancelled) return
        console.warn('[FinalizePage] could not burn the YouTube version without the cover:', err)
        setPlainBurned({ of: burnedBlob, blob: null })
      },
    )
    return () => {
      cancelled = true
    }
  }, [needsPlain, burnedBlob, plainBurned, reburn])
  const plainFailed = plain !== null && plain.blob === null
  // With no BGM to swap, the YouTube version is that burn finished as the normal one is.
  const { blob: plainFinished } = useExport(needsPlain && !mixed ? (plain?.blob ?? null) : null, {
    voice: voicePreset,
    normalize: normalizeAudio,
  })
  const youtubeVideo = youtubeCover ? (plain?.blob ?? null) : (burnedBlob ?? combinedBlob)
  const youtubeSwap = useMemo<YoutubeBgmSwap | null>(
    () =>
      mixed && mixKey && combinedBlob && youtubeVideo
        ? { source: combinedBlob, video: youtubeVideo, key: { ...mixKey, lead: openingInBurn ? mixKey.lead : 0 }, track: youtubeTrack, ahead: youtubeAudio }
        : null,
    [mixed, mixKey, combinedBlob, youtubeVideo, youtubeTrack, youtubeAudio, openingInBurn],
  )
  const youtubeFinished = !youtubeWanted ? null : !youtubeCover ? finishedBlob : mixed ? (youtubeSwap && finishedBlob) : plainFinished
  const { blob: youtubeBlob, url: youtubeUrl, state: madeYoutubeState } = useYoutubeExport(youtubeFinished, youtubeSwap)
  const youtubeState = plainFailed ? 'failed' : madeYoutubeState
  // Both versions go in one save; one that couldn't be made is left out.
  const saveReady = savable && (!youtubeEnabled || youtubeBlob !== null || youtubeState === 'failed')
  const previewUrl = youtubeEnabled && previewYoutube ? youtubeUrl : finalUrl

  // Once the subtitles are burned in, the plain clip of each shot they went
  // onto is only wanted again if the video is combined anew; the 結合 and
  // the burn are both saved by then. Let go of those clips for the BGM and
  // export steps, where an iPhone is shortest of memory. A shot with nothing
  // burned onto it is its plain clip, and stays for burning again (the
  // cover changed, the YouTube version).
  function releaseNormalizedClips(inputs: BurnInputs | null) {
    if (!inputs) return
    const cache = getEncodeCache()
    const { cues, position, hook: burnHook } = inputs
    const burns = shotBurnRequests(combinedClips, cues, position, burnHook, oneTake && cues.length > 0 ? cues[0].end : undefined)
    combinedClips.forEach((clip, i) => {
      const plain = normalizeRequest(clip)
      if (burns[i].key !== plain.key) cache.release(plain.slot)
    })
  }

  // A 一発撮り take skips the 結合 result: 次へ cuts it (unless already
  // cut so) and goes straight on to the subtitles.
  async function handleOneTakeNext() {
    if (!combinedIsCurrent && !(await handleCombine())) return
    markStepDone('trim', 'subtitle')
  }

  async function handleCombine(): Promise<boolean> {
    // Re-combining invalidates any later step's output. `completedSteps`
    // never contains 'subtitle'/'bgm' while sitting on 'trim' (the only way
    // back here is goToStep, which already truncates completedSteps), so
    // clearing the blobs is sufficient — no completedSteps update needed.
    setBurned(null)
    setMixed(null)
    // A re-combined video invalidates any subtitle cues tied to the old one.
    setSubtitleState(initialSubtitleState())
    preparedAudio.clear()
    youtubeAudio.clear()
    // 挿入カード: drawn first, then joined in between the takes like takes.
    let cards: CardClip[] = []
    setCardNotice(null)
    if (script && cardsInOrder(script).length > 0) {
      try {
        const made = await cardClipsOf(script, settings.inboxKey)
        cards = made.clips
        if (made.unreadVoices.length > 0) setCardNotice(unreadVoicesNotice(made.unreadVoices))
      } catch (err) {
        console.warn('[FinalizePage] could not make the cards:', err)
        setCardNotice(`カードを作れなかったので、カードなしで結合しました${err instanceof Error ? `（${err.message}）` : ''}`)
      }
    }
    const clips = withCardClips(availableEntries.map(clipOf), cards, card => card.clip)
    const joined = await combine(getEncodeCache(), clips)
    if (!joined) return false
    // Same clips, same order, same trim values used just above to build
    // `joined` — keeps subtitle timing aligned with the actual combined
    // output by construction, not by keeping two formulas in sync.
    const trim: TrimRecord = {
      firstStart: settings.firstShotPaddingStart,
      start: settings.trimPaddingStart,
      end: settings.trimPaddingEnd,
      lastEnd: settings.lastShotPaddingEnd,
      pauseShots: script?.shots.filter(shot => shot.keepPause && clips.some(c => c.shotId === shot.id)).length ?? 0,
    }
    showCombined({ blob: joined, clips, cueInputs: cueInputsOf(availableEntries, clips, Boolean(script?.oneTake), script?.shots), trim })
    if (script) {
      const saved = savedClipsOf(clips, takesRef.current, cards)
      // Subtitles made on the previous 結合 no longer line up with this one, nor does its burn.
      updateFinalizeProgress(script.id, { combined: { blob: joined, clips: saved, trim }, subtitles: null, burned: null }).catch(err =>
        console.warn('[FinalizePage] could not save the 結合:', err),
      )
    }
    return true
  }

  async function handleSaveFinal() {
    if (!exportBlob || !savable || !script) return
    // Copy before anything is awaited: Safari only writes the clipboard from inside the tap.
    if (script.caption) void copyCaption(script.caption)
    recordSavedVideo()
    const videos = videosToSave(exportBlob, script.title)
    if (videos.length === 1) await shareOrDownload(exportBlob, `${script.title}-final`)
    else await shareAllOrDownload(videos)
  }

  // The normal version, and the YouTube one when it's wanted and made. The
  // -youtube in its name is what tells the two apart once saved.
  function videosToSave(normal: Blob, title: string): ShareItem[] {
    const videos = [{ blob: normal, filenameBase: `${title}-final` }]
    if (youtubeEnabled && youtubeBlob) videos.push({ blob: youtubeBlob, filenameBase: `${title}-youtube` })
    return videos
  }

  // The video, its cover and its caption in one tap: what posting needs.
  async function handleSaveAll(cover: Promise<Blob>) {
    if (!exportBlob || !savable || !script) return
    // Copy before anything is awaited: Safari only writes the clipboard from inside the tap.
    if (script.caption) void copyCaption(script.caption)
    recordSavedVideo()
    await shareAllOrDownload([
      ...videosToSave(exportBlob, script.title),
      { blob: await cover, filenameBase: `${script.title}-cover` },
    ])
  }

  // YouTubeに投稿: YouTube can't be posted to by API without Google's audit,
  // so the YouTube version goes alone into the share sheet (pick YouTube
  // there), with its title copied: the share sheet can't carry one, and a
  // title left empty becomes the date.
  async function handleShareYoutube() {
    if (!youtubeBlob || !script) return
    // Copy before anything is awaited: Safari only writes the clipboard from inside the tap.
    if (script.caption) void copyCaption(youtubeTitle(script.caption))
    await shareOrDownload(youtubeBlob, `${script.title}-youtube`)
  }

  // 投稿する's cover: the frame the cover frames are at in the video posted,
  // so Instagram and TikTok show it; none when no cover went in.
  async function postCoverOffsetMs(): Promise<number | undefined> {
    const coverIn = coverFrameState !== 'failed' && (burnedCover !== null || coverImage !== null)
    const placement = coverIn ? coverPlacement : 'none'
    const duration = placement === 'last' && exportBlob ? await probeVideoDuration(exportBlob) : 0
    return coverOffsetMs(placement, clampCoverFrameCount(coverFrameCount), duration)
  }

  // Saving the video is "this is the version": record how it was made,
  // without holding up or failing the save.
  function recordSavedVideo(postAt?: string) {
    if (!settings.inboxKey) return
    try {
      sendVideoRecord(settings.inboxKey, postAt)
    } catch (err) {
      console.warn('[FinalizePage] could not build the video record:', err)
    }
  }

  // Built from what the burn and the mix actually used (see buildVideoRecord).
  function sendVideoRecord(key: string, postAt?: string) {
    if (!script) return
    const record = buildVideoRecord({
      script,
      savedAt: new Date().toISOString(),
      postAt,
      durationSec: Math.round(combinedClips.reduce((sum, c) => sum + c.end - c.start, 0) * 10) / 10,
      shotCount: combinedClips.filter(clip => !isCardClip(clip)).length,
      burn: burnedBlob ? burnInputs : null,
      mix: mixed ? mixInputs : null,
      voicePreset,
      trim: combined?.trim ?? null,
    })
    postVideoRecord(key, record).catch(err => console.warn('[FinalizePage] could not send the video record:', err))
  }

  // The caption Claude wrote with the script, ready to paste into TikTok.
  function handleCopyCaption() {
    if (script?.caption) void copyCaption(script.caption)
  }

  async function copyCaption(caption: string) {
    try {
      await navigator.clipboard.writeText(caption)
      setCaptionCopy('copied')
    } catch {
      setCaptionCopy('failed')
    }
    // Restart the 2s from the latest tap, so an earlier tap's timer can't
    // cut the new message short.
    clearTimeout(captionCopyTimerRef.current)
    captionCopyTimerRef.current = setTimeout(() => setCaptionCopy('idle'), 2000)
  }

  if (!script) {
    return (
      <div style={{ padding: 24, color: 'var(--text-muted)' }}>
        スクリプトが見つかりません
      </div>
    )
  }

  return (
    <div className={styles.page}>
      <div className={styles.header}>
        <button
          className={styles.backBtn}
          onClick={() => navigate(`/scripts/${script.id}/shots`)}
          disabled={subtitleProcessing}
        >
          ‹ 戻る
        </button>
        <h1 className={styles.heading}>動画を仕上げる</h1>
      </div>

      {loading ? (
        <p className={styles.missing}>読み込み中...</p>
      ) : loadError ? (
        <p className={styles.missing}>{loadError}</p>
      ) : (
        <>
          <WizardSteps current={step} completed={completedSteps} onSelect={goToStep} disabled={subtitleProcessing} />

          {step === 'trim' && (
            <div className={styles.stepBody}>
              {selected?.url ? (
                <div className={styles.shotEntry}>
                  <div className={styles.shotNav}>
                    <button
                      type="button"
                      className={styles.shotNavBtn}
                      aria-label="前のショット"
                      disabled={prevIndex < 0}
                      onClick={() => setSelectedShotId(entries[prevIndex].shotId)}
                    >
                      ‹
                    </button>
                    <select
                      aria-label="ショットを選ぶ"
                      className={styles.shotSelect}
                      value={selected.shotId}
                      onChange={e => setSelectedShotId(e.target.value)}
                    >
                      {entries.map((entry, i) => (
                        <option key={entry.shotId} value={entry.shotId} disabled={!entry.url}>
                          {i + 1}. {shotMeta(entry)}｜{stripEmphasis(entry.text)}
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      className={styles.shotNavBtn}
                      aria-label="次のショット"
                      disabled={nextIndex < 0}
                      onClick={() => setSelectedShotId(entries[nextIndex].shotId)}
                    >
                      ›
                    </button>
                  </div>
                  <p className={styles.shotEntryText}>
                    <span className={styles.shotCounter}>{selectedIndex + 1} / {entries.length}</span>
                    <span>{stripEmphasis(selected.text)}</span>
                  </p>
                  <ShotTrimmer
                    url={selected.url}
                    nextUrl={entries[selectedIndex + 1]?.url ?? null}
                    duration={selected.duration}
                    trimStart={selected.trimStart}
                    trimEnd={selected.trimEnd || selected.duration}
                    onDurationKnown={duration => setDurationOnce(selected.shotId, duration)}
                    onChange={(trimStart, trimEnd) =>
                      updateEntry(selected.shotId, { trimStart, trimEnd, trimEdited: true })
                    }
                    onResetToAuto={
                      selected.autoTrim && selected.trimEdited
                        ? () => updateEntry(selected.shotId, { ...autoTrimRange(selected), trimEdited: false })
                        : undefined
                    }
                  />
                  <label className={styles.pauseToggle}>
                    <input
                      type="checkbox"
                      checked={script.shots.find(shot => shot.id === selected.shotId)?.keepPause ?? false}
                      onChange={e => setKeepPause(selected, e.target.checked)}
                    />
                    このショットの後に間を残す
                  </label>
                </div>
              ) : (
                <p className={styles.missing}>保存された動画がありません</p>
              )}

              <button
                className={styles.finalizeBtn}
                onClick={oneTake ? handleOneTakeNext : handleCombine}
                disabled={!canCombine || combining}
              >
                {combineStatus.state === 'combining'
                  ? combineLabel(combineStatus.phase, combineStatus.progress, oneTake)
                  : detectingCount > 0
                    ? `前後の無音を検出中... (残り${detectingCount})`
                    : oneTake ? '次へ' : '結合する'}
              </button>

              {combineStatus.state === 'combining' && (
                <CancelProcessing
                  progress={`${combineStatus.phase}:${combineStatus.progress}`}
                  onCancel={cancelCombine}
                />
              )}

              {combineStatus.state === 'cancelled' && <p className={styles.missing}>中断しました</p>}

              {cardNotice && <p className={styles.missing}>{cardNotice}</p>}

              {combineStatus.state === 'error' && (
                <p className={styles.missing}>
                  {oneTake ? '動画の準備' : '結合'}に失敗しました: {combineStatus.error}
                </p>
              )}

              {!oneTake && combineStatus.state === 'done' && combinedUrl && (
                <div className={styles.shotEntry}>
                  <p className={styles.shotEntryText}>結合結果</p>
                  <video className={styles.preview} src={combinedUrl} controls playsInline />
                  <button
                    className={styles.finalizeBtn}
                    onClick={() => markStepDone('trim', 'subtitle')}
                  >
                    次へ
                  </button>
                </div>
              )}
            </div>
          )}

          {step === 'subtitle' && combinedBlob && (
            <div className={styles.stepBody}>
              {openingCard && (
                <OpeningCardPreview
                  plan={openingCard}
                  video={combinedBlob}
                  style={settings.openingStyle}
                  onStyleChange={openingStyle => updateSettings({ openingStyle })}
                />
              )}
              <SubtitleWorkflow
                key={combinedUrl}
                combinedBlob={combinedBlob}
                shotCueInputs={combined?.cueInputs ?? []}
                state={subtitleState}
                onStateChange={setSubtitleState}
                hookSettings={hookSettings}
                onHookSettingsChange={updateSettings}
                inboxKey={settings.inboxKey}
                scriptJapanese={script?.japanese}
                oneTake={oneTake}
                lineImages={lineImages}
                cinemaLook={cinemaLook}
                scene={scene}
                question={question}
                translationOnly={script?.translationOnly}
                // Saved to the script, so leaving the step and coming back keeps the pick.
                onCinemaLookChange={look => script && updateScript(script.id, { look: look ?? 'none' })}
                burn={async (cues, position, onProgress, signal) => {
                  // The 冒頭カード's voice must be read before it's burned in, timed to it.
                  const burnHook = withOpeningCard(hook, await openingCardReady())
                  burnInputsRef.current = { hook: burnHook, cues, position, durations: combinedClips.map(c => c.end - c.start) }
                  burnedCoverRef.current = null
                  const cover = await burnCoverFor(cues, burnHook.openingCard)
                  const burned = await burnSubtitlesByShot(
                    getEncodeCache(),
                    combinedClips,
                    combinedBlob,
                    cues,
                    position,
                    burnHook,
                    onProgress,
                    signal,
                    oneTake && cues.length > 0 ? cues[0].end : undefined,
                    cover,
                  )
                  burnedCoverRef.current = burned.cover && cover ? cover : null
                  // Burned as one video, the card was left out: the audio mustn't wait for it.
                  if (!burned.opening && burnInputsRef.current) burnInputsRef.current = { ...burnInputsRef.current, hook: withOpeningCard(burnHook, null) }
                  return burned.blob
                }}
                onBurned={blob => {
                  const cover = burnedCoverRef.current
                  burnedCoverRef.current = null
                  setBurned({ blob, cover })
                  // The export's made cover is the one already in, until it's changed there.
                  if (cover) setMadeCover({ png: cover.image, drawing: false })
                  setBurnInputs(burnInputsRef.current)
                  releaseNormalizedClips(burnInputsRef.current)
                  // Kept, so a reload from here on doesn't mean burning again.
                  if (burnInputsRef.current) {
                    const saved = {
                      blob,
                      cover,
                      combinedClips: combinedClipsSignature(savedClipsOf(combinedClips, takesRef.current)),
                      inputs: burnInputsRef.current,
                    }
                    updateFinalizeProgress(script.id, { burned: saved }).catch(err =>
                      console.warn('[FinalizePage] could not save the burned video:', err),
                    )
                  }
                  setBgmAutoPending(defaultTrack !== null)
                  markStepDone('subtitle', 'bgm')
                }}
                // The audio prepared on arrival here decodes and mixes the
                // whole soundtrack; on top of Whisper that is more memory
                // than an iPhone gives the page, which then reloads.
                transcribe={async (blob, onProgress, signal) => {
                  await audioAheadRef.current
                  await preparedAudio.settled()
                  await youtubeAudio.settled()
                  return transcribeSpeech(blob, onProgress, signal)
                }}
              />
            </div>
          )}

          {step === 'bgm' && (burnedBlob ?? combinedBlob) && (
            <div className={styles.stepBody}>
              <MusicMixer
                // Deliberately NOT `finalBlob`: MusicMixer must always mix onto
                // the video from before any BGM was ever added, otherwise a
                // track/volume change re-mixes onto its own previous mixed
                // output and BGM layers stack indefinitely.
                videoBlob={(burnedBlob ?? combinedBlob) as Blob}
                initialTrackId={defaultTrack?.id ?? null}
                initialVolume={bgmVolume}
                autoMix={bgmAutoPending}
                mix={(track, trackBlob, volume) => {
                  mixInputsRef.current = { trackId: track.id, title: track.title, volume }
                  const key: FinalAudioKey = {
                    trackId: track.id,
                    volume,
                    normalize: normalizeAudio,
                    voice: voicePreset,
                    ending: bgmEnding(track.genre, bgmStopAt, cardSpans),
                    lead: burnedCover ? coverLeadSeconds(burnedCover.count) : 0,
                    ...openingAudioKeyOf(burnedBlob ? (burnInputs?.hook.openingCard ?? null) : null),
                  }
                  mixKeyRef.current = key
                  return mixForExport(preparedAudio, combinedBlob as Blob, (burnedBlob ?? combinedBlob) as Blob, trackBlob, key)
                }}
                onLeaveAuto={() => {
                  // The auto mix may be waiting on a prepared-audio job that
                  // never settles; the manual mix must not wait on it too.
                  preparedAudio.clear()
                  setBgmAutoPending(false)
                }}
                onMixed={mix => {
                  setMixed(mix)
                  setMixInputs(mix ? mixInputsRef.current : null)
                  setMixKey(mix ? mixKeyRef.current : null)
                }}
                onNext={() => {
                  setBgmAutoPending(false)
                  markStepDone('bgm', 'export')
                }}
              />
            </div>
          )}

          {step === 'export' && loudnessState === 'normalizing' && (
            <div className={styles.stepBody}>
              <p className={styles.shotEntryText}>音声を仕上げ中...</p>
            </div>
          )}

          {step === 'export' && finishedBlob && (
            <div className={styles.stepBody}>
              <p className={styles.shotEntryText}>完成した動画</p>
              {coverFrameState === 'inserting' && (
                <p className={styles.shotEntryText}>
                  {coverFrameProgress
                    ? `カバー画像を入れています（動画を作り直し中）... ${Math.round(coverFrameProgress.ratio * 100)}%`
                    : 'カバー画像を入れています...'}
                </p>
              )}
              {coverFrameState === 'inserting' && coverFrameProgress && (
                <p className={styles.missing}>そのままつなげなかった理由: {coverFrameProgress.why}</p>
              )}
              {youtubeEnabled && (
                <div className={styles.versionSwitch} role="group" aria-label="プレビューする版">
                  <button
                    type="button"
                    className={`${styles.versionBtn} ${!previewYoutube ? styles.versionBtnActive : ''}`}
                    aria-pressed={!previewYoutube}
                    onClick={() => setPreviewYoutube(false)}
                  >
                    SNS用
                  </button>
                  <button
                    type="button"
                    className={`${styles.versionBtn} ${previewYoutube ? styles.versionBtnActive : ''}`}
                    aria-pressed={previewYoutube}
                    onClick={() => setPreviewYoutube(true)}
                  >
                    YouTube用
                  </button>
                </div>
              )}
              {previewUrl && <video className={styles.preview} src={previewUrl} controls playsInline />}
              {madeCoverWanted && !madeCover.png && autoCover === 'failed' && (
                <p className={styles.missing}>
                  カバーを自動で作れなかったため、このままではカバーなしで保存されます。「カバー画像を作る」から作ってください
                </p>
              )}
              {coverFrameState === 'failed' && (
                <p className={styles.missing}>カバー画像を入れられなかったため、カバーなしで保存されます</p>
              )}
              {loudnessState === 'failed' && (
                <p className={styles.missing}>音声の自動調整に失敗したため、元の音声のまま保存されます</p>
              )}
              {mixed && (
                <div className={styles.bgmRow}>
                  <span className={styles.bgmTitle}>BGM: {mixed.trackTitle}</span>
                  {/* Falls back to the pre-BGM video; the BGM step stays done,
                      since no BGM is a valid outcome of it. */}
                  <button className={styles.removeBgmBtn} onClick={() => setMixed(null)}>
                    BGMを外す
                  </button>
                </div>
              )}
              {openingCover ? (
                <p className={styles.missing}>サムネは冒頭カード（英語と日本語が出そろった暖簾）になります</p>
              ) : (
              <CoverFrameSettings
                source={settings.coverFrameSource}
                madeCover={madeCover.png}
                image={pickedCover}
                onImageChange={setPickedCover}
                placement={settings.coverFramePlacement}
                count={settings.coverFrameCount}
                onChange={updateSettings}
              />
              )}
              <YoutubeExportSettings
                enabled={youtubeEnabled}
                trackTitle={youtubeTrack.title}
                hasBgm={mixed !== null}
                state={youtubeState}
                onChange={updateSettings}
              />
              <button className={styles.finalizeBtn} onClick={handleSaveFinal} disabled={!saveReady}>
                {youtubeEnabled && youtubeBlob ? '2本とも保存する' : '保存する'}
              </button>
              {script.caption && (
                <button className={styles.copyCaptionBtn} onClick={handleCopyCaption}>
                  {captionCopy === 'copied'
                    ? 'コピーしました'
                    : captionCopy === 'failed'
                      ? 'コピーできませんでした'
                      : 'キャプションをコピー'}
                </button>
              )}
              <PostToSns
                video={exportBlob}
                caption={script.caption ?? ''}
                inboxKey={settings.inboxKey}
                ready={savable && coverFrameState !== 'inserting'}
                coverOffsetMs={postCoverOffsetMs}
                onPosted={postAt => {
                  setReservation(postAt ? { video: exportBlob, at: postAt } : null)
                  recordSavedVideo(postAt)
                }}
              />
              {youtubeEnabled && youtubeState !== 'failed' && (
                <button className={styles.copyCaptionBtn} onClick={handleShareYoutube} disabled={!youtubeBlob}>
                  {youtubeBlob ? 'YouTubeに投稿（共有シートで YouTube を選ぶ）' : 'YouTube用を作っています...'}
                </button>
              )}
              {youtubeEnabled && youtubeState !== 'failed' && script.caption && (
                <p className={styles.youtubeScheduleHint}>タイトル用の1行がコピーされます。YouTubeの「タイトル」に貼り付けてください</p>
              )}
              {youtubeEnabled && youtubeState !== 'failed' && reservation?.video === exportBlob && (
                <p className={styles.youtubeScheduleHint}>{youtubeScheduleHint(reservation.at)}</p>
              )}
              {combinedUrl && (
                <button className={styles.copyCaptionBtn} onClick={() => setCoverOpen(open => !open)}>
                  {coverOpen ? 'カバー画像を閉じる' : 'カバー画像を作る'}
                </button>
              )}
              {coverOpen && combinedBlob && (
                <CoverMaker
                  video={combinedBlob}
                  initialWords={coverWordsOf(
                    script.shots.map(s => s.text),
                    subtitleCues.map(c => c.ja),
                    hasLineImages,
                    script.cover,
                  )}
                  filenameBase={script.title}
                  initialPosition={settings.coverTextPosition}
                  onPositionChange={coverTextPosition => updateSettings({ coverTextPosition })}
                  stickerPlacement={stickerPlacement}
                  initialStickerSpot={settings.coverStickerSpot}
                  onStickerSpotChange={coverStickerSpot => updateSettings({ coverStickerSpot })}
                  look={coverLook}
                  question={question}
                  onCoverDrawing={() => setMadeCover(c => (c.drawing ? c : { ...c, drawing: true }))}
                  onCoverDrawn={png => setMadeCover(c => ({ png: png ?? c.png, drawing: false }))}
                  saveAll={{
                    label: script.caption ? '動画・カバー・キャプションを一括保存' : '動画とカバーを一括保存',
                    save: handleSaveAll,
                    disabled: !saveReady,
                  }}
                />
              )}
            </div>
          )}
        </>
      )}
      <FinalizeTimings />
    </div>
  )
}
