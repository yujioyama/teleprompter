// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { HEARD_VOICES } from '../src/utils/voiceEffects'
import { HEARD_VOICE_NAMES, handleMcpRequest, RECORDS_TOOL_NAME, SUBTITLES_TOOL_NAME, TOOL_NAME, type McpDeps } from './mcp.js'
import { createInboxStore, type InboxStore } from './inboxStore.js'
import { createSubtitleStore, type SubtitleStore } from './subtitleStore.js'
import { createRecordStore, type RecordStore } from './recordStore.js'
import { sampleRecord } from './testing/videoRecords.js'
import { createFakeRedis } from './testing/fakeRedis.js'
import { JAPANESE_SUBTITLE_RULES } from '../shared/japaneseSubtitles.js'

let store: InboxStore
let subtitles: SubtitleStore
let records: RecordStore
let deps: McpDeps

beforeEach(() => {
  vi.stubEnv('INBOX_SECRET', 'secret')
  const { redis } = createFakeRedis()
  store = createInboxStore(redis, () => new Date('2026-10-09T00:00:00.000Z'), () => 'id-1')
  subtitles = createSubtitleStore(redis)
  records = createRecordStore(redis)
  deps = { inbox: () => store, subtitles: () => subtitles, records: () => records }
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

function rpc(body: unknown, key = 'secret') {
  return new Request(`https://app.test/api/mcp?key=${key}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify(body),
  })
}

function callTool(args: Record<string, unknown>, key?: string, name = TOOL_NAME) {
  return rpc({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, key)
}

describe('handleMcpRequest', () => {
  it('rejects a wrong key before touching the store', async () => {
    const getStore = vi.fn(() => store)
    const res = await handleMcpRequest(callTool({ title: 'a', script: 'b' }, 'wrong'), { ...deps, inbox: getStore })
    expect(res.status).toBe(401)
    expect(getStore).not.toHaveBeenCalled()
  })

  it('rejects a request with no key', async () => {
    const getStore = vi.fn(() => store)
    const req = new Request('https://app.test/api/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    })
    const res = await handleMcpRequest(req, { ...deps, inbox: getStore })
    expect(res.status).toBe(401)
    expect(getStore).not.toHaveBeenCalled()
  })

  it('rejects an unauthenticated GET with 401, not 405', async () => {
    const res = await handleMcpRequest(new Request('https://app.test/api/mcp'), deps)
    expect(res.status).toBe(401)
  })

  it('answers GET with 405, since it offers no event stream', async () => {
    const res = await handleMcpRequest(new Request('https://app.test/api/mcp?key=secret'), deps)
    expect(res.status).toBe(405)
  })

  it('initializes and lists the tools, telling Claude to write one shot per line', async () => {
    const init = await handleMcpRequest(
      rpc({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
      }),
      deps,
    )
    expect(init.status).toBe(200)

    const res = await handleMcpRequest(rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' }), deps)
    const { result } = await res.json()
    expect(result.tools.map((t: { name: string }) => t.name)).toEqual([TOOL_NAME, SUBTITLES_TOOL_NAME, RECORDS_TOOL_NAME])
    expect(result.tools[0].description).toContain('1ショット＝1行')
    expect(result.tools[0].description).toContain('*…*')
    expect(result.tools[0].description).toContain('絵文字を1つだけ')
    expect(Object.keys(result.tools[0].inputSchema.properties)).toEqual(['title', 'script', 'caption', 'type', 'japanese', 'images', 'heard', 'heardIcon', 'heardVoice', 'heardName', 'heardCast', 'scene', 'translationOnly', 'cover', 'opening', 'question', 'cards', 'thought'])
    expect(result.tools[0].description).toContain('images には')
    expect(result.tools[0].description).toContain('question には')
    expect(result.tools[0].description).toContain('ステッカーも妖精も一切出ません')
    expect(result.tools[0].description).toContain('クレジットが要らない画像を優先')
    expect(result.tools[1].description).toContain('request_id')
    expect(Object.keys(result.tools[1].inputSchema.properties)).toEqual(['request_id', 'lines'])
  })

  describe('cards and thought', () => {
    it('keeps the cards in line order and the 心の声 lines, and says so', async () => {
      const res = await handleMcpRequest(callTool({
        title: 'Sometime',
        script: 'A\nB\nC\nD\nE\nF\nG',
        heard: [2],
        thought: [5, 3, 5],
        cards: [{ afterLine: 6, text: '2 days later' }, { afterLine: 1, text: 'That night', background: 'peach' }, { afterLine: 3, text: 'Meanwhile', background: 'grape' }],
      }), deps)
      const { result } = await res.json()
      expect(result.isError).toBeUndefined()
      expect(result.content[0].text).toContain('心の声2行')
      expect(result.content[0].text).toContain('カード3枚')
      const item = (await store.list())[0]
      expect(item.thought).toEqual([3, 5])
      expect(item.cards).toEqual([
        { afterLine: 1, text: 'That night', background: 'peach' },
        { afterLine: 3, text: 'Meanwhile' },
        { afterLine: 6, text: '2 days later' },
      ])
    })

    it('takes an https picture as a card background', async () => {
      await handleMcpRequest(callTool({ title: 'a', script: 'A\nB', cards: [{ afterLine: 1, text: 'Later', background: 'https://img.test/sky.jpg' }] }), deps)
      expect((await store.list())[0].cards).toEqual([{ afterLine: 1, text: 'Later', background: 'https://img.test/sky.jpg' }])
    })

    it('keeps the Japanese under a card', async () => {
      await handleMcpRequest(callTool({ title: 'a', script: 'A\nB\nC', cards: [{ afterLine: 1, text: '2 days later', ja: '2日後' }, { afterLine: 2, text: 'Later' }] }), deps)
      expect((await store.list())[0].cards).toEqual([{ afterLine: 1, text: '2 days later', ja: '2日後' }, { afterLine: 2, text: 'Later' }])
    })

    it('leaves both off a script with none', async () => {
      await handleMcpRequest(callTool({ title: 'a', script: 'A\nB', cards: [], thought: [] }), deps)
      expect((await store.list())[0]).not.toHaveProperty('cards')
      expect((await store.list())[0]).not.toHaveProperty('thought')
    })

    it.each([
      ['a card after the last line', { cards: [{ afterLine: 2, text: 'x' }] }],
      ['two cards in one place', { cards: [{ afterLine: 1, text: 'x' }, { afterLine: 1, text: 'y' }] }],
      ['a background that is neither', { cards: [{ afterLine: 1, text: 'x', background: 'neon' }] }],
      ['a thought line past the end', { thought: [3] }],
      ['a line both heard and thought', { heard: [1], thought: [1] }],
      ['a thought line in the cast', { heardCast: [{ lines: [2] }], thought: [2] }],
    ])('refuses %s and stores nothing', async (_, args) => {
      const res = await handleMcpRequest(callTool({ title: 'a', script: 'A\nB', ...args }), deps)
      expect((await res.json()).result.isError).toBe(true)
      expect(await store.list()).toEqual([])
    })

    it('tells Claude how to use them', async () => {
      const res = await handleMcpRequest(rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' }), deps)
      const { result } = await res.json()
      const description = result.tools[0].description
      expect(description).toContain('cards には')
      expect(description).toContain('場面が変わるところ')
      expect(description).toContain('最大6枚')
      expect(description).toContain('ja には')
      expect(description).not.toContain('声は入りません')
      expect(description).toContain('thought には')
      expect(result.tools.find((t: { name: string }) => t.name === RECORDS_TOOL_NAME).description).toContain('thought（心の声')
    })
  })

  describe('heard', () => {
    it('keeps which lines the other person says, in order and once each', async () => {
      const res = await handleMcpRequest(callTool({ title: 'a', script: '一行目\n二行目\n三行目', heard: [3, 1, 3] }), deps)
      const { result } = await res.json()
      expect(result.isError).toBeUndefined()
      expect(result.content[0].text).toContain('相手のセリフ2行')
      expect((await store.list())[0].heard).toEqual([1, 3])
    })

    it('leaves it off a script that is all one voice', async () => {
      await handleMcpRequest(callTool({ title: 'a', script: '一行目', heard: [], heardIcon: '👩' }), deps)
      expect((await store.list())[0]).not.toHaveProperty('heard')
      expect((await store.list())[0]).not.toHaveProperty('heardIcon')
    })

    it("keeps the other person's icon with their lines", async () => {
      await handleMcpRequest(callTool({ title: 'a', script: '一行目\n二行目', heard: [1], heardIcon: '🧑‍🍳', heardVoice: 'phone' }), deps)
      expect((await store.list())[0]).toMatchObject({ heard: [1], heardIcon: '🧑‍🍳', heardVoice: 'phone' })
    })

    it('keeps each of the other people with their own lines, icon and voice', async () => {
      await handleMcpRequest(callTool({
        title: 'a',
        script: 'A\nB\nC\nD',
        heardCast: [{ lines: [3, 1], icon: '👦', voice: 'kid' }, { lines: [4], icon: '👩', voice: 'high' }],
      }), deps)
      expect((await store.list())[0]).toMatchObject({
        heard: [1, 3, 4],
        heardCast: [{ lines: [1, 3], icon: '👦', voice: 'kid' }, { lines: [4], icon: '👩', voice: 'high' }],
      })
    })

    it("keeps the other person's name, and each one's in a cast", async () => {
      await handleMcpRequest(callTool({ title: 'a', script: 'A\nB', heard: [1], heardIcon: '💇', heardName: 'Hairdresser' }), deps)
      expect((await store.list())[0]).toMatchObject({ heard: [1], heardName: 'Hairdresser' })
      await handleMcpRequest(callTool({
        title: 'b', script: 'A\nB\nC', heardCast: [{ lines: [1], icon: '👦', name: 'Kid' }, { lines: [3], icon: '👩' }],
      }), deps)
      const cast = (await store.list()).find(item => item.title === 'b')!.heardCast
      expect(cast).toEqual([{ lines: [1], icon: '👦', name: 'Kid' }, { lines: [3], icon: '👩' }])
    })

    it('keeps the scene, and leaves the name off a script that is all one voice', async () => {
      await handleMcpRequest(callTool({ title: 'a', script: 'A', heardName: 'Mom', scene: 'a wrong number' }), deps)
      const item = (await store.list())[0]
      expect(item.scene).toBe('a wrong number')
      expect(item).not.toHaveProperty('heardName')
    })

    it('keeps the question card, its translation only when sent', async () => {
      await handleMcpRequest(callTool({ title: 'q1', script: 'Honestly? Kind of.', question: { text: 'is it true japanese ppl never say no?? 😭', translation: '日本人って本当にNoって言わないの？？😭' } }), deps)
      expect((await store.list()).find(item => item.title === 'q1')!.question).toEqual({ text: 'is it true japanese ppl never say no?? 😭', translation: '日本人って本当にNoって言わないの？？😭' })
      const res = await handleMcpRequest(callTool({ title: 'q2', script: 'A', question: { text: '英語ってどうやって話せるようになったんですか？' } }), deps)
      expect(JSON.stringify(await res.json())).toContain('質問カードつき')
      expect((await store.list()).find(item => item.title === 'q2')!.question).toEqual({ text: '英語ってどうやって話せるようになったんですか？' })
    })

    it('keeps the opening card, and its Japanese only when sent', async () => {
      await handleMcpRequest(callTool({ title: 'a', script: 'A', opening: { text: 'My mom called at 3 a.m.', ja: '母から夜中の3時に電話' } }), deps)
      expect((await store.list())[0].opening).toEqual({ text: 'My mom called at 3 a.m.', ja: '母から夜中の3時に電話' })
      await handleMcpRequest(callTool({ title: 'b', script: 'A', opening: { text: 'It was late.' } }), deps)
      expect((await store.list()).find(item => item.title === 'b')!.opening).toEqual({ text: 'It was late.' })
      await handleMcpRequest(callTool({ title: 'c', script: 'A', opening: { text: "Ramen? I'm down.", phrase: "I'm down", phraseJa: "I'm down = 乗り気だよ" } }), deps)
      // A meaning line (no longer shown) is dropped.
      expect((await store.list()).find(item => item.title === 'c')!.opening).toEqual({ text: "Ramen? I'm down.", phrase: "I'm down" })
      await handleMcpRequest(callTool({ title: 'd', script: 'A', opening: { text: 'It was late.', phraseJa: '意味だけ' } }), deps)
      expect((await store.list()).find(item => item.title === 'd')!.opening).toEqual({ text: 'It was late.' })
    })

    it('keeps the cover words, filling the row left out, and drops a blank cover', async () => {
      await handleMcpRequest(callTool({ title: 'a', script: 'A', cover: { en: 'on mute' } }), deps)
      expect((await store.list())[0].cover).toEqual({ en: 'on mute', ja: '' })
      await handleMcpRequest(callTool({ title: 'b', script: 'A', cover: { en: ' ', ja: '' } }), deps)
      expect((await store.list()).find(item => item.title === 'b')).not.toHaveProperty('cover')
    })

    it('takes a line as one person’s only', async () => {
      const res = await handleMcpRequest(callTool({
        title: 'a', script: 'A\nB', heardCast: [{ lines: [1] }, { lines: [1, 2] }],
      }), deps)
      expect((await res.json()).result.isError).toBe(true)
    })

    it("offers the app's voices, the new older / young ones too", async () => {
      expect([...HEARD_VOICE_NAMES]).toEqual([...HEARD_VOICES])
      await handleMcpRequest(callTool({
        title: 'a', script: 'A\nB', heardCast: [{ lines: [1], voice: 'youngWoman' }, { lines: [2], voice: 'phoneOlderWoman' }],
      }), deps)
      expect((await store.list())[0].heardCast).toEqual([{ lines: [1], voice: 'youngWoman' }, { lines: [2], voice: 'phoneOlderWoman' }])
    })

    it('takes only the voices there are', async () => {
      const res = await handleMcpRequest(callTool({ title: 'a', script: '一行目', heard: [1], heardVoice: 'robot' }), deps)
      expect((await res.json()).result.isError).toBe(true)
      await handleMcpRequest(callTool({ title: 'b', script: '一行目', heard: [1], heardVoice: 'natural' }), deps)
      expect((await store.list())[0]).not.toHaveProperty('heardVoice')
    })

    it('takes the line numbers as text too, from a client with the older schema', async () => {
      await handleMcpRequest(callTool({ title: 'a', script: '一\n二\n三', heard: '[1,3]' }), deps)
      expect((await store.list())[0].heard).toEqual([1, 3])
      await handleMcpRequest(callTool({ title: 'b', script: '一\n二\n三', heard: '2, 3' }), deps)
      expect((await store.list())[0].heard).toEqual([2, 3])
      const res = await handleMcpRequest(callTool({ title: 'c', script: '一', heard: 'first' }), deps)
      expect((await res.json()).result.isError).toBe(true)
    })

    it('refuses a line the script does not have, saving nothing', async () => {
      const res = await handleMcpRequest(callTool({ title: 'a', script: '一行目\n二行目', heard: [3] }), deps)
      const { result } = await res.json()
      expect(result.isError).toBe(true)
      expect(result.content[0].text).toContain('3行目')
      expect(await store.list()).toEqual([])
    })
  })

  describe('images', () => {
    const IMAGE = 'https://upload.wikimedia.org/a.jpg'

    it('keeps the images with the script and says how many came', async () => {
      const res = await handleMcpRequest(
        callTool({ title: 'a', script: '一行目\n二行目', images: [{ line: 2, url: IMAGE }] }),
        deps,
      )
      const { result } = await res.json()
      expect(result.isError).toBeUndefined()
      expect(result.content[0].text).toContain('画像1枚つき')
      const [item] = await store.list()
      expect(item.images).toEqual([{ line: 2, url: IMAGE }])
      expect(item.caption).toBe('')
    })

    it('adds a credited image to the end of the caption, with its source', async () => {
      await handleMcpRequest(
        callTool({
          title: 'a',
          script: '一行目\n二行目\n三行目',
          caption: 'small things #esl',
          images: [
            { line: 1, url: IMAGE },
            { line: 2, url: IMAGE, credit: 'KKPCW / CC BY-SA 4.0', source: 'https://commons.wikimedia.org/wiki/File:A.jpg' },
            { line: 3, url: IMAGE, credit: 'Ann / CC BY 4.0' },
          ],
        }),
        deps,
      )
      const [item] = await store.list()
      expect(item.caption).toBe(
        'small things #esl\n\n画像: KKPCW / CC BY-SA 4.0 https://commons.wikimedia.org/wiki/File:A.jpg\n画像: Ann / CC BY 4.0',
      )
    })

    it.each([
      ['a line past the end', [{ line: 3, url: IMAGE }], '3行目'],
      ['two images on one line', [{ line: 1, url: IMAGE }, { line: 1, url: IMAGE }], '1行目'],
    ])('refuses %s, saving nothing', async (_name, images, message) => {
      const res = await handleMcpRequest(callTool({ title: 'a', script: '一行目\n二行目', images }), deps)
      const { result } = await res.json()
      expect(result.isError).toBe(true)
      expect(result.content[0].text).toContain(message)
      expect(await store.list()).toEqual([])
    })

    it('refuses an image that is not https', async () => {
      const res = await handleMcpRequest(
        callTool({ title: 'a', script: '一行目', images: [{ line: 1, url: 'http://example.com/a.jpg' }] }),
        deps,
      )
      const { result } = await res.json()
      expect(result.isError).toBe(true)
      expect(await store.list()).toEqual([])
    })
  })

  it('asks for at most two middle-line emoji and none on the last line', async () => {
    const init = await handleMcpRequest(
      rpc({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
      }),
      deps,
    )
    expect(init.status).toBe(200)

    const res = await handleMcpRequest(rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' }), deps)
    const { result } = await res.json()
    const description: string = result.tools[0].description
    expect(description).toContain(
      '途中の行（1行目と最終行以外）のうち、話の山場（話が転がる行や、オチの直前の盛り上がり）の行に、合計で最大2行まで絵文字を1つずつ入れます',
    )
    expect(description).not.toContain('具体的なモノや')
    expect(description).toContain('じわっと寄ります')
    expect(description).toContain('最終行には絵文字を入れません')
    expect(description).not.toContain('2行目以降には絵文字を入れません')
  })

  it('puts the script in the inbox, trimmed, with CRLF turned into LF', async () => {
    const res = await handleMcpRequest(
      callTool({ title: '  朝のルーティン ', script: '一行目\r\n二行目\r\n', caption: ' #朝活 ' }),
      deps,
    )
    const { result } = await res.json()

    expect(result.isError).toBeUndefined()
    expect(result.content[0].text).toBe('『朝のルーティン』をteleprompterに送りました（2行）。teleprompterのホーム画面に届いています。')
    expect(await store.list()).toEqual([
      { id: 'id-1', title: '朝のルーティン', body: '一行目\n二行目', caption: '#朝活', createdAt: '2026-10-09T00:00:00.000Z' },
    ])
  })

  it('replaces a waiting version with the same title and says so', async () => {
    const ids = ['v1', 'v2']
    store = createInboxStore(createFakeRedis().redis, () => new Date('2026-10-09T00:00:00.000Z'), () => ids.shift()!)
    await handleMcpRequest(callTool({ title: '朝のルーティン', script: '初版' }), deps)

    const res = await handleMcpRequest(callTool({ title: '朝のルーティン', script: '修正版' }), deps)
    const { result } = await res.json()

    expect(result.content[0].text).toBe(
      '『朝のルーティン』をteleprompterに送りました（1行）。受け取り箱にあった同じタイトルの前の版は置き換えました。teleprompterのホーム画面に届いています。',
    )
    expect((await store.list()).map(i => [i.id, i.body])).toEqual([['v2', '修正版']])
  })

  it('tells Claude to resend a fixed script under the same title', async () => {
    const res = await handleMcpRequest(rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' }), deps)
    const { result } = await res.json()
    expect(result.tools[0].description).toContain('前と同じ title で送ってください')
  })

  it('stores an empty caption when none is sent', async () => {
    await handleMcpRequest(callTool({ title: 'A', script: 'a' }), deps)
    expect((await store.list())[0].caption).toBe('')
  })

  it('reports out-of-range input as a tool error and stores nothing', async () => {
    const res = await handleMcpRequest(callTool({ title: '', script: 'a' }), deps)
    const { result } = await res.json()
    expect(result.isError).toBe(true)
    expect(result.content[0].text).toMatch(/title/)

    const long = await handleMcpRequest(callTool({ title: 'A', script: 'a', caption: 'x'.repeat(4001) }), deps)
    expect((await long.json()).result.isError).toBe(true)
    expect(await store.list()).toEqual([])
  })

  it('reports a misconfigured store as a tool error Claude can relay', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const res = await handleMcpRequest(callTool({ title: 'A', script: 'a' }), {
      ...deps,
      inbox: () => {
        throw new Error('Upstash Redis is not configured')
      },
    })
    const { result } = await res.json()
    expect(result.isError).toBe(true)
    expect(result.content[0].text).toContain('受け取り箱に保存できませんでした')
  })

  describe('type', () => {
    it('keeps Type A/B with the script and says so', async () => {
      const res = await handleMcpRequest(callTool({ title: 'Toast', script: 'I eat toast.', type: 'A' }), deps)
      const { result } = await res.json()
      expect(result.isError).toBeUndefined()
      expect(result.content[0].text).toBe('『Toast』をteleprompterに送りました（1行・Type A）。teleprompterのホーム画面に届いています。')
      expect((await store.list())[0].videoType).toBe('A')
    })

    it('stores no type when none was sent', async () => {
      await handleMcpRequest(callTool({ title: 'Toast', script: 'I eat toast.' }), deps)
      expect(await store.list()).toEqual([expect.not.objectContaining({ videoType: expect.anything() })])
    })

    it('refuses a type other than A or B', async () => {
      const res = await handleMcpRequest(callTool({ title: 'Toast', script: 'I eat toast.', type: 'C' }), deps)
      const { result } = await res.json()
      expect(result.isError).toBe(true)
      expect(await store.list()).toEqual([])
    })
  })

  describe('look', () => {
    // Routines and open chats may go on sending one for a while.
    it.each(['hollywood', 'oldFilm', 'none', 'sepia'])('accepts the script and drops a look of %s', async look => {
      const res = await handleMcpRequest(callTool({ title: 'Toast', script: 'I eat toast.', type: 'A', look }), deps)
      const { result } = await res.json()
      expect(result.isError).toBeUndefined()
      expect(result.content[0].text).toBe('『Toast』をteleprompterに送りました（1行・Type A）。teleprompterのホーム画面に届いています。')
      expect((await store.list())[0]).not.toHaveProperty('look')
    })

    it('is not offered to Claude', async () => {
      const res = await handleMcpRequest(rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' }), deps)
      const { result } = await res.json()
      expect(Object.keys(result.tools[0].inputSchema.properties)).not.toContain('look')
      expect(result.tools[0].description).not.toContain('hollywood')
    })
  })

  describe('japanese', () => {
    it('is offered, with the translation rules in the description', async () => {
      const res = await handleMcpRequest(rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' }), deps)
      const { result } = await res.json()
      expect(Object.keys(result.tools[0].inputSchema.properties)).toContain('japanese')
      expect(result.tools[0].description).toContain(JAPANESE_SUBTITLE_RULES)
    })

    it('keeps one line per script line with the script', async () => {
      const res = await handleMcpRequest(
        callTool({ title: 'A', script: 'One.\n\nTwo.\n', japanese: [' ひとつ ', 'ふたつ'] }),
        deps,
      )
      const { result } = await res.json()
      expect(result.isError).toBeUndefined()
      expect(result.content[0].text).toBe('『A』をteleprompterに送りました（2行・日本語訳つき）。teleprompterのホーム画面に届いています。')
      expect((await store.list())[0].japanese).toEqual(['ひとつ', 'ふたつ'])
    })

    it('asks for the right number of lines when the count is off, and keeps nothing', async () => {
      const res = await handleMcpRequest(callTool({ title: 'A', script: 'One.\nTwo.', japanese: ['ひとつ'] }), deps)
      const { result } = await res.json()
      expect(result.isError).toBe(true)
      expect(result.content[0].text).toBe('japanese の行数が合いません。script は2行、japanese は1行です。2行で送り直してください。')
      expect(await store.list()).toEqual([])
    })

    it('asks for the lines again without numbers when they are numbered', async () => {
      const res = await handleMcpRequest(callTool({ title: 'A', script: 'One.', japanese: ['1. ひとつ'] }), deps)
      const { result } = await res.json()
      expect(result.isError).toBe(true)
      expect(result.content[0].text).toContain('番号を付けず')
      expect(await store.list()).toEqual([])
    })

    it('stores none when none is sent', async () => {
      await handleMcpRequest(callTool({ title: 'A', script: 'a' }), deps)
      expect((await store.list())[0]).not.toHaveProperty('japanese')
    })
  })
})

describe('send_subtitles', () => {
  function sendSubtitles(args: Record<string, unknown>) {
    return handleMcpRequest(callTool(args, undefined, SUBTITLES_TOOL_NAME), deps)
  }

  it('keeps the lines for the app under their request id', async () => {
    const res = await sendSubtitles({ request_id: 'k3x9-2', lines: [' 一行目 ', '二行目'] })
    const { result } = await res.json()

    expect(result.isError).toBeUndefined()
    expect(result.content[0].text).toBe('日本語字幕2行をteleprompterに送りました。teleprompterの字幕画面に戻ると反映されます。')
    expect(await subtitles.get('k3x9-2')).toEqual(['一行目', '二行目'])
  })

  it('asks for the right number of lines when the count is off, and keeps nothing', async () => {
    const res = await sendSubtitles({ request_id: 'k3x9-3', lines: ['一行目', '二行目'] })
    const { result } = await res.json()

    expect(result.isError).toBe(true)
    expect(result.content[0].text).toContain('3行')
    expect(await subtitles.get('k3x9-3')).toBeNull()
  })

  it('rejects a malformed request id or an empty line', async () => {
    const badId = await (await sendSubtitles({ request_id: 'Not An Id', lines: ['一行目'] })).json()
    expect(badId.result.isError).toBe(true)

    const emptyLine = await (await sendSubtitles({ request_id: 'k3x9-2', lines: ['一行目', '  '] })).json()
    expect(emptyLine.result.isError).toBe(true)
    expect(await subtitles.get('k3x9-2')).toBeNull()
  })

  it('asks for the lines again without numbers when they are numbered', async () => {
    const res = await sendSubtitles({ request_id: 'k3x9-2', lines: ['1. 一行目', '2. 二行目'] })
    const { result } = await res.json()

    expect(result.isError).toBe(true)
    expect(result.content[0].text).toContain('番号')
    expect(await subtitles.get('k3x9-2')).toBeNull()
  })

  it('reports a misconfigured store as a tool error', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const res = await handleMcpRequest(callTool({ request_id: 'k3x9-1', lines: ['一行'] }, undefined, SUBTITLES_TOOL_NAME), {
      ...deps,
      subtitles: () => {
        throw new Error('Upstash Redis is not configured')
      },
    })
    const { result } = await res.json()
    expect(result.isError).toBe(true)
    expect(result.content[0].text).toContain('字幕を保存できませんでした')
  })

  describe('list_video_records', () => {
    async function textOf(res: Response) {
      const body = await res.json()
      return body.result.content[0].text as string
    }

    it('is listed', async () => {
      const res = await handleMcpRequest(rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' }), deps)
      const { result } = await res.json()
      expect(result.tools.map((t: { name: string }) => t.name)).toContain(RECORDS_TOOL_NAME)
    })

    it('returns the records saved since a date', async () => {
      await records.put(sampleRecord({ scriptId: 'old', savedAt: '2026-09-01T00:00:00.000Z' }))
      await records.put(sampleRecord())
      const res = await handleMcpRequest(callTool({ since: '2026-10-01' }, undefined, RECORDS_TOOL_NAME), deps)
      expect(JSON.parse(await textOf(res))).toEqual([sampleRecord()])
    })

    it('says so when there are none', async () => {
      const res = await handleMcpRequest(callTool({}, undefined, RECORDS_TOOL_NAME), deps)
      expect(await textOf(res)).toBe('記録はまだありません')
    })
  })
})
