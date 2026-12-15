import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { resolve, join, dirname } from 'node:path'
import { spawn } from 'node:child_process'
import { launchConfig } from '../dist/cua.js'

const launch = launchConfig()
const root = resolve('.local')
await mkdir(root, { recursive: true })
const temp = await mkdtemp(join(root, 'profile-'))
const profile = join(temp, 'profiles', 'skydive')
const args = launch.args.slice(0, -2).concat('--profile', 'skydive')
try {
  await mkdir(join(profile, 'node_modules'), { recursive: true })
  await symlink(process.cwd(), join(profile, 'node_modules', 'dsh-skydive'), 'dir')
  await writeFile(
    join(profile, 'package.json'),
    JSON.stringify({
      name: 'dsh-profile-skydive',
      private: true,
      dependencies: { 'dsh-skydive': 'file:' + process.cwd() },
      dsh: { profile: { bundles: ['dsh-skydive'] } },
    }),
  )
  const child = spawn(launch.command, args, {
    stdio: 'inherit',
    env: {
      ...process.env,
      DSH_HOME: temp,
      SKYDIVE_CUA_PARENT: temp,
      PATH: dirname(launch.command) + ':' + process.env.PATH,
    },
  })
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => child.kill(signal))
  process.exitCode = await new Promise((resolve) => {
    child.on('error', () => {
      console.error('Cannot start DSH. Check DSH_BIN or install the isolated runtime.')
      resolve(1)
    })
    child.on('exit', (code, signal) => resolve(code ?? (signal === 'SIGINT' ? 0 : 1)))
  })
} finally {
  await rm(temp, { recursive: true, force: true })
}
