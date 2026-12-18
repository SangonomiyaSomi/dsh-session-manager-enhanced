#!/usr/bin/env node
/**
 * Offline sync entry point. The desktop host spawns this detached when DSH
 * exits, so it must not import the plugin host or require a live ctx.
 */
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { configFile, dshHome, readConfig, runBackup, syncStatus, testConnection, appendLog } from './sync.js'

function parseArgs(argv) {
  const options = { command: 'backup', config: undefined, json: false }
  const positional = []
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--config') { options.config = argv[++i]; continue }
    if (arg === '--json') { options.json = true; continue }
    if (arg.startsWith('--config=')) { options.config = arg.slice('--config='.length); continue }
    positional.push(arg)
  }
  if (positional.length > 0) options.command = positional[0]
  return options
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  const options = parseArgs(argv)
  const file = options.config || configFile(env)
  const home = dshHome(env)
  if (options.command === 'status') {
    const status = await syncStatus(null, { configFile: file, env })
    return { ok: true, ...status }
  }
  if (options.command === 'test') {
    const config = readConfig(file, env)
    if (!config) throw new Error('No sync configuration at ' + file)
    return await testConnection(config, { env })
  }
  if (options.command !== 'backup') throw new Error('Unknown command: ' + options.command)
  const config = readConfig(file, env)
  if (!config) throw new Error('No sync configuration at ' + file)
  const result = await runBackup(config, { sessionsRoot: join(home, 'sessions'), dshHome: home, env })
  return result
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(result => {
    process.stdout.write(JSON.stringify(result) + '\n')
  }).catch(async error => {
    await appendLog('cli failed: ' + (error && error.message ? error.message : String(error)))
    process.stderr.write(JSON.stringify({ ok: false, error: { code: error && error.code ? error.code : 'sync-failed', message: error && error.message ? error.message : String(error) } }) + '\n')
    process.exitCode = 1
  })
}
