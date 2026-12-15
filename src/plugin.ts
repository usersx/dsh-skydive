import { startLab } from './lab.ts'

// Standalone Cordis profile. Match the small lifecycle contract instead of
// shipping a second copy of Cordis or relying on a specific Desktop renderer.
export const name = 'dsh-skydive'
export const inject = ['appReady', 'appExit']

interface Host {
  get(key: 'appReady'): { onReady(fn: () => void): () => void }
  get(key: 'appExit'): (code: number) => void
  effect(fn: () => () => Promise<void>, name: string): void
}

export function apply(ctx: Host) {
  const ready = ctx.get('appReady')
  const exit = ctx.get('appExit')
  ctx.effect(() => {
    let opening: ReturnType<typeof startLab> | undefined
    let closed = false
    const off = ready.onReady(() => {
      opening = startLab({
        apiKey: process.env.DASHSCOPE_API_KEY,
        voiceStart: process.env.SKYDIVE_VOICE_START === '1',
        desktop: process.env.SKYDIVE_MAC === '1',
        native: process.env.SKYDIVE_MAC !== '1' && process.env.SKYDIVE_NATIVE === '1',
        sandbox: process.env.SKYDIVE_MAC !== '1' && process.env.SKYDIVE_NATIVE !== '1',
      })
      void opening
        .then((app) => {
          if (!closed) process.stdout.write('Skydive · ' + app.url + '\n')
        })
        .catch(() => {
          if (!closed) exit(1)
        })
    })
    return async () => {
      closed = true
      off()
      const app = await opening?.catch(() => undefined)
      await app?.close()
    }
  }, 'dsh-skydive: loopback UI')
}
