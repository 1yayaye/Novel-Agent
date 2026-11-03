import { spawnSync } from 'node:child_process'
import { cp, mkdir, writeFile } from 'node:fs/promises'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { build } from 'esbuild'

const PROJECT_ROOT = resolve(import.meta.dirname, '..')
const isWin = process.platform === 'win32'

// 原生模块外部化：打包产物只含业务代码，原生 .node 文件由 package-winui.mjs 复制真实目录。
// zod 会被打进产物，打包目录无需携带它。
const EXTERNAL = ['better-sqlite3', 'sqlite-vec', '@primno/dpapi']

// 服务层沿用 Vite 的 `?raw` 约定内联 SQL 迁移脚本；esbuild 会剥掉 query 后缀，
// 此插件把 .sql 文件当作字符串常量内联（等价于 Vite 的 ?raw）。
const sqlRawPlugin = {
  name: 'sql-raw',
  setup(build) {
    build.onLoad({ filter: /\.sql$/ }, async (args) => {
      const contents = await readFile(args.path, 'utf8')
      return { contents: `export default ${JSON.stringify(contents)}`, loader: 'js' }
    })
  }
}

const ESBUILD_OPTIONS = {
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'cjs',
  minify: true,
  external: EXTERNAL,
  plugins: [sqlRawPlugin]
}

function runStep(name, command, args) {
  console.log(`\n[build] ${name}`)
  const result = spawnSync(command, args, {
    cwd: PROJECT_ROOT,
    stdio: 'inherit',
    shell: isWin
  })
  if (result.status !== 0) {
    console.error(`[build] ${name} failed with exit code ${result.status}`)
    process.exit(result.status ?? 1)
  }
}

runStep('renderer (vite)', 'vite', ['build'])

console.log('\n[build] sidecar (esbuild)')
await build({
  entryPoints: [resolve(PROJECT_ROOT, 'src/main/sidecar-entry.ts')],
  outfile: resolve(PROJECT_ROOT, 'out/main/sidecar.cjs'),
  ...ESBUILD_OPTIONS
})

console.log('[build] native probe (esbuild)')
await build({
  entryPoints: [resolve(PROJECT_ROOT, 'src/main/probe-entry.ts')],
  outfile: resolve(PROJECT_ROOT, 'out/main/probe.cjs'),
  ...ESBUILD_OPTIONS
})

await mkdir(resolve(PROJECT_ROOT, 'out/main'), { recursive: true })
await cp(resolve(PROJECT_ROOT, 'src/worker/index.cjs'), resolve(PROJECT_ROOT, 'out/main/worker.cjs'))

console.log('\n[build] tavern shim (esbuild)')
await build({
  entryPoints: [resolve(PROJECT_ROOT, 'src/shim/main.ts')],
  outfile: resolve(PROJECT_ROOT, 'out/shim/shim.js'),
  bundle: true,
  platform: 'browser',
  target: 'es2022',
  format: 'iife',
  minify: true
})
await buildShimModuleFiles()
await cp(resolve(PROJECT_ROOT, 'src/shim/index.html'), resolve(PROJECT_ROOT, 'out/shim/index.html'))

console.log('\n[build] done: out/renderer + out/main/{sidecar.cjs,probe.cjs,worker.cjs} + out/shim')

// module_imported 通道的静态模块文件：远程注入脚本生成 <script type="module"> 从
// ./scripts/openai.js 等相对路径 import（inject.js:3250-3277），这些路径必须真实存在。
// 语义导出面由内核在页面全局 __novelAgentTavernShim 上发布（见 src/shim/main.ts）。
function buildShimModuleFiles() {
  const files = {
    'scripts/openai.js': ['promptManager', 'Message', 'MessageCollection', 'sendOpenAIRequest'],
    'script.js': ['streamingProcessor', 'displayVersion'],
    'scripts/preset-manager.js': ['getPresetManager'],
    'scripts/utils.js': ['equalsIgnoreCaseAndAccents', 'getSanitizedFilename']
  }
  return mkdir(resolve(PROJECT_ROOT, 'out/shim/scripts'), { recursive: true }).then(async () => {
    for (const [file, exports] of Object.entries(files)) {
      const body = exports.map((name) => `export const ${name} = kernel.${name};`).join('\n')
      await writeFile(
        resolve(PROJECT_ROOT, 'out/shim', file),
        `const kernel = globalThis.__novelAgentTavernShim;\nif (!kernel) throw new Error('酒馆兼容层内核未初始化');\n${body}\n`
      )
    }
  })
}
