import { startLab } from './lab.ts'

const app = await startLab({
  apiKey: process.env.DASHSCOPE_API_KEY,
  native: process.argv.includes('--native'),
})
console.log('Skydive · ' + app.url)
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    void app.close()
  })
}
