import { spawn } from 'node:child_process'

const PROBE_TIMEOUT_MS = 30_000

/** Returns the codec name of the first video stream (e.g. `h264`, `vp9`) using ffprobe. Rejects if ffprobe cannot report one. */
export function probeVideoCodec(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      'ffprobe',
      [
        '-v',
        'error',
        '-select_streams',
        'v:0',
        '-show_entries',
        'stream=codec_name',
        '-of',
        'csv=p=0',
        filePath,
      ],
      { stdio: ['ignore', 'pipe', 'pipe'], timeout: PROBE_TIMEOUT_MS }
    )
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8')
    })
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8')
    })
    child.on('error', reject)
    child.on('close', (code) => {
      const codec = stdout.trim()
      if (code === 0 && codec !== '') {
        resolve(codec)
        return
      }
      reject(
        new Error(
          `ffprobe exited with code ${String(code)} and no video codec: ${stderr.trim()}`
        )
      )
    })
  })
}
