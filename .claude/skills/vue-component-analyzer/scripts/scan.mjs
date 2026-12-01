#!/usr/bin/env node
// scan.mjs - static scan of Vue 3 single-file components for performance and code-reuse signals.
//
// Usage: node scan.mjs <dir-or-file>... [--json] [--top N] [--large-lines N]
//
// This is deliberately regex/tokenizer based (no Vue compiler, no dependencies) so it runs in any
// project with Node 18+. It finds *candidates*; the caller must read the flagged code and decide
// whether each one is a real problem. Findings carry file:line so that is cheap to do.

import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

// ---------- CLI ----------
const opts = { json: false, top: 12, largeLines: 400 }
const targets = []
const argv = process.argv.slice(2)
for (let i = 0; i < argv.length; i++) {
  const a = argv[i]
  if (a === '--json') opts.json = true
  else if (a === '--top') opts.top = Number(argv[++i])
  else if (a === '--large-lines') opts.largeLines = Number(argv[++i])
  else if (a === '-h' || a === '--help') usage()
  else targets.push(a)
}
if (!targets.length) usage()

function usage() {
  console.log('Usage: node scan.mjs <dir-or-file>... [--json] [--top N] [--large-lines N]')
  process.exit(0)
}

// ---------- file discovery ----------
const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', '.git', '.nuxt', '.output', 'coverage'])
function walk(p, out) {
  const st = fs.statSync(p)
  if (st.isFile()) { out.push(p); return }
  for (const name of fs.readdirSync(p)) {
    if (SKIP_DIRS.has(name)) continue
    walk(path.join(p, name), out)
  }
}
const allFiles = []
for (const t of targets) walk(t, allFiles)
const vueFiles = allFiles.filter(f => f.endsWith('.vue'))
const jsFiles = allFiles.filter(f => /\.(js|ts|mjs)$/.test(f))
const rel = f => path.relative(process.cwd(), f) || f

// ---------- small helpers ----------
const lineOf = (text, offset) => text.slice(0, offset).split('\n').length
const hash = s => crypto.createHash('sha1').update(s).digest('hex').slice(0, 10)
const stripComments = s => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
const norm = s => stripComments(s).replace(/\s+/g, ' ').trim()

// Top-level SFC blocks start at column 0, which lets us avoid parsing nested <template> tags.
function extractBlocks(src) {
  const blocks = { template: null, scripts: [], styles: [] }
  const tOpen = /^<template\b[^>]*>/m.exec(src)
  if (tOpen) {
    const start = tOpen.index + tOpen[0].length
    const ends = [...src.matchAll(/^<\/template>/gm)]
    const end = ends.length ? ends[ends.length - 1].index : src.length
    blocks.template = { text: src.slice(start, end), startLine: lineOf(src, start) }
  }
  for (const m of src.matchAll(/^<script\b([^>]*)>([\s\S]*?)^<\/script>/gm)) {
    const start = m.index + m[0].indexOf('>') + 1
    blocks.scripts.push({ attrs: m[1], text: m[2], startLine: lineOf(src, start) })
  }
  for (const m of src.matchAll(/^<style\b([^>]*)>([\s\S]*?)^<\/style>/gm)) {
    const start = m.index + m[0].indexOf('>') + 1
    blocks.styles.push({ attrs: m[1], text: m[2], startLine: lineOf(src, start) })
  }
  return blocks
}

// Finds the matching "}" for the "{" at openIdx, skipping strings and template literals so braces
// inside them do not throw the depth count off.
function matchBrace(text, openIdx) {
  let depth = 0
  for (let i = openIdx; i < text.length; i++) {
    const c = text[i]
    if (c === '"' || c === "'" || c === '`') {
      for (i++; i < text.length && text[i] !== c; i++) if (text[i] === '\\') i++
    } else if (c === '/' && text[i + 1] === '/') {
      i = text.indexOf('\n', i); if (i === -1) return text.length
    } else if (c === '/' && text[i + 1] === '*') {
      i = text.indexOf('*/', i); if (i === -1) return text.length
    } else if (c === '{') depth++
    else if (c === '}' && --depth === 0) return i
  }
  return text.length
}

