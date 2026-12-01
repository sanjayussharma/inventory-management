---
name: vue-component-analyzer
description: Analyze the structure of Vue 3 components and recommend performance and code-reuse optimizations, with file:line evidence. Use this whenever the user asks to review, audit, optimize, refactor, or "find duplication" in Vue components or a Vue frontend, asks why a Vue page feels slow or re-renders too much, wants to know what to extract into composables or shared components, or says things like "analyze my components", "what should I clean up in client/src", "is this component too big", or "where am I repeating myself" - even if they do not say "skill" or "performance". Works on single-file components using Composition API (setup() or script setup) and the Options API. Produces a prioritized read-only report; it does not edit code unless asked.
---

# Vue component analyzer

Produce a prioritized, evidence-backed report on how a Vue codebase could be faster and less
repetitive. The value is in judgment: a bundled scanner finds *candidates* cheaply and
consistently, and you decide which ones are real, how much they matter, and what to change.

## Workflow

1. **Scope.** Use the path the user gave. If none, find the Vue source root (usually `client/src`
   or `src`; look for `.vue` files). If the user named one component, analyze that file but still
   scan its folder so you can compare it with siblings (reuse findings need neighbors).

2. **Scan.** Run the scanner that sits next to this file:

   ```bash
   node <this-skill-dir>/scripts/scan.mjs <path> [--top 12] [--large-lines 400]
   ```

   It needs only Node 18+. The output lists per-component findings (with `file:line` and a
   severity), then cross-file duplication: identical or drifted functions, identical CSS rule
   bodies, templates sharing class names, repeated fetch boilerplate, composable usage, and
   whether routes are lazy. Add `--json` if you want to process it programmatically. If Node is
   unavailable, fall back to `grep` for `v-for`, `:key=`, template calls, and duplicated
   `<style>` rules, and say the scan was manual.

3. **Verify before you recommend.** The scanner is regex-based, so it over-reports. For every
   finding you intend to include, open the flagged lines and confirm it is real and matters:
   - Is the list actually long or changing? An index `:key` on a static 6-row table is harmless.
   - Is the "template call" a trivial formatter on a short list, or genuinely heavy work?
   - Are two "identical" functions really meant to behave the same?
   Read the 3-6 most important files fully (largest, most findings), plus any composables and
   the router file. Reading the code is what separates a useful report from a restated scan.

4. **Recommend.** Read `references/optimization-patterns.md` for how to size and phrase each kind
   of finding (what to check, what the fix is, where shared code should live, when *not* to
   bother). Group related findings: six copies of one modal's CSS is one recommendation, not six.

5. **Write the report** in the format below. Do not edit project files; offer to implement
   specific items afterwards. Writing the report to a file is fine only if the user asked.

## Report format

Keep it proportionate to the codebase; a 6-component app does not need 3 pages.

```
# Vue component analysis: <scope>

## Summary
<3-5 lines: what was scanned, the 2-3 biggest themes, and an honest overall verdict, e.g. "healthy
overall; the main cost is duplicated modal markup/CSS, not runtime performance">

## Top recommendations (highest impact first)
### 1. <Short title>  -  impact: high|medium|low, effort: S|M|L
- **Where:** file:line, file:line (or "6 components: ...")
- **Why it matters:** <the concrete cost: re-runs per render, wrong DOM reuse, N redundant lines, drift risk>
- **Suggested change:** <specific, with a short before/after snippet when it clarifies>
- **Watch out for:** <risk or caveat, if any>

## Performance details
<remaining performance findings, one line each with file:line>

## Code reuse details
<remaining reuse findings, one line each; say where shared code should live: utils, composable, component, or global CSS>

## Checked and left alone
<scanner candidates you inspected and judged not worth changing, with a phrase on why. This
builds trust and stops the user from chasing noise>

## Suggested order of work
<short numbered list; cheap safe wins first, larger refactors after>
```

## Principles (and why)

- **Rank by real impact, and be honest about scale.** Most Vue "performance" advice only matters
  with large lists or expensive work. In a small app, say that these are hygiene cleanups, and
  lead with reuse wins that reduce maintenance cost. Overstated claims cost the user's trust.
- **Do not claim a measured speedup you did not measure.** Say "re-runs on every render" or
  "would avoid N proxies", not "30% faster". Suggest the Vue devtools profiler if the user needs numbers.
- **Evidence for every claim.** Cite `file:line`. A recommendation the user cannot locate is not actionable.
- **Match the project's conventions.** Check how the code already shares things (a `utils/` folder, global
  classes in `App.vue`, existing composables) and recommend the pattern already in use, rather than a new one.
- **Mixed API styles are a finding, not a crisis.** If some files use `setup()` and others
  `<script setup>`, note it once, recommend a direction, and mark migration as optional and separate.
- **Respect project rules.** If the project's CLAUDE.md has conventions for Vue work (agents to use,
  comment requirements), mention them when you offer to implement changes.
