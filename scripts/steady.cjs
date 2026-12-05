// Layout steadiness, measured in the page. Shared by the production E2E suite
// (e2e/steady.spec.mjs) and the prototype checks
// (designs/romi-next/tools/exercise.cjs); each passes these functions to
// page.evaluate, so they use nothing from outside their own body.

// Presses every option of every switch on the page (radio groups and tab
// lists), each in turn and then the one that was selected, and reports each
// press after which the pressed control did not stay where it was. Before a
// press the control is scrolled up to `top` pixels from the top of the
// viewport: that is where a page that grows shorter has to pull the scroll
// position back and the whole page jumps. Positions are sampled on every frame
// for `frames` frames and once more after `settle` milliseconds, so a shift
// that comes with data arriving later is caught as well.
async function pressInPlace({ top = 80, frames = 30, settle = 400, tolerance = 1, exclude = '[role=dialog], .topbar, .admin-top' } = {}) {
  const frame = () => new Promise((done) => requestAnimationFrame(() => done()))
  const shown = (el) => {
    const r = el.getBoundingClientRect()
    return r.width > 0 && r.height > 0 && !el.closest(exclude) && !el.disabled && el.getAttribute('aria-disabled') !== 'true'
  }
  const groups = () => [...document.querySelectorAll('[role=radiogroup], [role=tablist]')].filter(shown)
  const options = (group) => [...group.querySelectorAll('[role=radio], [role=tab]')].filter(shown)
  const selected = (el) => el.getAttribute('aria-checked') === 'true' || el.getAttribute('aria-selected') === 'true'
  const name = (el) => (el.getAttribute('aria-label') || el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 40)
  const failures = []
  let pressed = 0
  const count = groups().length
  for (let g = 0; g < count; g++) {
    const first = groups()[g]
    if (!first) break
    const all = options(first)
    const was = all.findIndex(selected)
    const order = [...all.keys()].filter((i) => i !== was)
    if (was >= 0) order.push(was)
    for (const i of order) {
      // Found again on every frame: a press may render the switch anew.
      const find = () => { const group = groups()[g]; return group && options(group)[i] }
      const target = find()
      if (!target) break
      scrollBy(0, target.getBoundingClientRect().top - top)
      await frame()
      await frame()
      const start = find().getBoundingClientRect()
      const label = `${name(groups()[g]) ? `${name(groups()[g])}: ` : ''}${name(target)}`
      find().click()
      pressed++
      let worst = 0
      let away = ''
      const measure = () => {
        const now = find()
        if (!now) return
        const r = now.getBoundingClientRect()
        const d = Math.max(Math.abs(r.top - start.top), Math.abs(r.left - start.left))
        if (d > worst) [worst, away] = [d, `${Math.round(r.left - start.left)},${Math.round(r.top - start.top)}`]
      }
      measure()
      for (let n = 0; n < frames; n++) { await frame(); measure() }
      await new Promise((done) => setTimeout(done, settle))
      measure()
      if (worst > tolerance) failures.push(`${label} moved ${Math.round(worst)}px (x,y ${away}) when pressed`)
    }
  }
  return { pressed, failures }
}

// The layout shifts of the page so far that no input caused, as their sum (the
// cumulative layout shift) and the elements that moved most.
async function loadShifts() {
  const entries = await new Promise((done) => {
    const seen = []
    const observer = new PerformanceObserver((list) => seen.push(...list.getEntries()))
    observer.observe({ type: 'layout-shift', buffered: true })
    // Buffered entries arrive in the first callback, which comes on a task.
    setTimeout(() => { observer.disconnect(); done(seen) }, 50)
  })
  const counted = entries.filter((e) => !e.hadRecentInput)
  const describe = (node) => {
    if (!node || node.nodeType !== 1) return node ? node.nodeName.toLowerCase() : '?'
    return node.tagName.toLowerCase() + (node.className && typeof node.className === 'string' ? '.' + node.className.trim().split(/\s+/).slice(0, 2).join('.') : '')
  }
  const sources = counted.flatMap((e) => e.sources.map((s) => `${describe(s.node)} ${Math.round(s.previousRect.top)}→${Math.round(s.currentRect.top)}`))
  return { score: counted.reduce((sum, e) => sum + e.value, 0), sources: sources.slice(0, 8) }
}

module.exports = { pressInPlace, loadShifts }
