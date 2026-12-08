// Build the DSH Web client bundle: CJS inside the __ModuleLoader__ factory.
// DSH serves lib/client.js as a classic script and the browser's module loader
// expects exactly this wrapper; raw ESM would not register.
import { build } from 'esbuild'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '..')
const pkg = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'))

const result = await build({
  entryPoints: [path.join(root, 'src/client.js')],
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'browser',
  target: 'es2022',
  external: ['react', 'react/jsx-runtime'],
  legalComments: 'none',
  sourcemap: false,
  logLevel: 'warning',
})

const body = result.outputFiles[0].text
const wrapped = `window.__ModuleLoader__.load({
\tid: ${JSON.stringify(pkg.name)},
\tfactory: (require) => {
\t\tvar module = { exports: {} };
\t\tvar exports = module.exports;
${body}
\t\treturn module.exports;
\t}
});
`
await fs.mkdir(path.join(root, 'lib'), { recursive: true })
await fs.writeFile(path.join(root, 'lib/client.js'), wrapped)
console.log('built', path.join(root, 'lib/client.js'), wrapped.length, 'bytes')
