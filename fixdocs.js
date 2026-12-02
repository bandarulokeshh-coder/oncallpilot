const fs = require('fs');
let out = fs.readFileSync('index.js', 'utf8').split('\n').map(line => {
  const m = line.match(/^(\s+\* )(?!@)(.+)$/);
  if (!m || line.trim() === '*/' ) return line;
  const fixed = m[2].replace(/\. ([A-Z])([a-z])/g, (_, a, b) => '; ' + a.toLowerCase() + b);
  return m[1] + fixed;
}).join('\n');
fs.writeFileSync('index.js', out);
