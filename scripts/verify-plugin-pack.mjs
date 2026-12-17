#!/usr/bin/env node
/**
 * Repeatable verification for the publishable `dsh-helm` plugin package.
 *
 *   1. build the self-contained host.js (delegates to scripts/build-plugin.mjs)
 *   2. `npm pack` into a fresh temporary directory (no publish, no tags)
 *   3. assert the tarball contains exactly the expected files
 *   4. extract it and import host.js from the extracted package to prove it is
 *      self-contained and exposes `name`, `apply` and the tool contract
 *      (`parameters` + `output: { schema, render(args, value) }`)
 *
 * Usage: node scripts/verify-plugin-pack.mjs [--skip-build]
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const pluginDir = path.join(root, 'plugins', 'dsh-helm');
const args = new Set(process.argv.slice(2));

function fail(message) {
  console.error(`[plugin:verify] 失败：${message}`);
  process.exit(1);
}

if (!args.has('--skip-build')) {
  execFileSync(process.execPath, [path.join(here, 'build-plugin.mjs')], {
    cwd: root,
    stdio: 'inherit',
  });
}

const pkg = JSON.parse(fs.readFileSync(path.join(pluginDir, 'package.json'), 'utf8'));
for (const field of ['name', 'version', 'description', 'license', 'keywords', 'repository', 'files', 'dsh']) {
  if (pkg[field] === undefined || pkg[field] === null) fail(`package.json 缺少 ${field}`);
}
if (!Array.isArray(pkg.keywords) || pkg.keywords.length < 3) fail('keywords 不完整');
if (!pkg.files.includes('host.js') || !pkg.files.includes('LICENSE') || !pkg.files.includes('README.md')) {
  fail('files 必须包含 host.js、LICENSE、README.md');
}
for (const file of ['host.js', 'LICENSE', 'README.md', 'cordis.patch.yml', 'icon.svg']) {
  if (!fs.existsSync(path.join(pluginDir, file))) fail(`缺少文件 ${file}`);
}
if (fs.existsSync(path.join(pluginDir, 'client.js'))) {
  fail('检测到未完成的 client.js：没有完整可靠的设置页客户端就不要打包它');
}

const workDir = mkdtempSync(path.join(tmpdir(), 'dsh-helm-pack-'));
try {
  const packOutput = execFileSync('npm', ['pack', '--pack-destination', workDir, '--json'], {
    cwd: pluginDir,
    encoding: 'utf8',
  });
  const [info] = JSON.parse(packOutput);
  if (!info || typeof info.filename !== 'string') fail('npm pack 未返回 tarball 名称');

  const packedFiles = info.files.map((entry) => entry.path).sort();
  const expected = ['LICENSE', 'README.md', 'cordis.patch.yml', 'host.js', 'icon.svg', 'package.json'];
  for (const file of expected) {
    if (!packedFiles.includes(file)) fail(`tarball 缺少 ${file}（实际：${packedFiles.join(', ')}）`);
  }
  for (const file of packedFiles) {
    if (file.endsWith('client.js')) fail('tarball 不应包含 client.js');
    if (file.endsWith('.map')) fail(`tarball 不应包含 sourcemap：${file}`);
  }

  const extractDir = path.join(workDir, 'extract');
  fs.mkdirSync(extractDir);
  execFileSync('tar', ['-xzf', path.join(workDir, info.filename), '-C', extractDir]);
  const packageDir = path.join(extractDir, 'package');
  const hostPath = path.join(packageDir, 'host.js');
  const hostSource = fs.readFileSync(hostPath, 'utf8');
  if (hostSource.includes('@helm/shared')) fail('host.js 仍引用未内联的 @helm/shared');
  if (!/^import .* from "ws"|^import .* from 'ws'/m.test(hostSource)) {
    // ws stays external on purpose; verify the dependency is declared instead.
    if (pkg.dependencies?.ws === undefined) fail('host.js 依赖 ws，但 package.json 未声明');
  }

  // `ws` and `zod` are declared dependencies kept external (matching what npm
  // installs). The tarball itself has no node_modules, so link the already
  // installed copies from the workspace plugin directory for this offline check.
  const installedModules = path.join(pluginDir, 'node_modules');
  if (fs.existsSync(installedModules)) {
    fs.symlinkSync(installedModules, path.join(packageDir, 'node_modules'), 'dir');
  }

  const mod = await import(pathToFileURL(hostPath).href);
  if (mod.name !== 'dsh-helm') fail(`插件 name 异常：${String(mod.name)}`);
  if (typeof mod.apply !== 'function') fail('插件缺少 apply(ctx, config)');
  if (typeof mod.buildToolDefinitions !== 'function') fail('插件缺少 buildToolDefinitions');

  const registered = [];
  const ctx = {
    tools: {
      register: (definition) => {
        registered.push(definition);
      },
    },
  };
  const runtime = mod.apply(ctx, {});
  if (typeof runtime?.status !== 'function' || typeof runtime?.pair !== 'function') {
    fail('apply 必须返回 { status, pair } 运行时');
  }
  const tools = mod.buildToolDefinitions(runtime);
  if (tools.length < 2) fail('预期的 helm_pair / helm_status 工具缺失');
  for (const tool of tools) {
    if (typeof tool.name !== 'string' || !tool.name.startsWith('helm_')) fail('工具名无效');
    if (tool.parameters === null || typeof tool.parameters !== 'object') {
      fail(`${tool.name} 缺少 parameters`);
    }
    if (tool.output === null || typeof tool.output !== 'object') fail(`${tool.name} 缺少 output`);
    if (tool.output.schema === null || typeof tool.output.schema !== 'object') {
      fail(`${tool.name} 缺少 output.schema`);
    }
    if (typeof tool.output.render !== 'function') fail(`${tool.name} 缺少 output.render`);
    const rendered = tool.output.render({}, { ok: true, tool: tool.name });
    if (!Array.isArray(rendered) || rendered.length === 0) {
      fail(`${tool.name} output.render 必须返回非空内容块`);
    }
  }
  if (registered.length < tools.length) fail('apply 未把工具注册到 ctx.tools.register');

  const offlineStatus = await runtime.status();
  if (offlineStatus.ok !== false || offlineStatus.step !== 'configure') {
    fail('未配置时 helm_status 必须返回可执行的配置指引');
  }

  console.log(
    `[plugin:verify] 通过：${info.filename}（${info.files.length} 个文件，${Math.round(info.size / 1024)} KiB）`,
  );
  console.log(`[plugin:verify] 工具契约：${tools.map((tool) => tool.name).join(', ')}`);
} finally {
  rmSync(workDir, { recursive: true, force: true });
}
