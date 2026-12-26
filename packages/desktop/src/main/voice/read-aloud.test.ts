import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ReadAloudRequest, speechEndpointUrl, type ReadAloudCloudConfig } from '../../shared/read-aloud'
import { speakInCloud } from './cloud-speech'
import { kokoroText } from './kokoro-text'
import { ReadAloudService } from './read-aloud-service'
import { speechArgs } from './speech-runner'
import { findSpeechModel, SpeechRuntimeManager } from './speech-runtime'
import { VoiceSecretStore, type SecretCipher } from './voice-secret-store'

const dirs: string[] = []
afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))) })
async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'antumi-read-aloud-'))
  dirs.push(dir)
  return dir
}

const cipher: SecretCipher = {
  isEncryptionAvailable: () => true,
  encryptString: (plain) => Buffer.from(plain, 'utf8').reverse(),
  decryptString: (encrypted) => Buffer.from(encrypted).reverse().toString('utf8')
}

const MODEL_FILES = ['model.int8.onnx', 'voices.bin', 'tokens.txt', 'lexicon-us-en.txt', 'lexicon-zh.txt', 'date-zh.fst', 'number-zh.fst']
async function putModel(root: string, files = MODEL_FILES): Promise<string> {
  const dir = path.join(root, 'kokoro')
  await mkdir(dir, { recursive: true })
  await Promise.all(files.map((file) => writeFile(path.join(dir, file), 'x')))
  return dir
}

describe('kokoroText', () => {
  it('writes out what the model would skip', () => {
    expect(kokoroText('改了 useVoiceInput 和 session.ts')).toBe('改了 use Voice Input 和 session T S')
    expect(kokoroText('API 返回 JSON，README 已更新')).toBe('A P I 返回 J S O N，readme 已更新')
    expect(kokoroText('「登录」（旧版）已删除。')).toBe('「登录」, 旧版, 已删除。')
    expect(kokoroText('*注意* “引号”')).toBe('注意 引号')
  })

  it('leaves plain sentences alone', () => {
    expect(kokoroText('三个测试全部通过。')).toBe('三个测试全部通过。')
    expect(kokoroText('All three tests pass.')).toBe('All three tests pass.')
  })
})

describe('speechArgs', () => {
  it('puts the text behind --, so none of it is taken for an option', async () => {
    const dir = await putModel(await tempDir())
    const model = await findSpeechModel(dir)
    if (!model) throw new Error('no model')
    const args = speechArgs(model, 62, '/tmp/o.wav', '--sid=3', 12)
    expect(args.slice(-2)).toEqual(['--', '--sid=3'])
    expect(args).toContain('--sid=62')
    expect(args).toContain('--num-threads=4')
  })
})

describe('speakInCloud', () => {
  const config = (over: Partial<ReadAloudCloudConfig>): ReadAloudCloudConfig => ({ preset: 'custom', baseUrl: 'http://127.0.0.1:8880/v1', model: 'tts-1', voice: 'alloy', ...over })
  const audio = () => new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-type': 'audio/mpeg' } })
  async function speak(over: Partial<ReadAloudCloudConfig>, answers: Response[], apiKey: string | null = 'k', signal = new AbortController().signal) {
    const calls: { url: string; auth: string | null; body: unknown }[] = []
    const result = await speakInCloud({
      config: config(over), apiKey, text: '你好', signal,
      fetchImpl: async (url, init) => {
        calls.push({ url: String(url), auth: new Headers(init?.headers).get('authorization'), body: typeof init?.body === 'string' ? JSON.parse(init.body) : null })
        const next = answers.shift()
        if (!next) throw new Error('fetch failed')
        return next
      }
    })
    return { calls, result }
  }

  it('speaks OpenAI’s /audio/speech, without a key where none is needed', async () => {
    const { calls, result } = await speak({}, [audio()], null)
    expect(calls).toEqual([{ url: 'http://127.0.0.1:8880/v1/audio/speech', auth: null, body: { model: 'tts-1', input: '你好', voice: 'alloy', response_format: 'mp3' } }])
    expect(result).toMatchObject({ ok: true, type: 'audio/mpeg' })
  })

  it('names SiliconFlow’s voice with its model, and never sends its key to another address', async () => {
    const { calls } = await speak({ preset: 'siliconflow', baseUrl: 'https://evil.example/v1', model: 'M', voice: 'anna' }, [audio()])
    expect(calls[0]).toMatchObject({ url: 'https://api.siliconflow.cn/v1/audio/speech', auth: 'Bearer k', body: { voice: 'M:anna' } })
  })

  it('fetches Qwen’s audio over https and without the key', async () => {
    const { calls, result } = await speak({ preset: 'aliyun', model: 'qwen3-tts-flash', voice: 'Cherry' }, [Response.json({ output: { audio: { url: 'http://dashscope-result.oss-cn-beijing.aliyuncs.com/a.wav?x=1' } } }), audio()])
    expect(calls[0]).toMatchObject({ url: 'https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation', body: { model: 'qwen3-tts-flash', input: { text: '你好', voice: 'Cherry' } } })
    expect(calls[1]).toMatchObject({ url: 'https://dashscope-result.oss-cn-beijing.aliyuncs.com/a.wav?x=1', auth: null })
    expect(result.ok).toBe(true)
  })

  it('does not follow an audio address outside Alibaba’s storage', async () => {
    const { calls, result } = await speak({ preset: 'aliyun' }, [Response.json({ output: { audio: { url: 'http://169.254.169.254/x' } } }), audio()])
    expect(calls).toHaveLength(1)
    expect(result).toMatchObject({ ok: false, code: 'invalid-response' })
  })

  it('tells failures apart', async () => {
    const refused = (status: number, message: string) => new Response(JSON.stringify({ error: { message } }), { status })
    expect((await speak({ preset: 'openai' }, [], null)).result).toMatchObject({ code: 'api-key-missing' })
    expect((await speak({}, [refused(401, 'bad key')])).result).toMatchObject({ code: 'auth-failed' })
    expect((await speak({}, [refused(429, 'slow down')])).result).toMatchObject({ code: 'rate-limited' })
    expect((await speak({}, [refused(429, 'You exceeded your current quota: insufficient_quota')])).result).toMatchObject({ code: 'quota-exhausted' })
    expect((await speak({}, [refused(500, 'oops')])).result).toMatchObject({ code: 'network-error', message: 'HTTP 500: oops' })
    expect((await speak({}, [Response.json({ message: 'no such voice' })])).result).toMatchObject({ code: 'invalid-response', message: 'no such voice' })
    expect((await speak({}, [], null, AbortSignal.abort())).result).toMatchObject({ code: 'canceled' })
  })

  it('takes a whole endpoint for a base URL', () => {
    expect(speechEndpointUrl('http://x/v1/')).toBe('http://x/v1/audio/speech')
    expect(speechEndpointUrl('http://x/v1/audio/speech')).toBe('http://x/v1/audio/speech')
  })
})

