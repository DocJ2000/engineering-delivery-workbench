import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { scanRepository } from './repositoryScanner.js'
import { gitExecutable } from './gitExecutable.js'

const execFileAsync = promisify(execFile)

export interface RepositoryCommitRequest {
  message: string
  paths: string[]
  confirmedDeletions: string[]
}

export interface RepositoryCommitPreview {
  branch: string
  message: string
  paths: string[]
  deletedCadPaths: string[]
}

async function git(
  repositoryPath: string,
  args: string[],
  options: { literalPathspecs?: boolean } = {},
) {
  const globals = options.literalPathspecs ? ['--literal-pathspecs'] : []
  const { stdout } = await execFileAsync(
    gitExecutable(),
    [...globals, '-C', repositoryPath, ...args],
    {
      encoding: 'utf8',
      windowsHide: true,
      maxBuffer: 10 * 1024 * 1024,
    },
  )
  return stdout.replace(/[\r\n]+$/, '')
}

// Windows 把整条命令一次交给 CreateProcess，命令行上限 32767 个字符。
// 一次上传上千个改动文件时（路径总长可到十万字符），把所有路径塞进一条 git add
// 会让 spawn 直接报 ENAMETOOLONG，用户只会看到「操作没有完成」。
// 按字符预算分批执行，效果与一次 add/reset 相同，只是多调用几次。
const PATHSPEC_CHARS_PER_CALL = 8000

export function batchPathspecs(paths: string[], budget = PATHSPEC_CHARS_PER_CALL) {
  const batches: string[][] = []
  let batch: string[] = []
  let used = 0
  for (const path of paths) {
    const cost = path.length + 1
    if (batch.length && used + cost > budget) {
      batches.push(batch)
      batch = []
      used = 0
    }
    batch.push(path)
    used += cost
  }
  if (batch.length) batches.push(batch)
  return batches
}

async function stagePaths(repositoryPath: string, paths: string[]) {
  for (const batch of batchPathspecs(paths)) {
    await git(repositoryPath, ['add', '--', ...batch], { literalPathspecs: true })
  }
}

async function unstagePaths(repositoryPath: string, paths: string[]) {
  for (const batch of batchPathspecs(paths)) {
    await git(repositoryPath, ['reset', '--', ...batch], { literalPathspecs: true })
  }
}

function validateMessage(message: string) {
  const normalized = message.trim()
  if (!normalized) throw new Error('提交说明不能为空')
  if (normalized.length > 200) throw new Error('提交说明不能超过 200 个字符')
  return normalized
}

export async function previewRepositoryCommit(
  repositoryPath: string,
  request: RepositoryCommitRequest,
): Promise<RepositoryCommitPreview> {
  const message = validateMessage(request.message)
  const paths = [...new Set(request.paths)]
  if (!paths.length) throw new Error('至少选择一个文件')

  const staged = await git(repositoryPath, ['diff', '--cached', '--name-only', '-z'])
  if (staged) throw new Error('暂存区已有其他文件，请先处理后再继续')

  const repository = await scanRepository(repositoryPath)
  const changesByPath = new Map(repository.changes.map((change) => [change.path, change]))
  if (paths.some((path) => !changesByPath.has(path))) {
    throw new Error('选择的文件不在当前修改列表中')
  }

  const deletedCadPaths = paths.filter((path) => {
    const change = changesByPath.get(path)
    return change?.kind === 'deleted' && change.isCad
  })
  const confirmed = new Set(request.confirmedDeletions)
  if (deletedCadPaths.some((path) => !confirmed.has(path))) {
    throw new Error('删除的 CAD 文件尚未逐项确认')
  }

  return {
    branch: repository.branch,
    message,
    paths,
    deletedCadPaths,
  }
}

export async function commitRepositoryChanges(
  repositoryPath: string,
  request: RepositoryCommitRequest,
) {
  const preview = await previewRepositoryCommit(repositoryPath, request)
  await stagePaths(repositoryPath, preview.paths)

  try {
    await git(repositoryPath, ['commit', '-m', preview.message])
  } catch (error) {
    await unstagePaths(repositoryPath, preview.paths)
    throw error
  }

  return {
    commit: await git(repositoryPath, ['rev-parse', '--short', 'HEAD']),
    branch: preview.branch,
    paths: preview.paths,
  }
}
