# Optimization patterns

Read this when you are turning a scanner finding into a recommendation, so the advice is correct
and sized to the real benefit. Each entry says what to check before recommending it, because most
scanner findings are candidates, not proven problems.

## Contents
- Performance: template calls, index keys, v-for + v-if, inline collection ops, deep watchers, shallowRef, big components, lazy routes, v-show vs v-if, static hoisting
- Reuse: duplicate/drifted functions, duplicated CSS, copy-pasted templates, repeated fetch pattern, composables vs components vs utils
- Judging impact

---

## Performance

### Function calls in the template (`template-call`)
A method call in `{{ }}` or a bound attribute re-runs on **every render** of that component, and
inside a `v-for` it runs once per row. Computed values are cached until their dependencies change.

Before recommending, check:
- Does the function take a loop variable (`formatDate(order.date)`)? Then a plain `computed` will not
  work. Options: precompute on the data (`orders.map(o => ({ ...o, dateLabel: formatDate(o.date) }))`
  inside one computed), or accept it when the function is trivial and the list is short.
- Is it cheap? `formatDate` on 50 rows is microseconds. Say so rather than inflating it. Calls
  that do real work (sorting, reducing, regex, `Intl` construction) inside a v-for are the ones that matter.
- `Intl.NumberFormat`/`toLocaleString` constructed per call is the expensive case: hoist the formatter.
- Zero-argument calls (`getProcurementPercentage()`) are the easy win: convert to `computed`.

### Index as `:key` (`index-key`, `missing-key`)
Vue matches DOM nodes to items by key. With an index key, inserting, removing, sorting or filtering
makes Vue patch every following row in place and can carry component state (inputs, open/closed)
onto the wrong row. For a static list that never reorders it is harmless, so check whether the
list can change. If items have an `id`/`sku`, use it. If they truly have none (derived chart
buckets such as month names), the label itself is usually unique and stable.

### `v-for` with `v-if` on the same element (`v-for-with-v-if`)
In Vue 3, `v-if` has higher priority and is evaluated first, so it cannot read the loop variable.
Filter in a computed (`visibleItems`) and loop over that, or move `v-if` to a wrapping `<template>`.

### Inline `.filter/.map/.reduce` in the template (`inline-collection-op`)
Same re-run-every-render cost as method calls, usually on whole arrays. Move to a computed.

### Deep watchers (`deep-watch`)
`deep: true` walks the entire object graph on every mutation. Watch the specific property or a
computed that derives just what matters.

### Watching many sources and refetching
`watch([a, b, c, d], load)` is fine, but if several changes can land in one tick, wrap the load in
a debounce or watch one computed key so it fires once. Check whether stale responses can overwrite
newer ones (use a request counter or `AbortController`).

### `shallowRef` for big arrays (`shallowref-candidate`)
`ref([])` makes every element reactive on first access. If the array is only replaced
(`items.value = response.data`) and rows are never mutated in place, `shallowRef` avoids that.
Only worth it for hundreds-plus rows; for dozens, skip it and say so.

### Large components (`large-component`)
Size alone is not the problem; what lives inside is. Look at the template/script/style split the
scanner prints. A component that is 40% CSS is a styling-reuse problem, not a logic problem.
Look for: a repeated block inside the template (extract a component), several unrelated refs and
functions (extract a composable), a chart or table that could take props and live on its own.
Child components also re-render independently, so extraction can cut work on state changes
that only affect one section.

### Lazy-loading routes (`routes`)
`component: Dashboard` imports every view into the first bundle. `component: () => import('./views/Dashboard.vue')`
splits per route. Helps initial load; matters more as the app grows. Cheap, mechanical change.

### `v-if` vs `v-show`
`v-if` destroys and recreates; `v-show` toggles CSS. For something toggled often and expensive to
build (a tab body, a modal with a form), `v-show` avoids rebuild. For rarely shown content, `v-if`
is better because it costs nothing until shown. Modals rendered with `v-if` at the parent are fine.

### Static content
Vue already hoists static nodes at compile time, so do not recommend manual hoisting. Do not
recommend `v-once` unless a large subtree is provably static and rendered inside a frequently
re-rendering parent.

---

## Reuse

### Identical function bodies in several files
Move to a shared module. Where: pure helpers with no reactive state go in `utils/` (as this project
does with `utils/currency.js`); anything touching `ref`, `computed`, or the i18n locale goes in a
composable. Check that the copies really are identical in behavior, not just text.

### Same name, different bodies (drifted helpers)
This is a bug risk as much as a reuse issue: `formatDate` behaving differently on two pages is
usually unintended. Read the variants, list how they differ (locale? format? null handling?) and
propose one canonical implementation with options if the differences are deliberate.

### Duplicated CSS across components
When 4+ components share identical rule bodies (modal overlay, header, buttons, labels), options
in order of preference:
1. Move to a global stylesheet or `App.vue` global block, if the project already keeps shared
   classes there (check; this project defines `.card`, `.badge`, `.table-container` globally).
2. Extract a wrapper component (`BaseModal` with slots) that owns the markup *and* the styles.
   Best when the templates are also near-identical, which the similar-template check will show.
3. Shared CSS file imported by each component, if scoped isolation must stay.
Estimate savings from the scanner's `redundantLines`.

### Copy-pasted templates (similar-template pairs)
Components sharing most class names are typically modals, cards or table shells. Propose a base
component with named slots (`#header`, default, `#footer`) and `v-model`/`isOpen` + `close`
plumbing. Say what would stay in each caller. Do not propose abstractions for only two uses
unless they are large and likely to diverge.

### Repeated fetch pattern
`loading.value = true; try { await api... } catch { error.value = ... } finally { loading.value = false }`
repeated in many files suggests a `useAsyncData`/`useFetch` composable returning `{ data, loading, error, load }`.
Check each instance first: if some need cancellation, pagination, or different error handling,
the composable must accommodate them or they should be left alone.

### Local copies of shared state
If a composable already provides filters, user, or locale, local `ref('all')` copies are
duplication and a source of drift.

### Choosing where shared code goes
- Pure function, no Vue: `utils/*.js`
- Needs `ref`/`computed`/lifecycle/`watch`, or shares state across components: `composables/useX.js`
- Shares markup (and possibly styling): a component, with slots for variation
- Mixed API styles (`setup()` function vs `<script setup>`): pick one and say which; migrating is
  mechanical but touches many files, so call it out as a separate, optional step.

---

## Judging impact

Rank findings by (a) how likely users or developers feel it, (b) how many places it appears,
(c) how cheap and safe the fix is. A useful rubric:

- **High**: correctness-adjacent (v-for + v-if, wrong keys on editable lists, drifted helpers
  producing different output), or a hot-path cost like heavy work in a v-for on a large list.
- **Medium**: repeated cost per render on lists of tens-to-hundreds of rows, large duplicated
  blocks (50+ redundant CSS lines, copy-pasted modal shells), non-lazy routes in a growing app.
- **Low**: micro-costs, style preferences, `shallowRef` on small arrays.

Be honest when the app is small: this project's lists are tens of rows, so most render-cost items
are hygiene, not user-visible slowness. Recommend them as cheap cleanups, and put reuse wins
(which reduce maintenance cost) ahead of micro-optimizations unless measurement says otherwise.
