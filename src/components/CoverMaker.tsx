import { useEffect, useRef, useState } from 'react'
import {
  COVER_HEIGHT,
  COVER_STICKER_SIZE,
  COVER_WIDTH,
  canvasToPng,
  clampStickerSpot,
  coverStartTime,
  coverStickerSpot,
  drawCover,
  type CoverLook,
  type CoverStickerSpot,
  type CoverWords,
} from '../utils/coverImage'
import type { QuestionCardPlan } from '../utils/questionCard'
import { shareOrDownload } from '../utils/shareOrDownload'
import { openVideoStills, type VideoStills } from '../utils/videoStills'
import type { StickerPlacement } from '../utils/subtitleSticker'
import styles from './CoverMaker.module.css'

/** How long the cover has to stay put before it is sent to onCoverDrawn. */
export const COVER_SETTLE_MS = 600

interface Props {
  /** The combined video before subtitles, so the cover has no burned-in lines. */
  video: Blob
  /** The words found in the script, editable here before saving. */
  initialWords: CoverWords
  filenameBase: string
  /** 0-100, where the words start: the position used last time. */
  initialPosition: number
  /** Called when the slider moves, so the next cover starts there. */
  onPositionChange: (position: number) => void
  /** Where the video's first frame has its sticker; the cover puts it there too until it is dragged. */
  stickerPlacement: StickerPlacement
  /** Where the sticker was dragged to last time; null = where the video has it. */
  initialStickerSpot: CoverStickerSpot | null
  /** Called when a drag ends or the sticker goes back, so the next cover starts there. */
  onStickerSpotChange: (spot: CoverStickerSpot | null) => void
  /** The video's film look, for the picture; null = as shot. */
  look?: CoverLook | null
  /** 質問カード, up top as in the video; null = none. */
  question?: QuestionCardPlan | null
  /**
   * A button above the cover-only save that saves the cover along with
   * other things in one tap. It gets the cover still being encoded, so the
   * page can do what must happen inside the tap (copying to the clipboard)
   * before waiting for it.
   */
  /**
   * Called as soon as the cover changes, then with its PNG once it has
   * stayed put for a moment (null if it couldn't be encoded), so the page
   * can put it in the video as frames of its own and hold the saves until
   * it has. Closing the maker sends what is still pending.
   */
  onCoverDrawing?: () => void
  onCoverDrawn?: (cover: Blob | null) => void
  saveAll?: {
    label: string
    save: (cover: Promise<Blob>) => Promise<void>
    /** While the video it saves isn't ready (e.g. the cover frames going in). */
    disabled?: boolean
  }
}

/**
 * Pick a frame with the slider and save it as a 1080×1920 PNG with the
 * episode's English phrase and Japanese word on it, and the first shot's
 * sticker, for the profile grid.
 * Frames are decoded one at a time (openVideoStills) rather than by a
 * <video> player, so the page's own preview stays up beside it.
 */