// ---------- template walking ----------
const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr'])

function parseAttrs(raw) {
  const attrs = []
  const re = /([:@#\w.\-\[\]]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'))?/g
  for (const m of raw.matchAll(re)) attrs.push({ name: m[1], value: m[2] ?? m[3] ?? null })
  return attrs
}

// Walks tags in order while tracking whether we are inside a v-for, because the same expression is
// cheap outside a loop and expensive inside one.
function walkTemplate(tpl, onTag, onText) {
  const stack = []
  let i = 0
  while (i < tpl.length) {
    const lt = tpl.indexOf('<', i)
    if (lt === -1) { onText(tpl.slice(i), i, stack); break }
    if (lt > i) onText(tpl.slice(i, lt), i, stack)
    if (tpl.startsWith('<!--', lt)) {
      const e = tpl.indexOf('-->', lt + 4)
      i = e === -1 ? tpl.length : e + 3
      continue
    }
    if (tpl[lt + 1] === '/') {
      const e = tpl.indexOf('>', lt)
      const name = tpl.slice(lt + 2, e).trim()
      for (let k = stack.length - 1; k >= 0; k--) if (stack[k].name === name) { stack.length = k; break }
      i = e + 1
      continue
    }
    const m = /^<([A-Za-z][\w:.\-]*)/.exec(tpl.slice(lt, lt + 80))
    if (!m) { i = lt + 1; continue }
    // Scan to the closing ">" while ignoring any ">" inside quoted attribute values (e.g. "a > b").
    let j = lt + m[0].length, q = null
    for (; j < tpl.length; j++) {
      const c = tpl[j]
      if (q) { if (c === q) q = null } else if (c === '"' || c === "'") q = c
      else if (c === '>') break
    }
    const raw = tpl.slice(lt + m[0].length, j)
    const attrs = parseAttrs(raw)
    const selfClose = raw.trimEnd().endsWith('/')
    const hasVFor = attrs.some(a => a.name === 'v-for')
    onTag({ name: m[1], attrs, offset: lt, hasVFor, inVFor: hasVFor || stack.some(s => s.vfor) })
    if (!selfClose && !VOID.has(m[1].toLowerCase())) stack.push({ name: m[1], vfor: hasVFor })
    i = j + 1
  }
}

// ---------- per-file analysis ----------
const components = []
const fnGroups = new Map()      // normalized body hash -> occurrences (duplicate function bodies)
const fnByName = new Map()      // function name -> occurrences (same name, maybe different body)
const styleGroups = new Map()   // normalized declaration set -> occurrences
const classSets = []            // for template-structure similarity

for (const file of vueFiles) {
  const src = fs.readFileSync(file, 'utf8')
  const blocks = extractBlocks(src)
  const script = blocks.scripts.map(s => s.text).join('\n')
  const lines = src.split('\n').length
  const findings = []
  const add = (rule, severity, line, message) => findings.push({ rule, severity, line, message })

  // --- API style ---
  const hasScriptSetup = blocks.scripts.some(s => /\bsetup\b/.test(s.attrs))
  const apiStyle = hasScriptSetup ? 'script-setup'
    : /\bsetup\s*\(/.test(script) ? 'setup-function'
    : /\b(data|methods)\s*[(:]/.test(script) ? 'options' : blocks.scripts.length ? 'script-other' : 'no-script'

  // --- script facts ---
  const scriptLine = off => (blocks.scripts[0]?.startLine ?? 1) + lineOf(script, off) - 1
  const refDecls = [...script.matchAll(/\b(?:const|let)\s+(\w+)\s*=\s*(?:ref|reactive|shallowRef)\(/g)].map(m => ({ name: m[1], line: scriptLine(m.index) }))
  const refNames = refDecls.map(r => r.name)
  const computedCount = (script.match(/\bcomputed\(/g) || []).length
  const watchCount = (script.match(/\bwatch(?:Effect)?\(/g) || []).length
  const composables = [...script.matchAll(/from\s+['"][^'"]*composables\/(\w+)['"]/g)].map(m => m[1])

  // Functions declared in the script. Used both to spot template calls and to find cross-file copies.
  const fns = []
  for (const m of script.matchAll(/\b(?:const|let)\s+(\w+)\s*=\s*(?:async\s*)?(\([^()]*\)|[A-Za-z_$][\w$]*)\s*=>\s*/g)) {
    const bodyStart = m.index + m[0].length
    let body
    if (script[bodyStart] === '{') body = script.slice(bodyStart, matchBrace(script, bodyStart) + 1)
    else { // expression-bodied arrow: take the rest of the statement (to the first newline at depth 0)
      let d = 0, k = bodyStart
      for (; k < script.length; k++) {
        const c = script[k]
        if ('([{'.includes(c)) d++
        else if (')]}'.includes(c)) d--
        else if (c === '\n' && d <= 0) break
      }
      body = script.slice(bodyStart, k)
    }
    fns.push({ name: m[1], params: m[2], body, line: scriptLine(m.index) })
  }
  for (const m of script.matchAll(/\b(?:async\s+)?function\s+(\w+)\s*\(([^)]*)\)\s*\{/g)) {
    const open = m.index + m[0].length - 1
    fns.push({ name: m[1], params: m[2], body: script.slice(open, matchBrace(script, open) + 1), line: scriptLine(m.index) })
  }
  for (const f of fns) {
    const body = norm(f.body)
    if (body.length >= 80) {
      const k = hash(body)
      if (!fnGroups.has(k)) fnGroups.set(k, { name: f.name, size: body.length, where: [] })
      fnGroups.get(k).where.push({ file: rel(file), line: f.line, name: f.name })
    }
    if (!fnByName.has(f.name)) fnByName.set(f.name, [])
    fnByName.get(f.name).push({ file: rel(file), line: f.line, size: body.length, h: hash(body) })
  }
  const fnNames = new Set(fns.map(f => f.name))

  // --- template checks ---
  const tplStart = blocks.template?.startLine ?? 1
  const tplLine = off => tplStart + lineOf(blocks.template.text, off) - 1
  const calls = new Map() // fn name -> {count, inLoop, firstLine}
  const classes = new Set()

  const checkExpr = (expr, line, inVFor) => {
    for (const name of fnNames) {
      if (new RegExp(`(?<![\\w.$])${name}\\s*\\(`).test(expr)) {
        const c = calls.get(name) || { count: 0, inLoop: 0, firstLine: line }
        c.count++; if (inVFor) c.inLoop++
        calls.set(name, c)
      }
    }
    const op = /\.(filter|reduce|sort|map|find|some|every)\s*\(/.exec(expr)
    if (op) {
      add('inline-collection-op', inVFor ? 'medium' : 'low', line,
        `.${op[1]}() runs inside a template expression${inVFor ? ' within a v-for' : ''} and re-runs on every render; move it to a computed.`)
    }
  }

  if (blocks.template) {
    walkTemplate(blocks.template.text, tag => {
      const line = tplLine(tag.offset)
      const vfor = tag.attrs.find(a => a.name === 'v-for')
      if (vfor) {
        const m = /^\s*\(?\s*(\w+)\s*(?:,\s*(\w+))?\s*\)?\s+(?:in|of)\s+([\s\S]+)$/.exec(vfor.value || '')
        const idxVar = m?.[2]
        const key = tag.attrs.find(a => a.name === ':key' || a.name === 'v-bind:key')
        if (tag.attrs.some(a => a.name === 'v-if')) {
          add('v-for-with-v-if', 'high', line, 'v-for and v-if on the same element: in Vue 3 v-if runs first and cannot see the loop variable. Filter in a computed instead.')
        }
        if (key && (key.value?.trim() === idxVar || /^\$?index$/.test(key.value?.trim() || ''))) {
          add('index-key', 'medium', line, `:key="${key.value}" uses the loop index; if the list is reordered, filtered or edited, Vue reuses the wrong DOM nodes. Use a stable id.`)
        } else if (!key && tag.name !== 'template') {
          add('missing-key', 'medium', line, 'v-for without :key.')
        }
        if (m) checkExpr(m[3], line, false)
      }
      for (const a of tag.attrs) {
        if (a.name === 'class' && a.value) a.value.split(/\s+/).filter(Boolean).forEach(c => classes.add(c))
        const dynamic = a.name.startsWith(':') || a.name.startsWith('v-bind') || ['v-if', 'v-else-if', 'v-show', 'v-text', 'v-html'].includes(a.name)
        if (dynamic && a.value) checkExpr(a.value, line, tag.inVFor)
      }
    }, (text, off, stack) => {
      const inVFor = stack.some(s => s.vfor)
      for (const m of text.matchAll(/\{\{([\s\S]*?)\}\}/g)) checkExpr(m[1], tplLine(off + m.index), inVFor)
    })
  }
  for (const [name, c] of calls) {
    add('template-call', c.inLoop ? 'medium' : 'low', c.firstLine,
      `${name}() is called ${c.count}x in the template${c.inLoop ? ` (${c.inLoop} inside a v-for)` : ''}; it re-runs on every render. A computed (or a precomputed field on each item) is cached.`)
  }

  // --- script-level checks ---
  for (const m of script.matchAll(/deep:\s*true/g)) {
    add('deep-watch', 'medium', scriptLine(m.index), 'deep: true traverses the whole object on every change; watch a specific field or a computed key instead.')
  }
  // An array ref that is only ever replaced wholesale (x.value = newArray) gains nothing from deep
  // reactivity; shallowRef avoids wrapping every element in a proxy. Only worth acting on for big lists.
  for (const { name: n, line } of refDecls) {
    if (new RegExp(`\\b${n}\\s*=\\s*ref\\(\\[\\]\\)`).test(script) && new RegExp(`\\b${n}\\.value\\s*=`).test(script)) {
      add('shallowref-candidate', 'low', line, `${n} holds an array that is replaced wholesale; shallowRef skips deep proxying of every element (matters only for large lists).`)
    }
  }
  if (lines >= opts.largeLines) {
    add('large-component', lines >= opts.largeLines * 2 ? 'high' : 'medium', 1,
      `${lines} lines (template ${blocks.template ? blocks.template.text.split('\n').length : 0}, script ${script.split('\n').length}, style ${blocks.styles.reduce((n, s) => n + s.text.split('\n').length, 0)}); look for sub-components or composables to extract.`)
  }
  if (refNames.length >= 15) {
    add('many-state-vars', 'low', 0, `${refNames.length} reactive variables; group related state or move it into a composable.`)
  }

  // --- local copies of shared filter state, and the repeated fetch/try/finally pattern ---
  const localFilters = [...script.matchAll(/\bconst\s+(selected\w+)\s*=\s*ref\(\s*['"]all['"]\s*\)/g)].map(m => m[1])
  const fetchPatterns = (script.match(/loading\.value\s*=\s*true[\s\S]{0,900}?finally[\s\S]{0,120}?loading\.value\s*=\s*false/g) || []).length

  // --- style rules (for cross-file duplication) ---
  for (const st of blocks.styles) {
    const css = stripComments(st.text)
    for (const m of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      const selector = m[1].trim().replace(/\s+/g, ' ')
      if (/^(from|to|\d+%)/.test(selector)) continue
      const decls = m[2].split(';').map(d => d.trim().replace(/\s+/g, ' ')).filter(Boolean).sort()
      if (decls.length < 3) continue
      const k = hash(decls.join(';'))
      if (!styleGroups.has(k)) styleGroups.set(k, { decls: decls.length, sample: decls.slice(0, 3), where: [] })
      styleGroups.get(k).where.push({ file: rel(file), selector })
    }
  }

  classSets.push({ file: rel(file), classes })
  components.push({
    path: rel(file), lines, apiStyle,
    scoped: blocks.styles.some(s => /\bscoped\b/.test(s.attrs)),
    state: { refs: refNames.length, computed: computedCount, watchers: watchCount },
    composables, localFilters, fetchPatterns, findings,
  })
}

// ---------- cross-file analysis ----------
const crossFile = {}

crossFile.duplicateFunctions = [...fnGroups.values()]
  .filter(g => new Set(g.where.map(w => w.file)).size >= 2)
  .sort((a, b) => b.where.length * b.size - a.where.length * a.size)
  .map(g => ({ name: g.name, copies: g.where.length, chars: g.size, where: g.where }))

// Same name in several files but different bodies: usually a shared helper that drifted apart.
crossFile.sameNameFunctions = [...fnByName.entries()]
  // Ignore one-liners (close(), toggle()): their bodies differ trivially and are not worth sharing.
  .map(([name, occ]) => [name, occ.filter(o => o.size >= 40)])
  .filter(([, occ]) => new Set(occ.map(o => o.file)).size >= 2 && new Set(occ.map(o => o.h)).size > 1)
  .map(([name, occ]) => ({ name, files: occ.length, distinctBodies: new Set(occ.map(o => o.h)).size, where: occ.map(o => `${o.file}:${o.line}`) }))
  .sort((a, b) => b.files - a.files)

crossFile.duplicateStyleRules = [...styleGroups.values()]
  .filter(g => new Set(g.where.map(w => w.file)).size >= 2)
  .sort((a, b) => (b.where.length - 1) * b.decls - (a.where.length - 1) * a.decls)
  .map(g => ({ declarations: g.decls, sample: g.sample, copies: g.where.length, redundantLines: (g.where.length - 1) * g.decls, where: g.where }))

// Template similarity compares class-name sets (Jaccard). Components built from copy-pasted markup
// (typically modals and cards) share most of their class names even when their content differs.
crossFile.similarTemplates = []
for (let a = 0; a < classSets.length; a++) {
  for (let b = a + 1; b < classSets.length; b++) {
    const A = classSets[a].classes, B = classSets[b].classes
    if (A.size < 8 || B.size < 8) continue
    const shared = [...A].filter(c => B.has(c))
    const jaccard = shared.length / (A.size + B.size - shared.length)
    if (jaccard >= 0.5) {
      crossFile.similarTemplates.push({ a: classSets[a].file, b: classSets[b].file, similarity: Number(jaccard.toFixed(2)), sharedClasses: shared.slice(0, 10) })
    }
  }
}
crossFile.similarTemplates.sort((x, y) => y.similarity - x.similarity)

crossFile.fetchPatternFiles = components.filter(c => c.fetchPatterns > 0).map(c => ({ file: c.path, occurrences: c.fetchPatterns }))
crossFile.localFilterState = components.filter(c => c.localFilters.length).map(c => ({
  file: c.path, vars: c.localFilters, usesSharedFilters: c.composables.includes('useFilters'),
}))
crossFile.apiStyles = components.reduce((acc, c) => (acc[c.apiStyle] = (acc[c.apiStyle] || 0) + 1, acc), {})

// How widely each composable is actually used, to spot ones that are underused or dead.
crossFile.composableUsage = jsFiles
  .filter(f => f.split(path.sep).includes('composables'))
  .map(f => {
    const name = path.basename(f).replace(/\.\w+$/, '')
    return { composable: name, usedByComponents: components.filter(c => c.composables.includes(name)).length }
  })

// Routes imported statically are all in the initial bundle; lazy import() splits them per route.
crossFile.routes = []
for (const f of jsFiles) {
  const src = fs.readFileSync(f, 'utf8')
  if (!/createRouter\s*\(/.test(src)) continue
  const staticViews = [...src.matchAll(/import\s+(\w+)\s+from\s+['"]([^'"]+\.vue)['"]/g)]
    .filter(m => new RegExp(`component:\\s*${m[1]}\\b`).test(src)).map(m => m[2])
  const lazy = (src.match(/component:\s*\(\)\s*=>\s*import\(/g) || []).length
  crossFile.routes.push({ file: rel(f), staticallyImportedViews: staticViews, lazyRoutes: lazy })
}

// ---------- output ----------
const SEV = { high: 0, medium: 1, low: 2 }
const summary = { filesScanned: vueFiles.length, byRule: {}, bySeverity: { high: 0, medium: 0, low: 0 } }
for (const c of components) {
  c.findings.sort((a, b) => SEV[a.severity] - SEV[b.severity] || a.line - b.line)
  for (const f of c.findings) {
    summary.byRule[f.rule] = (summary.byRule[f.rule] || 0) + 1
    summary.bySeverity[f.severity]++
  }
}

if (opts.json) {
  console.log(JSON.stringify({ summary, components, crossFile }, null, 2))
  process.exit(0)
}

const out = []
const P = s => out.push(s)
const top = arr => arr.slice(0, opts.top)
P(`# Vue scan: ${vueFiles.length} components`)
P(`Findings: ${summary.bySeverity.high} high, ${summary.bySeverity.medium} medium, ${summary.bySeverity.low} low. API styles: ${JSON.stringify(crossFile.apiStyles)}`)
P(`By rule: ${Object.entries(summary.byRule).sort((a, b) => b[1] - a[1]).map(([r, n]) => `${r}=${n}`).join(', ') || 'none'}`)

P('\n## Largest components')
for (const c of [...components].sort((a, b) => b.lines - a.lines).slice(0, 8)) {
  P(`- ${c.path}  ${c.lines} lines  [${c.apiStyle}]  refs=${c.state.refs} computed=${c.state.computed} watchers=${c.state.watchers}`)
}

P('\n## Per-component findings (high and medium first)')
for (const c of components.filter(c => c.findings.some(f => f.severity !== 'low')).sort((a, b) => b.findings.length - a.findings.length)) {
  P(`\n${c.path}`)
  for (const f of c.findings.filter(f => f.severity !== 'low')) P(`  [${f.severity}] ${f.rule} @${f.line || '-'}: ${f.message}`)
}
const lows = components.flatMap(c => c.findings.filter(f => f.severity === 'low').map(f => `${c.path}:${f.line || '-'} ${f.rule}`))
if (lows.length) P(`\n## Low-severity findings (${lows.length}, one per line)\n` + lows.map(l => '  ' + l).join('\n'))

P('\n## Cross-file: duplicate function bodies (identical code in 2+ files)')
for (const g of top(crossFile.duplicateFunctions)) P(`- ${g.name}() x${g.copies}: ${g.where.map(w => `${w.file}:${w.line}`).join(', ')}`)
if (!crossFile.duplicateFunctions.length) P('- none')

P('\n## Cross-file: same function name, different bodies (shared helper that drifted)')
for (const g of top(crossFile.sameNameFunctions)) P(`- ${g.name}() in ${g.files} files, ${g.distinctBodies} variants: ${g.where.join(', ')}`)
if (!crossFile.sameNameFunctions.length) P('- none')

P('\n## Cross-file: identical CSS rule bodies (3+ declarations, 2+ files)')
for (const g of top(crossFile.duplicateStyleRules)) P(`- ${g.copies} copies of {${g.sample.join('; ')}; ...} (${g.declarations} decls, ~${g.redundantLines} redundant lines): ${g.where.map(w => `${w.file} "${w.selector}"`).join(', ')}`)
if (!crossFile.duplicateStyleRules.length) P('- none')

P('\n## Cross-file: templates with similar structure (shared class names)')
for (const g of top(crossFile.similarTemplates)) P(`- ${g.similarity}  ${g.a}  ~  ${g.b}  (shared: ${g.sharedClasses.slice(0, 6).join(', ')})`)
if (!crossFile.similarTemplates.length) P('- none')

P('\n## Cross-file: repeated patterns')
P(`- loading/try/finally fetch pattern in ${crossFile.fetchPatternFiles.length} files: ${crossFile.fetchPatternFiles.map(f => `${f.file}(${f.occurrences})`).join(', ') || 'none'}`)
P(`- local selected* = ref('all') filter state: ${crossFile.localFilterState.map(f => `${f.file}[${f.vars.join(',')}]${f.usesSharedFilters ? ' (also uses useFilters)' : ''}`).join('; ') || 'none'}`)
P(`- composable usage: ${crossFile.composableUsage.map(c => `${c.composable}=${c.usedByComponents} components`).join(', ') || 'no composables found'}`)
for (const r of crossFile.routes) P(`- router ${r.file}: ${r.staticallyImportedViews.length} views imported statically, ${r.lazyRoutes} lazy routes`)

console.log(out.join('\n'))
