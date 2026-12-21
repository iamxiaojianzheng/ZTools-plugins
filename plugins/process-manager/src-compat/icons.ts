/**
 * 进程可执行文件图标批量提取器（Ruck 沙箱适配版）
 *
 * 与 ZTools Node.js 原版通过临时文件 + 环境变量传参不同，
 * Ruck Webview2 纯浏览器沙箱无 fs/os 能力，因此采用：
 * 1. 纯 Web API (TextEncoder + btoa) 将每批路径 JSON 编码为 UTF-8 Base64；
 * 2. 动态分批控制单次命令行长度远低于 Windows 32KB 上限；
 * 3. 串行队列 + 内存缓存，避免重复拉起 PowerShell。
 */

import { executePowerShell } from './executor'

const MAX_BATCH_ITEMS = 30
const MAX_BATCH_BASE64_LEN = 6000
const ICON_EXTRACT_TIMEOUT_MS = 30000

const iconCache = new Map<string, string | null>() // 小写路径 -> dataURL | null
let iconQueue: Promise<void> = Promise.resolve()

/**
 * 纯 Web 标准 UTF-8 字符串转 Base64（仅产生 [A-Za-z0-9+/=]，无 shell 转义风险）
 */
function utf8ToBase64(input: string): string {
  const bytes = new TextEncoder().encode(input)
  let binary = ''
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i])
  }
  return btoa(binary)
}

/**
 * 将路径数组按数量和 Base64 长度切分为安全批次
 */
function splitPathBatches(paths: string[]): Array<{ paths: string[]; encoded: string }> {
  const batches: Array<{ paths: string[]; encoded: string }> = []
  let current: string[] = []

  for (const p of paths) {
    const candidate = [...current, p]
    const encoded = utf8ToBase64(JSON.stringify(candidate))
    if (
      current.length > 0 &&
      (candidate.length > MAX_BATCH_ITEMS || encoded.length > MAX_BATCH_BASE64_LEN)
    ) {
      batches.push({
        paths: current,
        encoded: utf8ToBase64(JSON.stringify(current))
      })
      current = [p]
    } else {
      current = candidate
    }
  }

  if (current.length > 0) {
    batches.push({
      paths: current,
      encoded: utf8ToBase64(JSON.stringify(current))
    })
  }

  return batches
}

/**
 * 生成单批次 PowerShell 图标提取脚本（32x32 PNG Base64）
 */
function buildIconExtractScript(encodedPathsJson: string): string {
  return [
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    'Add-Type -AssemblyName System.Drawing',
    `$json = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encodedPathsJson}'))`,
    '$paths = $json | ConvertFrom-Json',
    '$out = @{}',
    'foreach ($p in @($paths)) {',
    '  try {',
    '    $ico = [System.Drawing.Icon]::ExtractAssociatedIcon([string]$p)',
    '    if ($ico) {',
    '      $bmp = $ico.ToBitmap()',
    '      $ms = New-Object System.IO.MemoryStream',
    '      $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)',
    '      $out[[string]$p] = [Convert]::ToBase64String($ms.ToArray())',
    '      $ms.Dispose(); $bmp.Dispose(); $ico.Dispose()',
    '    }',
    '  } catch {}',
    '}',
    '[Console]::Out.Write(($out | ConvertTo-Json -Compress -Depth 2))'
  ].join('\n')
}

async function extractBatchWithPowerShell(
  batch: { paths: string[]; encoded: string }
): Promise<{ ok: boolean; icons: Record<string, string> }> {
  try {
    const script = buildIconExtractScript(batch.encoded)
    const res = await executePowerShell(
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      ICON_EXTRACT_TIMEOUT_MS
    )

    if (res.timedOut || res.error || res.exitCode !== 0) {
      console.warn('[Icons] PowerShell extraction failed:', res.error || res.stderr || res.exitCode)
      return { ok: false, icons: {} }
    }

    const stdout = (res.stdout || '').replace(/^\uFEFF/, '').trim()
    if (!stdout) return { ok: true, icons: {} }

    const raw = JSON.parse(stdout) as Record<string, unknown>
    const icons: Record<string, string> = {}
    for (const p of batch.paths) {
      const b64 = raw && raw[p]
      if (typeof b64 === 'string' && b64) {
        icons[p] = 'data:image/png;base64,' + b64
      }
    }
    return { ok: true, icons }
  } catch (err) {
    console.warn('[Icons] Extraction error:', err)
    return { ok: false, icons: {} }
  }
}

/**
 * 批量获取可执行文件图标（返回 path -> data:image/png;base64,...）
 */
export function getProcessIcons(paths: string[]): Promise<Record<string, string>> {
  if (!Array.isArray(paths)) return Promise.resolve({})

  const unique: string[] = []
  const seen = new Set<string>()
  for (const raw of paths) {
    if (typeof raw !== 'string') continue
    const p = raw.trim()
    if (!p) continue
    const key = p.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    unique.push(p)
  }
  if (!unique.length) return Promise.resolve({})

  const task = iconQueue.then(async () => {
    const pending = unique.filter((p) => !iconCache.has(p.toLowerCase()))
    if (pending.length > 0) {
      const batches = splitPathBatches(pending)
      for (const batch of batches) {
        const { ok, icons } = await extractBatchWithPowerShell(batch)
        if (ok) {
          for (const p of batch.paths) {
            const key = p.toLowerCase()
            if (!iconCache.has(key)) {
              iconCache.set(key, icons[p] || null)
            }
          }
        }
      }
    }

    const result: Record<string, string> = {}
    for (const p of unique) {
      const icon = iconCache.get(p.toLowerCase())
      if (icon) result[p] = icon
    }
    return result
  })

  iconQueue = task.then(
    () => undefined,
    () => undefined
  )
  return task
}