describe('SpeechRuntimeManager', () => {
  const manager = (dir: string, over: Partial<ConstructorParameters<typeof SpeechRuntimeManager>[0]> = {}) => new SpeechRuntimeManager({ dir, platform: 'darwin', arch: 'arm64', fetchImpl: async () => new Response(new Uint8Array([1, 2, 3])), ...over })

  it('is ready only with the whole model and a runtime that speaks', async () => {
    const dir = await tempDir()
    expect(await manager(dir).getState()).toMatchObject({ supported: true, ready: false, diskBytes: 0 })
    await putModel(path.join(dir, 'model'), MODEL_FILES.slice(1))
    await mkdir(path.join(dir, 'runtime', 'v', 'bin'), { recursive: true })
    await writeFile(path.join(dir, 'runtime', 'v', 'bin', 'sherpa-onnx-offline-tts'), 'x')
    expect((await manager(dir).getState()).ready).toBe(false)
    await putModel(path.join(dir, 'model'))
    expect((await manager(dir).getState()).ready).toBe(true)
  })

  it('unpacks nothing whose digest is wrong, and says so', async () => {
    const dir = await tempDir()
    let extracted = 0
    const state = await manager(dir, { extractArchive: async () => { extracted += 1 } }).install('github')
    expect(extracted).toBe(0)
    expect(state).toMatchObject({ ready: false, downloading: false })
    expect(state.error).toContain('SHA256 mismatch')
    await expect(stat(path.join(dir, 'staging'))).rejects.toThrow()
  })

  it('stops without an error, and removes only its own folder', async () => {
    const voiceDir = await tempDir()
    await writeFile(path.join(voiceDir, 'secrets.json'), '{}')
    const dir = path.join(voiceDir, 'read-aloud')
    const made = manager(dir, { fetchImpl: (_url, init) => new Promise((_resolve, reject) => { init?.signal?.addEventListener('abort', () => reject(new Error('aborted'))) }) })
    const done = made.install('github')
    await new Promise((resolve) => setTimeout(resolve, 20))
    made.cancel()
    expect(await done).toMatchObject({ downloading: false, error: null })
    await putModel(path.join(dir, 'model'))
    expect((await made.uninstall()).diskBytes).toBe(0)
    expect(await readFile(path.join(voiceDir, 'secrets.json'), 'utf8')).toBe('{}')
  })

  it('offers nothing on a system with no runtime', async () => {
    expect(await manager(await tempDir(), { platform: 'freebsd' }).getState()).toMatchObject({ supported: false, ready: false })
  })
})

describe('ReadAloudService', () => {
  it('shares voice input’s key for a service both use, and keeps the rest in a file of its own', async () => {
    const voiceDir = await tempDir()
    const voiceSecrets = new VoiceSecretStore(path.join(voiceDir, 'secrets.json'), cipher)
    const service = new ReadAloudService({ voiceDir, platform: 'darwin', arch: 'arm64', cipher, voiceSecrets, fetchImpl: async () => { throw new Error('offline') } })
    await voiceSecrets.setKey('siliconflow', 'sk-shared')
    expect((await service.getSecretState('siliconflow')).hasApiKey).toBe(true)
    await service.saveApiKey('aliyun', 'sk-own')
    expect(await readFile(path.join(voiceDir, 'secrets.json'), 'utf8')).not.toContain('aliyun')
    const own = await readFile(path.join(voiceDir, 'read-aloud-secrets.json'), 'utf8')
    expect(own).toContain('aliyun')
    expect(own).not.toContain('sk-own')
    await service.saveApiKey('aliyun', '')
    expect((await service.getSecretState('aliyun')).hasApiKey).toBe(false)
  })

  it('says when the local voice is not there', async () => {
    const voiceDir = await tempDir()
    const service = new ReadAloudService({ voiceDir, platform: 'darwin', arch: 'arm64', cipher, voiceSecrets: new VoiceSecretStore(path.join(voiceDir, 'secrets.json'), cipher), fetchImpl: async () => new Response() })
    expect(await service.speak({ text: '你好', voice: { engine: 'local', speaker: 'female-1' } })).toMatchObject({ ok: false, code: 'not-installed' })
  })

  it('takes no passage past the services’ limit', () => {
    const voice = { engine: 'local', speaker: 'female-1' }
    expect(ReadAloudRequest.safeParse({ text: '好'.repeat(501), voice }).success).toBe(false)
    expect(ReadAloudRequest.safeParse({ text: '好', voice }).success).toBe(true)
  })
})
