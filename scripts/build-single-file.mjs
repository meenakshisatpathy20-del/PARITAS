// Packs index.html + styles.css + all JS modules into ONE self-contained HTML file: dist/paritas.html
// (for hosts like Santai that take a single page). No dependencies.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';

const root = resolve(dirname(new URL(import.meta.url).pathname), '..');
const order = ['src/engine/csv.js', 'src/engine/normalize.js', 'src/engine/detect.js', 'src/engine/trace.js', 'src/engine/lab.js', 'src/engine/resolve.js', 'src/engine/sign.js', 'src/engine/index.js', 'src/engine/live.js', 'src/engine/bench.js', 'src/app.js'];
const varOf = (p) => '__m_' + p.replace(/^src\//, '').replace(/\.js$/, '').replace(/[^a-z0-9]/gi, '_');

let js = '';
for (const file of order) {
  let code = readFileSync(join(root, file), 'utf8');
  const exported = new Set();
  code = code.replace(/^import\s*\{([^}]*)\}\s*from\s*'([^']+)';\s*$/gm, (_, names, from) => {
    const target = join(dirname(file), from).replace(/\\/g, '/');
    return `const {${names}} = ${varOf(target)};`;
  });
  code = code.replace(/^export\s*\{([^}]*)\};?\s*$/gm, (_, names) => { names.split(',').map((n) => n.trim()).filter(Boolean).forEach((n) => exported.add(n)); return ''; });
  code = code.replace(/^export\s+(function|const|let|class)\s+([A-Za-z0-9_$]+)/gm, (_, kind, name) => { exported.add(name); return `${kind} ${name}`; });
  js += `const ${varOf(file)} = (() => {\n${code}\nreturn { ${[...exported].join(', ')} };\n})();\n`;
}

let html = readFileSync(join(root, 'index.html'), 'utf8');
const css = readFileSync(join(root, 'styles.css'), 'utf8');
html = html.replace('<link rel="stylesheet" href="styles.css">', () => `<style>\n${css}\n</style>`);
html = html.replace('<script type="module" src="src/app.js"></script>', () => `<script>\n"use strict";\n${js.replace(/<\/script/gi, '<\\/script')}\n</script>`);
mkdirSync(join(root, 'dist'), { recursive: true });
writeFileSync(join(root, 'dist/paritas.html'), html);
console.log(`dist/paritas.html written (${(html.length / 1024).toFixed(1)} KB)`);