export default function CoverMaker({
  video,
  initialWords,
  filenameBase,
  initialPosition,
  onPositionChange,
  stickerPlacement,
  initialStickerSpot,
  onStickerSpotChange,
  look = null,
  question = null,
  onCoverDrawing,
  onCoverDrawn,
  saveAll,
}: Props) {
  const stillsRef = useRef<VideoStills | null>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const frameRef = useRef<HTMLDivElement>(null)
  /** While dragging: how far the finger is from the sticker's center, so it doesn't jump under it. */
  const dragRef = useRef<CoverStickerSpot | null>(null)
  const [duration, setDuration] = useState(0)
  const [time, setTime] = useState(0)
  const [ready, setReady] = useState(false)
  const [words, setWords] = useState<CoverWords>(initialWords)
  const [position, setPosition] = useState(initialPosition)
  const [movedSticker, setMovedSticker] = useState<CoverStickerSpot | null>(initialStickerSpot)
  const sticker = coverStickerSpot(stickerPlacement, movedSticker)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  /** Bumped when a newly picked frame is drawn. */
  const [frameDrawn, setFrameDrawn] = useState(0)
  /** Whether a change hasn't been sent to onCoverDrawn yet. */
  const coverPendingRef = useRef(false)
  const onCoverDrawnRef = useRef(onCoverDrawn)
  onCoverDrawnRef.current = onCoverDrawn

  function redraw() {
    const frame = stillsRef.current?.canvas
    const ctx = canvasRef.current?.getContext('2d')
    if (!frame || !ctx) return
    drawCover(ctx, frame, frame.width, frame.height, words, position, sticker, look, question)
  }
  // A frame decoded after a later render draws with that render's words.
  const redrawRef = useRef(redraw)
  redrawRef.current = redraw
  /** The frame the slider asked for while another was still being decoded; only the latest counts. */
  const wantedRef = useRef<number | null>(null)
  const showingRef = useRef(false)

  // Draw again whenever the words or where they and the sticker sit change; frame changes redraw on 'seeked'.
  useEffect(() => {
    if (ready) redraw()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [words, position, movedSticker, look, question, ready])

  // Tell the page the cover changed, and send it once it settles.
  useEffect(() => {
    if (!ready || !onCoverDrawn) return
    onCoverDrawing?.()
    coverPendingRef.current = true
    const timer = setTimeout(() => sendCover(canvasRef.current), COVER_SETTLE_MS)
    return () => clearTimeout(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [words, position, movedSticker, look, question, ready, frameDrawn])

  // Closing the maker sends a change still waiting to settle. The canvas is
  // taken now: its ref is cleared before this cleanup runs.
  useEffect(() => {
    const canvas = canvasRef.current
    return () => sendCover(canvas)
  }, [])

  function sendCover(canvas: HTMLCanvasElement | null) {
    if (!coverPendingRef.current || !canvas) return
    coverPendingRef.current = false
    canvasToPng(canvas).then(
      png => onCoverDrawnRef.current?.(png),
      err => {
        console.warn('[CoverMaker] could not encode the cover:', err)
        onCoverDrawnRef.current?.(null)
      },
    )
  }

  useEffect(() => {
    let cancelled = false
    openVideoStills(video).then(
      stills => {
        if (cancelled) {
          stills.dispose()
          return
        }
        stillsRef.current = stills
        setDuration(stills.duration)
        const start = coverStartTime(stills.duration)
        setTime(start)
        void showFrame(start)
      },
      err => {
        if (!cancelled) setError(`カバー用のコマを読み込めませんでした: ${err instanceof Error ? err.message : String(err)}`)
      },
    )
    return () => {
      cancelled = true
      stillsRef.current?.dispose()
      stillsRef.current = null
    }
  }, [video])

  async function showFrame(time: number) {
    wantedRef.current = time
    if (showingRef.current) return
    showingRef.current = true
    try {
      while (wantedRef.current !== null) {
        const next = wantedRef.current
        wantedRef.current = null
        const stills = stillsRef.current
        if (!stills || !(await stills.show(next))) continue
        setReady(true)
        redrawRef.current()
        setFrameDrawn(n => n + 1)
      }
    } catch (err) {
      console.warn('[CoverMaker] could not decode the frame:', err)
    } finally {
      showingRef.current = false
    }
  }

  function handleSlide(value: number) {
    setTime(value)
    void showFrame(value)
  }

  /** The pointer's spot on the cover, in the same units as the sticker's. */
  function pointerSpot(e: React.PointerEvent): CoverStickerSpot | null {
    const rect = frameRef.current?.getBoundingClientRect()
    if (!rect || rect.width === 0 || rect.height === 0) return null
    return { x: (e.clientX - rect.left) / rect.width, y: ((e.clientY - rect.top) / rect.height) * 100 }
  }

  function handleStickerDown(e: React.PointerEvent<HTMLDivElement>) {
    const at = pointerSpot(e)
    if (!at) return
    e.currentTarget.setPointerCapture(e.pointerId)
    dragRef.current = { x: sticker.x - at.x, y: sticker.y - at.y }
  }

  function handleStickerMove(e: React.PointerEvent<HTMLDivElement>) {
    const offset = dragRef.current
    const at = offset && pointerSpot(e)
    if (!offset || !at) return
    setMovedSticker(clampStickerSpot({ x: at.x + offset.x, y: at.y + offset.y }))
  }

  function handleStickerUp() {
    if (!dragRef.current) return
    dragRef.current = null
    onStickerSpotChange(movedSticker)
  }

  function handleStickerReset() {
    setMovedSticker(null)
    onStickerSpotChange(null)
  }

  async function runSave(save: (cover: Promise<Blob>) => Promise<unknown>) {
    const canvas = canvasRef.current
    if (!canvas) return
    setSaving(true)
    setError(null)
    try {
      redraw()
      await save(canvasToPng(canvas))
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className={styles.maker}>
      <div className={styles.frame} ref={frameRef}>
        <canvas ref={canvasRef} className={styles.canvas} width={COVER_WIDTH} height={COVER_HEIGHT} />
        {/* Where the profile grid crops the cover. */}
        <div className={styles.gridGuide} aria-hidden="true" />
        {ready && words.sticker.trim() && (
          <div
            className={styles.stickerHandle}
            style={{
              left: `${sticker.x * 100}%`,
              top: `${sticker.y}%`,
              width: `${(COVER_STICKER_SIZE / COVER_WIDTH) * 100}%`,
            }}
            role="img"
            aria-label="ステッカー(ドラッグで移動)"
            onPointerDown={handleStickerDown}
            onPointerMove={handleStickerMove}
            onPointerUp={handleStickerUp}
            onPointerCancel={handleStickerUp}
          />
        )}
      </div>
      <p className={styles.hint}>点線の内側がプロフィールの一覧に表示される範囲です。ステッカーはドラッグで動かせます</p>

      <label className={styles.field}>
        <span>コマを選ぶ</span>
        <input
          type="range"
          min={0}
          max={duration || 0}
          step={0.05}
          value={time}
          disabled={!duration}
          onChange={e => handleSlide(Number(e.target.value))}
        />
      </label>
      <label className={styles.field}>
        <span>文字の位置(上 ↔ 下)</span>
        <input
          type="range"
          min={0}
          max={100}
          step={1}
          value={position}
          onChange={e => {
            const value = Number(e.target.value)
            setPosition(value)
            onPositionChange(value)
          }}
        />
      </label>
      <label className={styles.field}>
        <span>英語(黄色)</span>
        <input
          className={styles.text}
          value={words.en}
          onChange={e => setWords(w => ({ ...w, en: e.target.value }))}
          placeholder="reckon"
        />
      </label>
      <label className={styles.field}>
        <span>日本語(ミント)</span>
        <input
          className={styles.text}
          value={words.ja}
          onChange={e => setWords(w => ({ ...w, ja: e.target.value }))}
          placeholder="renkon レンコン"
        />
      </label>
      <label className={styles.field}>
        <span>ステッカー(絵文字・空欄でなし)</span>
        <input
          className={styles.text}
          value={words.sticker}
          onChange={e => setWords(w => ({ ...w, sticker: e.target.value }))}
          placeholder="🪷"
        />
      </label>
      {movedSticker && words.sticker.trim() && (
        <button className={styles.resetBtn} onClick={handleStickerReset}>
          ステッカーを元の位置に戻す
        </button>
      )}

      {error && <p className={styles.error}>{error}</p>}
      {saveAll && (
        <button className={styles.saveBtn} onClick={() => runSave(saveAll.save)} disabled={!ready || saving || saveAll.disabled}>
          {saving ? '書き出し中...' : saveAll.label}
        </button>
      )}
      <button
        className={saveAll ? styles.coverOnlyBtn : styles.saveBtn}
        onClick={() => runSave(async cover => shareOrDownload(await cover, `${filenameBase}-cover`))}
        disabled={!ready || saving}
      >
        {saving ? '書き出し中...' : saveAll ? 'カバー画像だけ保存' : 'カバー画像を保存'}
      </button>
    </div>
  )
}
