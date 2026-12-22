#!/usr/bin/env node
'use strict';
// Genera workflows/*.json a partir de scripts/workflow-defs/*.js
//   node scripts/build-workflows.js
const fs = require('fs');
const path = require('path');

const defsDir = path.join(__dirname, 'workflow-defs');
const outDir = path.join(__dirname, '..', 'workflows');
fs.mkdirSync(outDir, { recursive: true });

for (const f of fs.readdirSync(defsDir).filter((x) => x.endsWith('.js')).sort()) {
  const wf = require(path.join(defsDir, f));
  const out = path.join(outDir, f.replace(/\.js$/, '.json'));
  fs.writeFileSync(out, JSON.stringify(wf.toJSON(), null, 2) + '\n');
  console.log(`✔ ${path.relative(process.cwd(), out)}  (${wf.nodes.length} nodos)`);
}
