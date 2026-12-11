import { execFileSync } from 'node:child_process'
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, posix, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)

function collectJsFiles(rootDir, curDir, out) {
  for (const ent of readdirSync(curDir, { withFileTypes: true })) {
    const abs = join(curDir, ent.name)
    if (ent.isDirectory()) {
      collectJsFiles(rootDir, abs, out)
    } else if (ent.isFile() && ent.name.endsWith('.js')) {
      const rel = `./${relative(rootDir, abs).replaceAll('\\', '/')}`
      out.push({ rel, abs })
    }
  }
}

function stripSourceMapComment(text) {
  return text.replace(/^\/\/# sourceMappingURL=.*$/gm, '')
}

export function buildClientBundle(options = {}) {
  const pkgDir = options.pkgDir
    ? resolve(options.pkgDir)
    : resolve(dirname(fileURLToPath(import.meta.url)), '..')
  const buildDir = join(pkgDir, '.build-client')
  const outFile = join(pkgDir, 'dist', 'client', 'client.js')
  const manifest = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8'))
  const tscBin = join(pkgDir, 'node_modules', 'typescript', 'bin', 'tsc')

  rmSync(buildDir, { recursive: true, force: true })
  try {
    execFileSync(process.execPath, [tscBin, '-p', 'tsconfig.client.json'], {
      cwd: pkgDir,
      encoding: 'utf8',
    })

    const files = []
    collectJsFiles(buildDir, buildDir, files)
    files.sort((a, b) => a.rel.localeCompare(b.rel))

    const moduleEntries = files.map((f) => {
      const body = readFileSync(f.abs, 'utf8')
      return `  ${JSON.stringify(f.rel)}: function(module, exports, require) {\n${body}\n  }`
    })

    const xtermPkgPath = require.resolve('@xterm/xterm/package.json', { paths: [pkgDir] })
    const xtermDir = dirname(xtermPkgPath)
    const xtermJs = stripSourceMapComment(readFileSync(join(xtermDir, 'lib', 'xterm.js'), 'utf8'))
    const xtermCss = readFileSync(join(xtermDir, 'css', 'xterm.css'), 'utf8')
    const fitPkgPath = require.resolve('@xterm/addon-fit/package.json', { paths: [pkgDir] })
    const fitDir = dirname(fitPkgPath)
    const fitJs = stripSourceMapComment(readFileSync(join(fitDir, 'lib', 'addon-fit.js'), 'utf8'))

    moduleEntries.push(
      `  "@xterm/xterm": function(module, exports, require) {\n${xtermJs}\n  }`,
      `  "@xterm/addon-fit": function(module, exports, require) {\n${fitJs}\n  }`,
      `  "@xterm/xterm/css": function(module) {\n    module.exports = ${JSON.stringify(xtermCss)};\n  }`,
    )

    const bundle = `window.__ModuleLoader__.load({id:${JSON.stringify(manifest.name)},factory:function(hostRequire){
var __modules = {
${moduleEntries.join(',\n')}
};
var __cache = Object.create(null);
function __dirOf(id) {
  var idx = id.lastIndexOf('/');
  return idx <= 0 ? '.' : id.slice(0, idx);
}
function __normalize(p) {
  var parts = p.split('/');
  var stack = [];
  for (var i = 0; i < parts.length; i += 1) {
    var seg = parts[i];
    if (!seg || seg === '.') continue;
    if (seg === '..') { if (stack.length > 0) stack.pop(); }
    else stack.push(seg);
  }
  return './' + stack.join('/');
}
function __resolveRel(fromId, spec) {
  var base = __normalize(__dirOf(fromId) + '/' + spec);
  if (__modules[base]) return base;
  if (__modules[base + '.js']) return base + '.js';
  if (base.endsWith('.ts')) {
    var asJs = base.slice(0, -3) + '.js';
    if (__modules[asJs]) return asJs;
  }
  return base;
}
function __makeRequire(fromId) {
  return function(spec) {
    var isRelative = typeof spec === 'string' && (spec.indexOf('./') === 0 || spec.indexOf('../') === 0);
    var target = isRelative ? __resolveRel(fromId, spec) : spec;
    if (isRelative || Object.hasOwn(__modules, target)) {
      if (__cache[target]) return __cache[target].exports;
      var fn = __modules[target];
      if (!fn) throw new Error(${JSON.stringify(manifest.name + '-client')} + ': missing module ' + target);
      var mod = { exports: {} };
      __cache[target] = mod;
      fn(mod, mod.exports, __makeRequire(target));
      return mod.exports;
    }
    return hostRequire(spec);
  };
}
return __makeRequire('./')('./client/index.js');
}});
`

    mkdirSync(dirname(outFile), { recursive: true })
    writeFileSync(outFile, bundle, 'utf8')
    return { outFile, moduleCount: files.length, byteLength: Buffer.byteLength(bundle, 'utf8') }
  } finally {
    rmSync(buildDir, { recursive: true, force: true })
  }
}

const isCli =
  process.argv[1] &&
  posix.basename(process.argv[1].replaceAll('\\', '/')) === 'build-client.mjs'
if (isCli) {
  const res = buildClientBundle()
  console.log(JSON.stringify(res, null, 2))
}
