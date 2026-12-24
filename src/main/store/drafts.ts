/**
 * 本地草稿存储
 *
 * 设计取向：一条草稿 = 一个 json 文件，全部平铺在配置的草稿目录里。
 *
 * 为什么不塞进 settings.json 或数据库：
 * 1. 用户明确要求草稿放在本地目录，能直接在资源管理器里看到、复制、备份
 * 2. 微博正文可能有几千字，塞进配置文件会让配置越来越大、写盘越来越慢
 * 3. 单文件单草稿，即使某个文件被手改坏，也只坏这一条，不会拖垮整个草稿箱
 *
 * 文件名就是草稿 id（形如 20261224-201530-4f2a），按名字排序天然就是时间顺序。
 */
import { promises as fs } from 'node:fs'
import { join } from 'node:path'
import type { Draft, DraftStatus } from '../../shared/types'
import { getSettings } from './settings'

/** 取当前草稿目录（跟着设置走，用户改目录后立刻生效，不需要重启） */
export async function draftsDir(): Promise<string> {
  const settings = await getSettings()
  const dir = settings.composer.draftDir
  await fs.mkdir(dir, { recursive: true })
  return dir
}

/** 生成草稿 id：时间戳 + 4 位随机，既保证可排序又避免同一毫秒撞名 */
export function newDraftId(): string {
  const now = new Date()
  const pad = (n: number, w = 2): string => String(n).padStart(w, '0')
  const stamp =
    `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}` +
    `-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
  const rand = Math.floor(Math.random() * 0x10000)
    .toString(16)
    .padStart(4, '0')
  return `${stamp}-${rand}`
}

/** 只允许安全 id 参与拼路径，防止手改文件名造成路径穿越 */
function isSafeId(id: string): boolean {
  return /^[0-9a-zA-Z-]{6,40}$/.test(id)
}

function fileOf(dir: string, id: string): string {
  return join(dir, `${id}.json`)
}

/** 把任意对象规整成 Draft；缺字段用安全默认值补齐，避免界面拿到 undefined 崩掉 */
function normalize(raw: unknown, fallbackId: string): Draft | null {
  if (!raw || typeof raw !== 'object') return null
  const o = raw as Record<string, unknown>
  const id = String(o.id ?? fallbackId)
  if (!isSafeId(id)) return null
  const status = String(o.status ?? 'draft') as DraftStatus
  const allowed: DraftStatus[] = ['draft', 'scheduled', 'sending', 'sent', 'failed']
  const createdAt = Number(o.createdAt ?? Date.now())
  return {
    id,
    content: String(o.content ?? ''),
    images: Array.isArray(o.images) ? o.images.filter((x): x is string => typeof x === 'string') : [],
    visible: o.visible === 1 || o.visible === 6 ? (o.visible as 1 | 6) : 0,
    status: allowed.includes(status) ? status : 'draft',
    scheduledAt: Number.isFinite(Number(o.scheduledAt)) && Number(o.scheduledAt) > 0 ? Number(o.scheduledAt) : null,
    createdAt: Number.isFinite(createdAt) ? createdAt : Date.now(),
    updatedAt: Number.isFinite(Number(o.updatedAt)) ? Number(o.updatedAt) : Date.now(),
    error: typeof o.error === 'string' && o.error ? o.error : undefined,
    postId: typeof o.postId === 'string' && o.postId ? o.postId : undefined
  }
}

/**
 * 列出全部草稿，按更新时间倒序。
 * 单个文件读坏只跳过它，不让整个草稿箱打不开。
 */
export async function listDrafts(): Promise<Draft[]> {
  const dir = await draftsDir()
  let names: string[] = []
  try {
    names = await fs.readdir(dir)
  } catch {
    return []
  }

  const drafts: Draft[] = []
  for (const name of names) {
    if (!name.endsWith('.json')) continue
    const id = name.slice(0, -'.json'.length)
    try {
      const text = await fs.readFile(join(dir, name), 'utf-8')
      const draft = normalize(JSON.parse(text), id)
      if (draft) drafts.push(draft)
    } catch {
      /* 坏文件跳过 */
    }
  }
  return drafts.sort((a, b) => b.updatedAt - a.updatedAt)
}

/** 读一条草稿，不存在返回 null */
export async function readDraft(id: string): Promise<Draft | null> {
  if (!isSafeId(id)) return null
  const dir = await draftsDir()
  try {
    const text = await fs.readFile(fileOf(dir, id), 'utf-8')
    return normalize(JSON.parse(text), id)
  } catch {
    return null
  }
}

/**
 * 写入（新建或覆盖）一条草稿。
 * 同样用「临时文件 + rename」，避免写到一半被强杀留下半截 json。
 */
export async function writeDraft(draft: Draft): Promise<Draft> {
  if (!isSafeId(draft.id)) throw new Error('草稿 id 不合法')
  const dir = await draftsDir()
  const target = fileOf(dir, draft.id)
  const tmp = `${target}.tmp`
  const payload = { ...draft, updatedAt: Date.now() }
  await fs.writeFile(tmp, JSON.stringify(payload, null, 2), 'utf-8')
  await fs.rename(tmp, target)
  return payload
}

/** 局部更新一条草稿；草稿不存在时返回 null（而不是悄悄新建一条空草稿） */
export async function patchDraft(id: string, patch: Partial<Draft>): Promise<Draft | null> {
  const current = await readDraft(id)
  if (!current) return null
  return writeDraft({ ...current, ...patch, id: current.id, createdAt: current.createdAt })
}

/** 删除一条草稿；文件已不存在也算成功 */
export async function removeDraft(id: string): Promise<void> {
  if (!isSafeId(id)) return
  const dir = await draftsDir()
  await fs.rm(fileOf(dir, id), { force: true })
}
