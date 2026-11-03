// 一键启动入口:默认启动打包版宿主;打包版缺失或显式传 dev 时回退到开发模式。
// 数据目录由宿主自行解析(SidecarSupervisor.FindRepositoryRoot),本脚本不做任何数据管理。
import { spawn, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'

const PROJECT_ROOT = resolve(import.meta.dirname, '..')
const PACKAGED_EXE = resolve(PROJECT_ROOT, 'dist-winui/NovelAgent.WinUI.exe')
const isWin = process.platform === 'win32'

function fail(message) {
  console.error(`[启动] ${message}`)
  process.exit(1)
}

function hasCommand(command) {
  const probe = spawnSync(command, ['--version'], { stdio: 'ignore', shell: isWin })
  return !probe.error && probe.status === 0
}

const arg = process.argv[2]
if (arg !== undefined && arg !== 'dev') {
  console.log('用法: node scripts/launch.mjs [dev]')
  console.log('  (无参数)  启动打包版 dist-winui/NovelAgent.WinUI.exe,不存在时回退到开发模式')
  console.log('  dev       跳过打包版,直接进入开发模式(Vite 热更新 + WinUI 宿主)')
  process.exit(1)
}

// Node 20.18+ 是 README 声明的下限(sidecar 与 run-winui-dev 依赖的运行时)
const nodeMajor = Number(process.versions.node.split('.')[0])
if (nodeMajor < 20) fail(`Node.js 版本过低(当前 ${process.versions.node}),需要 20.18+。`)

// 打包版路径:与资源管理器双击等价,工作目录取 exe 所在目录,启动后本进程立即退出。
if (!arg && existsSync(PACKAGED_EXE)) {
  console.log('[启动] 正在启动打包版 dist-winui/NovelAgent.WinUI.exe ...')
  const child = spawn(PACKAGED_EXE, [], {
    cwd: resolve(PACKAGED_EXE, '..'),
    detached: true,
    stdio: 'ignore'
  })
  child.on('error', (err) => fail(`打包版启动失败: ${err.message}`))
  child.unref()
} else {
  // —— 开发模式 ——
  if (!hasCommand(isWin ? 'dotnet.exe' : 'dotnet')) {
    fail('未检测到 .NET SDK(WinUI 宿主需要 .NET 8+),请先安装: https://dotnet.microsoft.com/download')
  }
  if (!hasCommand(isWin ? 'pnpm.cmd' : 'pnpm')) {
    fail('未检测到 pnpm,请先执行 corepack enable 或 npm install -g pnpm')
  }

  if (!existsSync(resolve(PROJECT_ROOT, 'node_modules'))) {
    console.log('[启动] 首次启动,正在安装依赖 (pnpm install) ...')
    const install = spawnSync(isWin ? 'pnpm.cmd' : 'pnpm', ['install'], { stdio: 'inherit', shell: isWin })
    if (install.status !== 0) fail('依赖安装失败,请检查上方输出。')
  }

  console.log('[启动] 进入开发模式(Vite 热更新 + WinUI 宿主),dev 含义以 package.json 为准 ...')
  const dev = spawn(isWin ? 'pnpm.cmd' : 'pnpm', ['dev'], { cwd: PROJECT_ROOT, stdio: 'inherit', shell: isWin })
  dev.on('exit', (code) => process.exit(code ?? 1))
  dev.on('error', (err) => fail(`开发模式启动失败: ${err.message}`))
}
