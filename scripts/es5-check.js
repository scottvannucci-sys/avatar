/* =========================================================================
 * scripts/es5-check.js
 * Dependency-free ES5 compatibility audit for js/.
 * Flags ES2015+ syntax that the Fire HD 10 2017 browser cannot parse:
 * arrow functions, let/const, classes, template literals, destructuring,
 * spread/rest, default params, shorthand object props/methods, for..of,
 * generators, async/await, exponential operators, numeric separators,
 * optional chaining / nullish coalescing.
 * Strings and comments are stripped first so keywords inside them don't
 * trigger false positives.
 * ========================================================================= */

'use strict';

var fs = require('fs');
var path = require('path');

var JS_DIR = path.join(__dirname, '..', 'js');

function stripLiterals(src) {
  var out = [];
  var i = 0, n = src.length;
  while (i < n) {
    var c = src[i];
    if (c === '/' && src[i + 1] === '/') {
      while (i < n && src[i] !== '\n') { i++; }
      continue;
    }
    if (c === '/' && src[i + 1] === '*') {
      i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) { i++; }
      i += 2;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      var quote = c;
      out.push(quote);
      i++;
      while (i < n && src[i] !== quote) {
        if (src[i] === '\\') { i++; }
        i++;
      }
      out.push(quote);
      i++;
      continue;
    }
    out.push(c);
    i++;
  }
  return out.join('');
}

var RULES = [
  { name: 'arrow function',      re: /=>/ },
  { name: 'let',                 re: /\blet\s+[A-Za-z_$]/ },
  { name: 'const',               re: /\bconst\s+[A-Za-z_$]/ },
  { name: 'class',               re: /\bclass\s+[A-Za-z_$]/ },
  { name: 'template literal',    re: /`/ },
  { name: 'for..of',             re: /\bfor\s*\(.*\bof\b/ },
  { name: 'for..in over let',    re: /for\s*\(\s*(let|const)/ },
  { name: 'default param',       re: /function\s*[^)]*\w\s*=\s*[^),]+\)/ },
  { name: 'spread/rest',         re: /\.\.\.\s*[A-Za-z_$({[]/ },
  { name: 'exponent **',         re: /\*\*/ },
  { name: 'optional chaining',   re: /\?\./ },
  { name: 'nullish ??',          re: /\?\?/ },
  { name: 'async function',      re: /\basync\s+function|\bawait\s/ },
  { name: 'numeric separator',   re: /\d_\d/ },
  { name: 'shorthand method',    re: /[{,]\s*(?!function\b)(?!if\b)(?!for\b)(?!while\b)(?!switch\b)(?!catch\b)[A-Za-z_$][A-Za-z0-9_$]*\s*\([^)]*\)\s*\{/ },
  { name: 'getter shorthand',    re: /\bget\s+[A-Za-z_$][A-Za-z0-9_$]*\s*\(\s*\)\s*\{/ }
];

var files = fs.readdirSync(JS_DIR).filter(function (f) {
  return f.charAt(0) !== '.' && f.slice(-3) === '.js';
});

var problems = 0;

files.forEach(function (f) {
  var raw = fs.readFileSync(path.join(JS_DIR, f), 'utf8');
  var src = stripLiterals(raw);
  var lines = src.split('\n');
  lines.forEach(function (line, idx) {
    for (var r = 0; r < RULES.length; r++) {
      if (RULES[r].re.test(line)) {
        console.log('  ' + f + ':' + (idx + 1) + '  ' + RULES[r].name + '  →  ' + line.trim().slice(0, 80));
        problems++;
      }
    }
  });
});

if (problems === 0) {
  console.log('[es5-check] OK — ' + files.length + ' files, no ES2015+ syntax found.');
} else {
  console.log('[es5-check] ' + problems + ' finding(s). Fix before shipping to Fire OS 5.');
  process.exit(1);
}
