import survey from '../../config.mjs'

/**
 * A local Web Vitals collector.
 *
 * It exists because nothing else in the stack measures the journey that actually ran: these
 * numbers come from the same document the interactions happened in, on the machine doing the
 * work. That makes it the right tripwire for a regression a commit just introduced, and the
 * wrong number to quote as a visitor's experience - which is why helpers/audit.ts runs the same
 * routes under simulated slow-4G and a 4x CPU slowdown, and why both are reported.
 *
 * Only page-load metrics are collected, and they accumulate per document: a `page.goto` resets
 * the total and a soft navigation keeps adding to it, so a multi-route test reports the last
 * document's figure rather than the whole session's.
 *
 * Every number also carries its reason. A CLS of 0.196 tells you a page is janky; that the footer
 * moved 118 px when `sofa-480.webp` finished loading tells you what to fix. So the collector keeps
 * a timeline of things that could push a layout (an image arriving, a webfont applying, nodes being
 * inserted, a scroll) and attaches the most convincing one to each shift, and it reads Long
 * Animation Frames to name the script behind a slow interaction. Attribution is therefore
 * observational evidence, not a measurement: the phase is the nearest cause in the right order of
 * precedence - an element whose own box changed height is blamed on content arriving, not on its
 * fonts - and `near` records the gap to every candidate so a reader can disagree.
 */

/** One CLS shift with its evidence attached: what moved, where, when, and what pushed it. */
export type ClsShift = {
  /** `value` and `moved` keep their old meaning - the fixture and the survey row both read them. */
  value: number
  moved: string
  /** ms from navigationStart, so the shift lines up against `markers`. */
  at: number
  /** Where in the document: the moved element's offset plus the nearest scroll sample, in px. */
  y: number | null
  /** `parsing` | `loading` | `settled` - which stage of the page the shift landed in. */
  stage: string
  /** When, in one sentence: seconds in, how far down, which stage. */
  when: string
  /** `image` | `font` | `content` | `scroll` | `interaction` | `loading` | `unknown`. */
  phase: string
  /** What that phase was made of: the image file, the font family, the node count, the offset. */
  cause: string
  /** One sentence, written for the dashboard row and for whoever opens the issue. */
  why: string
  /** ms between the attributed cause and the shift. */
  gap: number | null
  /** Gap to the most recent marker of every kind, so the ranking above can be checked by hand. */
  near: Record<string, number | null>
  /** How far the element went, read off its own before/after rect. */
  delta: { top: number; left: number; height: number } | null
}

/** One Long Animation Frame: a >50 ms turn of the event loop, and the scripts that ran inside it. */
export type LongFrame = {
  at: number
  duration: number
  /** ms this frame blocked the handling of input - LoAF's own blocking duration. */
  blocking: number
  /** ms spent before the rendering update began, i.e. the scripting part. */
  scriptMs: number
  /** ms spent in style, layout and paint. */
  renderMs: number
  /** When the input that triggered this frame arrived; 0 when no input did. */
  inputAt: number
  /** The heaviest scripts in the frame, biggest first. */
  scripts: { invoker: string; url: string; fn: string; ms: number }[]
}

/** The slowest interaction of the journey, split into the three parts INP is made of. */
export type WorstEvent = {
  at: number
  kind: string
  target: string
  duration: number
  /** Time from the input arriving to the handler starting to run. */
  delay: number
  /** Time spent in the listener - what a code fix can remove. */
  processing: number
  /** Time from the handler finishing to the next paint. */
  presentation: number
  /** The LoAF script blamed for it, filled in by `readVitals`. */
  causedBy: string | null
  /** Duration of the frame that blame points at. */
  frameMs: number | null
}

export type VitalsSnapshot = {
  /** Largest Contentful Paint, ms from navigationStart. */
  lcp: number | null
  /** Interaction to Next Paint, ms - the worst duration observed in this document. */
  inp: number | null
  /** Cumulative Layout Shift, unitless score. */
  cls: number
  /** First Contentful Paint, ms. */
  fcp: number | null
  /** Time To First Byte, ms from navigationStart. */
  ttfb: number | null
  /** Interactions INP could be measured from: distinct `interactionId`s at or above `inpFloor`. */
  interactions: number
  /**
   * The `durationThreshold` this snapshot was collected with, so a row reporting no INP can be read
   * as "nothing reached 16 ms" rather than "nothing was measured". Rows written before the floor was
   * lowered carry no field, and the dashboard reads them as the 40 ms that was in force then.
   */
  inpFloor?: number
  /** The elements that moved, biggest shift first - a CLS number without a name is not actionable. */
  clsShifts: ClsShift[]
  /** Long Animation Frames, longest first: which script ran, for how long, in which frame. */
  longFrames: LongFrame[]
  /** The interaction that set `inp`, decomposed. Null when nothing reached `inpFloor`. */
  worstEvent: WorstEvent | null
  /** Page milestones, so a shift can be placed relative to them. */
  markers: Record<string, number | null>
  /**
   * The element under each pointer press and click, read from a capture listener.
   *
   * Event Timing's own `target` is usually gone by the time the entry is delivered - a React re-render
   * replaces the node the press landed on and the entry only holds a weak reference, so it arrives
   * null. The listener sees the node while it is still attached, and `attributeInp` matches it back by
   * timestamp. Capped, because a scroll journey produces a handful of presses.
   */
  targets: { at: number; el: string }[]
}

/**
 * What `describe` says for a node Event Timing did not name. Module-level so `attributeInp` can
 * recognise it; the installer repeats the literal because it is serialised into the page and cannot
 * close over anything here.
 */
const NO_ELEMENT = 'the document, not an element'

/**
 * What the injected collector needs from the config, as one serialisable object.
 *
 * `addInitScript` sends the function's source into the page along with this argument, so the site's
 * globals cannot be read from the module scope inside the collector and have to arrive as data.
 */
export const COLLECTOR = {
  globalName: String(survey.collector.globalName),
  eventFloorMs: Number(survey.collector.eventFloorMs),
}

export type CollectorOptions = typeof COLLECTOR

/** TypeScript's lib.dom has no LayoutShiftMetric yet; these are the fields the spec defines. */
type LayoutShiftEntry = PerformanceEntry & {
  hadRecentInput: boolean
  value: number
  sources?: { node?: Node | null; previousRect?: DOMRectReadOnly; currentRect?: DOMRectReadOnly }[]
}

/** Event Timing, the entry INP is built from. lib.dom names it; the fields below are what matters. */
type EventEntry = PerformanceEntry & {
  processingStart: number
  processingEnd: number
  /** Shared by every event of one user interaction; absent on events that are not an interaction. */
  interactionId?: number
  /** The spec allows any node - a document-level listener reports the document, not an element. */
  target?: Node | null
}

/** Long Animation Frame entry, plus the script attribution the spec adds to it. */
type LongAnimationFrameEntry = PerformanceEntry & {
  blockingDuration?: number
  renderStart?: number
  styleAndLayoutStart?: number
  firstUIEventTimestamp?: number
  scripts?: {
    invoker?: string
    invokerType?: string
    sourceURL?: string
    sourceFunctionName?: string
    duration: number
    forcedStyleAndLayoutDuration?: number
  }[]
}

/**
 * Passed to `context.addInitScript`, which serialises the function - so it must not
 * close over anything from this module. The site's globals arrive in `opts` instead.
 */
export function installVitalCollector(opts: CollectorOptions): void {
  const GLOBAL_NAME = opts.globalName

  /**
   * Event Timing's floor, and it is a local rather than a module constant on purpose:
   * `addInitScript` serialises this function, so anything it closed over from the module would be
   * undefined in the page. Chromium quantises `duration` to 8 ms and refuses a `durationThreshold`
   * below 16 ms, so 16 is the smallest interaction Event Timing can report at all - which is what
   * `collector.eventFloorMs` is set to. It is written into the snapshot as `inpFloor` so every reader
   * learns the floor a row was measured against from the row itself, and a change there cannot
   * desync the collector from the report.
   */
  const EVENT_FLOOR_MS = opts.eventFloorMs

  const vitals: VitalsSnapshot = {
    lcp: null,
    inp: null,
    cls: 0,
    fcp: null,
    ttfb: null,
    interactions: 0,
    inpFloor: EVENT_FLOOR_MS,
    clsShifts: [],
    longFrames: [],
    worstEvent: null,
    markers: { domContentLoaded: null, load: null, fontsReady: null, firstScroll: null, firstInput: null, click: null },
    targets: [],
  }
  ;(window as unknown as Record<string, VitalsSnapshot>)[GLOBAL_NAME] = vitals

  // Kept inside the installer for the same reason as everything else here: the function is
  // serialised into the page, so it can only use what it declares.
  const describe = (node?: Node | null): string => {
    // A null target is not an unknown node: it means the entry carried no element at all, which is
    // itself a fact worth saying instead of hiding behind a placeholder. `attributeInp` replaces it
    // with the element the capture listener saw.
    if (!node || node.nodeType === 9) return 'the document, not an element'
    if (node.nodeType === 3) {
      const text = (node.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 24)
      return `${node.parentElement ? describe(node.parentElement) : 'an unattached node'} text${text ? ` "${text}"` : ''}`
    }
    if (!(node instanceof Element)) return `a ${node.nodeName.toLowerCase()} node`
    const tag = node.tagName.toLowerCase()
    const classes = node.classList.length ? `.${Array.from(node.classList).slice(0, 2).join('.')}` : ''
    const text = (node.getAttribute('aria-label') ?? node.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 32)
    return `${tag}${classes}${text ? ` "${text}"` : ''}`
  }

  const observe = (type: string, callback: PerformanceObserverCallback, extra: Record<string, unknown> = {}) => {
    try {
      new PerformanceObserver(callback).observe({ type, buffered: true, ...extra } as PerformanceObserverInit)
    } catch {
      // Chromium without the entry type (or an old build) simply leaves that metric null.
    }
  }

  // --- the timeline a shift is read against -------------------------------------------------------
  //
  // Deliberately not part of the snapshot: these are raw observations, and only the four shifts
  // worth keeping get a sentence attached. Serialising hundreds of scroll samples per page would
  // bloat the survey JSON for rows nobody reads.
  const marks: { kind: string; at: number; detail: string; y: number | null }[] = []
  const mark = (kind: string, detail: string, y: number | null = null) => {
    marks.push({ kind, at: performance.now(), detail, y })
    if (marks.length > 300) marks.splice(0, marks.length - 300)
  }

  /** `http://host/assets/sofa-480.webp?v=2` becomes `sofa-480.webp`. A path is not a name. */
  const nameOf = (value: string) => {
    if (!value) return 'unnamed'
    if (value.startsWith('data:')) return 'inline image'
    const tail = value.split('?')[0].split('#')[0].split('/').pop() ?? ''
    return (tail || 'unnamed').slice(0, 48)
  }

  const milestone = (key: string) => {
    vitals.markers[key] = Math.round(performance.now())
  }

  // An image arriving without reserved space is the most common cause of a shift there is, so it is
  // the one marker that carries a file name. `load` does not bubble; capture on window still sees it.
  window.addEventListener(
    'load',
    (event) => {
      if (event.target instanceof HTMLImageElement) mark('image', nameOf(event.target.currentSrc || event.target.src))
    },
    { capture: true },
  )
  window.addEventListener(
    'error',
    (event) => {
      if (event.target instanceof HTMLImageElement) mark('image', `${nameOf(event.target.currentSrc || event.target.src)} (failed to load)`)
    },
    { capture: true },
  )

  document.fonts.addEventListener('loadingdone', (event) => {
    const families = [...new Set(event.fontfaces.map((face) => face.family))].join(', ')
    if (families) mark('font', `${families} loaded`)
  })
  document.fonts.ready.then(
    () => {
      milestone('fontsReady')
      // This detail becomes the subject of the row's sentence ("X - text reflowed when the webfont
      // applied"), so it has to read as an event rather than a state: fonts.ready resolves once the
      // last pending face has been applied, which is exactly the moment a swap-driven shift happens.
      mark('font', 'the last webfont finished loading')
    },
    () => {},
  )

  // Scrolling is a condition rather than a cause, so it is sampled instead of recorded per event:
  // one mark every 120 ms says "the page was being scrolled" well enough, and the same sample is
  // what places a shift in the document after the page has moved on from it.
  let lastScroll = 0
  window.addEventListener(
    'scroll',
    () => {
      const now = performance.now()
      if (now - lastScroll < 120) return
      lastScroll = now
      const y = Math.round(window.scrollY)
      if (vitals.markers.firstScroll === null) milestone('firstScroll')
      mark('scroll', `scrolled to ${y}px`, y)
    },
    { passive: true, capture: true },
  )

  // Late-inserted content: hydration, a recommendations block, a cart badge. Debounced on a timer
  // rather than requestAnimationFrame, because a tab that stops painting would otherwise lose every
  // insertion the run exists to catch.
  let inserted = 0
  let insertTimer: ReturnType<typeof setTimeout> | null = null
  const flushInsertions = () => {
    insertTimer = null
    if (!inserted) return
    mark('content', `${inserted} node(s) inserted`)
    inserted = 0
  }
  const watchInsertions = () => {
    if (!document.documentElement) return
    new MutationObserver((records) => {
      for (const record of records) inserted += record.addedNodes.length
      if (insertTimer === null) insertTimer = setTimeout(flushInsertions, 60)
    }).observe(document.documentElement, { childList: true, subtree: true })
  }

  // Input is captured here rather than taken from Event Timing, because Event Timing reports nothing
  // under `EVENT_FLOOR_MS` and the press that starts a scroll is usually faster than that.
  //
  // `event.timeStamp` and `entry.startTime` are both measured from the same time origin, so an entry
  // that arrived with no element can be matched back to the press recorded here.
  const notePress = (event: Event, label: string) => {
    // Every event bound here is a UIEvent dispatched on a node; lib.dom only types `target` as an
    // EventTarget, which is a limitation of the type and not of the browser.
    const el = describe(event.target as Node | null)
    vitals.targets.push({ at: Math.round(event.timeStamp), el })
    if (vitals.targets.length > 12) vitals.targets.shift()
    mark('interaction', `${label} on ${el}`)
  }
  window.addEventListener(
    'pointerdown',
    (event) => {
      if (vitals.markers.firstInput === null) milestone('firstInput')
      notePress(event, event.pointerType === 'touch' ? 'touch' : 'pointer')
    },
    { capture: true, passive: true },
  )
  // The survey journey's one deliberate click, timestamped: "the layout changed after the click" is
  // only worth saying if the click is known to have happened.
  window.addEventListener(
    'click',
    (event) => {
      if (vitals.markers.click === null) milestone('click')
      notePress(event, 'click')
    },
    { capture: true, passive: true },
  )
  window.addEventListener('keydown', (event) => notePress(event, 'keydown'), { capture: true, passive: true })

  /**
   * Rank, not proximity. On a scroll journey the nearest marker to a shift is almost always a scroll
   * sample, and "it moved while scrolling" describes the moment rather than the cause. An image, a
   * font or an insertion *is* a cause, so it wins even when it happened earlier; scroll only wins when
   * nothing causal is in range. Every candidate's gap is kept in `near` so a reader can disagree.
   */
  const CAUSES = ['image', 'font', 'content', 'scroll', 'interaction', 'loading']
  const RANGE_MS = 1500

  /**
   * A shifted element whose own box also changed height by this much did not move because of its
   * fonts. Measured on this storefront: the tablet footer shift is 205-503 px of height change, and a
   * webfont reflow moves a line by single-digit pixels. When that happens the insertion outranks the
   * font, because a node arriving or leaving is the only observed event that resizes an element.
   */
  const RESIZE_PX = 32
  const RESIZED_CAUSES = ['content', 'image', 'font', 'scroll', 'interaction', 'loading']

  const explain = (phase: string, cause: string, resized: number | null) => {
    // When the element changed its own height, that is the fact a fix has to reserve space for, so it
    // leads the sentence. The nearby mark is only the best guess at what made it happen.
    const box = resized === null ? '' : `its own box changed height by ${Math.abs(resized)}px - `
    switch (phase) {
      case 'image':
        return `${box}image ${cause} finished loading and pushed the layout`
      case 'font':
        return `${box}${cause} - text reflowed when the webfont applied`
      case 'content':
        // "above it" only holds when something else moved it; when the element itself resized, the
        // nodes arrived inside it.
        return `${box}${cause}${resized === null ? ' above it, with no space reserved' : ', with no space reserved for it'}`
      case 'scroll':
        return `${box}content arrived late while the visitor was scrolling`
      case 'interaction':
        return `${box}layout changed right after a ${cause}`
      case 'loading':
        return `${box}the page was still loading its own layout (${cause})`
      default:
        return `${box}nothing measurable happened in the 1.5s before it`
    }
  }

  const blame = (at: number, delta: { top: number; left: number; height: number } | null) => {
    const resized = delta !== null && Math.abs(delta.height) >= RESIZE_PX ? delta.height : null
    const order = resized === null ? CAUSES : RESIZED_CAUSES
    const near: Record<string, number | null> = {}
    let phase = 'unknown'
    let cause = ''
    let gap: number | null = null
    for (const kind of order) {
      let best: { at: number; detail: string } | null = null
      for (const item of marks) {
        if (item.kind !== kind || item.at > at || at - item.at > RANGE_MS) continue
        if (!best || item.at > best.at) best = item
      }
      near[kind] = best ? Math.round(at - best.at) : null
      if (best && phase === 'unknown') {
        phase = kind
        cause = best.detail
        gap = Math.round(at - best.at)
      }
    }
    return { phase, cause, gap, near, why: explain(phase, cause, resized) }
  }

  /** The scroll sample closest before `at`: where the page actually was when it shifted. */
  const scrollAt = (at: number) => {
    let y: number | null = null
    for (const item of marks) {
      if (item.kind !== 'scroll' || item.at > at || item.y === null) continue
      y = item.y
    }
    return y
  }

  /**
   * "When" in the two coordinates that change the fix. `y` says where the element was; it cannot say
   * whether the page was still loading, and a shift 400ms after the response and one 9s later are
   * different bugs even at the same scroll offset.
   *
   * `stage` is kept as its own field as well, because the dashboard groups by it - a column of prose
   * cannot be sorted, counted or filtered.
   */
  const stageAt = (at: number) => {
    const m = vitals.markers
    if (m.domContentLoaded !== null && at <= m.domContentLoaded) return 'parsing'
    return m.load !== null && at <= m.load ? 'loading' : 'settled'
  }
  const STAGE_WORDS: Record<string, string> = {
    parsing: 'while the document was still parsing',
    loading: 'during the initial load',
    settled: 'after the page had settled',
  }
  const whenAt = (at: number, y: number | null) => {
    // No scroll sample before the shift means no scroll event had fired yet, so the page was still at
    // the top - that is a fact about the shift, not a missing measurement.
    const where = y === null ? 'at the top, before any scrolling' : `~${y}px down`
    return `${(at / 1000).toFixed(1)}s in, ${where}, ${STAGE_WORDS[stageAt(at)]}`
  }

  observe('largest-contentful-paint', (entries) => {
    const last = entries.getEntries().at(-1)
    if (last) vitals.lcp = Math.round(last.startTime)
  })

  observe('layout-shift', (entries) => {
    for (const entry of entries.getEntries() as LayoutShiftEntry[]) {
      // "recent input" shifts are excluded by the CWV definition itself.
      if (entry.hadRecentInput) continue
      vitals.cls += entry.value
      const source = entry.sources?.[0]
      const rect = source?.currentRect
      const before = source?.previousRect
      const scroll = scrollAt(entry.startTime)
      const y = rect && scroll !== null ? Math.round(rect.top + scroll) : null
      const delta =
        rect && before
          ? { top: Math.round(rect.top - before.top), left: Math.round(rect.left - before.left), height: Math.round(rect.height - before.height) }
          : null
      const value = Number(entry.value.toFixed(4))
      // A shift that rounds to 0.0000 is real, but it cannot move a CLS reported to four decimals and
      // a row of them on the dashboard says nothing. It is still summed above.
      if (value === 0) continue
      vitals.clsShifts.push({
        value,
        moved: source ? describe(source.node) : 'unattributed shift',
        at: Math.round(entry.startTime),
        // Document offset, not viewport offset: a developer needs to find the element on the page,
        // and the page has usually scrolled on by the time this callback runs.
        y,
        stage: stageAt(entry.startTime),
        when: whenAt(entry.startTime, y),
        ...blame(entry.startTime, delta),
        delta,
      })
      vitals.clsShifts.sort((a, b) => b.value - a.value)
      vitals.clsShifts.splice(4)
    }
    vitals.cls = Number(vitals.cls.toFixed(4))
  })

  // Distinct interactions seen, not event entries: the three events of one click are one interaction.
  const seenInteractions = new Set<number>()
  observe(
    'event',
    (entries) => {
      for (const entry of entries.getEntries() as EventEntry[]) {
        // INP is about interactions, and Chromium says which entries are ones: every user interaction
        // gets an `interactionId`, shared by its pointerdown / pointerup / click. Hover events have no
        // id, and leaving them in made the "worst interaction" of a scroll journey a `pointerover`
        // fired as the mouse crossed the page on the way down - a number shaped like INP that no
        // shopper ever experienced. (Checked against this Chromium on the storefront: of 106 entries
        // over one journey, ids appeared only on pointerdown, pointerup and click.)
        const id = entry.interactionId ?? 0
        if (!id) continue
        seenInteractions.add(id)
        vitals.interactions = seenInteractions.size
        const current = vitals.worstEvent
        // pointerdown, pointerup and click of one interaction are reported with the same duration, so
        // the tie is broken towards the event a developer recognises as the interaction itself.
        const rank = (kind: string) => {
          const index = ['click', 'keydown', 'pointerdown', 'pointerup'].indexOf(kind)
          return index === -1 ? 4 : index
        }
        const better =
          !current ||
          entry.duration > current.duration ||
          (entry.duration === current.duration && rank(entry.name) < rank(current.kind))
        if (!better) continue
        vitals.inp = Math.round(entry.duration)
        // INP is these three added together, so naming the largest one is the difference between
        // "the click was slow" and "the handler ran 180ms of state updates after a 5ms click".
        const start = entry.startTime
        const processingStart = entry.processingStart > start ? entry.processingStart : start
        const processingEnd = entry.processingEnd > processingStart ? entry.processingEnd : processingStart
        const clamp = (value: number) => Math.max(0, Math.round(value))
        vitals.worstEvent = {
          at: clamp(start),
          kind: entry.name,
          target: describe(entry.target),
          duration: clamp(entry.duration),
          delay: clamp(processingStart - start),
          processing: clamp(processingEnd - processingStart),
          presentation: clamp(entry.duration - (processingEnd - start)),
          causedBy: null,
          frameMs: null,
        }
      }
    },
    // The floor is the spec minimum, not a preference. An earlier 40 here was chosen on the belief
    // that Chromium delivers nothing below it, which is not true - 16 is the clamp. Measured on the
    // production build: the mobile /about-us click runs at 32 ms and disappeared entirely under the 40,
    // which is why that row read `n/a` while 146 others carried a number.
    { durationThreshold: EVENT_FLOOR_MS },
  )

  // Long Animation Frames: what the browser was actually doing during a slow interaction. The script
  // entries carry the bundle URL and the function name, which is the entire point - an INP number
  // with no name in it cannot be turned into a task.
  observe('long-animation-frame', (entries) => {
    for (const entry of entries.getEntries() as LongAnimationFrameEntry[]) {
      const duration = Math.round(entry.duration)
      const renderStart = entry.renderStart ?? 0
      // Everything before the rendering update is script (and forced layout inside it); everything
      // after is style, layout and paint. DevTools splits the frame the same way.
      const scriptMs = renderStart > 0 ? Math.max(0, Math.round(renderStart - entry.startTime)) : duration
      vitals.longFrames.push({
        at: Math.round(entry.startTime),
        duration,
        blocking: Math.round(entry.blockingDuration ?? 0),
        scriptMs,
        renderMs: Math.max(0, duration - scriptMs),
        inputAt: Math.round(entry.firstUIEventTimestamp ?? 0),
        scripts: (entry.scripts ?? [])
          .map((script) => ({
            invoker: script.invoker ?? 'unattributed script',
            url: nameOf(script.sourceURL ?? ''),
            fn: script.sourceFunctionName || 'anonymous',
            ms: Math.round(script.duration),
          }))
          .sort((a, b) => b.ms - a.ms)
          .slice(0, 3),
      })
      vitals.longFrames.sort((a, b) => b.duration - a.duration)
      vitals.longFrames.splice(5)
    }
  })

  observe('paint', (entries) => {
    for (const entry of entries.getEntries()) {
      if (entry.name === 'first-contentful-paint') vitals.fcp = Math.round(entry.startTime)
    }
  })

  // The navigation entry exists once the response has started, so TTFB is available
  // without an observer.
  const readNavigation = () => {
    const nav = performance.getEntriesByType('navigation')[0] as PerformanceResourceTiming | undefined
    if (nav && nav.responseStart > 0) vitals.ttfb = Math.round(nav.responseStart)
  }

  // Both milestones are causes in their own right: a shift during parsing is a different fix from a
  // shift after hydration has settled.
  const onDomReady = () => {
    milestone('domContentLoaded')
    mark('loading', 'DOM parsed')
    watchInsertions()
  }
  const onLoad = () => {
    milestone('load')
    mark('loading', 'window load')
    readNavigation()
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', onDomReady, { once: true })
  else onDomReady()
  if (document.readyState === 'complete') readNavigation()
  else window.addEventListener('load', onLoad, { once: true })
}

/**
 * Blames the worst interaction on a Long Animation Frame.
 *
 * Done in Node rather than in the page: a LoAF entry can be delivered after the event entry for the
 * interaction that caused it, so the frame a click produced may not exist yet at the moment the click
 * is recorded. `readVitals` runs after the journey has settled, when both are in.
 *
 * The frame has to overlap the interaction to be evidence about it - a long frame during initial
 * hydration is a load problem, not an INP problem, and saying so would be a false lead.
 */
function attributeInp(snapshot: VitalsSnapshot): VitalsSnapshot {
  const worst = snapshot.worstEvent
  const frames = snapshot.longFrames ?? []
  if (!worst) return snapshot

  // Event Timing delivered no element for this interaction, which is the normal outcome when the
  // handler re-renders the node the press landed on. The capture listener had it a few milliseconds
  // earlier, and a slow interaction on an unnamed element is not something a developer can act on.
  if (worst.target === NO_ELEMENT) {
    const near = (snapshot.targets ?? []).reduce<{ at: number; el: string } | null>(
      (best, item) => (!best || Math.abs(item.at - worst.at) < Math.abs(best.at - worst.at) ? item : best),
      null,
    )
    if (near && Math.abs(near.at - worst.at) <= 250 && near.el !== NO_ELEMENT) worst.target = near.el
  }
  if (frames.length === 0) return snapshot

  const from = worst.at - 50
  const to = worst.at + worst.duration + 250
  const overlaps = (frame: LongFrame) =>
    frame.inputAt ? frame.inputAt >= from && frame.inputAt <= to : frame.at >= from && frame.at <= to
  const frame = frames.filter(overlaps).reduce<LongFrame | null>((best, f) => (!best || f.duration > best.duration ? f : best), null)
  if (!frame) return snapshot

  const script = frame.scripts.reduce<(typeof frame.scripts)[number] | null>((best, s) => (!best || s.ms > best.ms ? s : best), null)
  worst.causedBy = script
    ? script.fn && script.fn !== 'anonymous'
      ? `${script.fn}() in ${script.url !== 'unnamed' ? script.url : script.invoker}`
      : `${script.invoker}${script.url !== 'unnamed' ? ` (${script.url})` : ''}`
    : frame.renderMs > frame.scriptMs
      ? // Rendering time is a paint/style problem, and saying "no script" would send someone hunting
        // for a handler that is not there.
        `browser rendering, not script: ${frame.renderMs}ms of style, layout and paint in a ${frame.duration}ms frame`
      : `about ${frame.scriptMs}ms of script in a ${frame.duration}ms frame, with no call the browser would name - open the trace to see what ran`
  worst.frameMs = frame.duration
  return snapshot
}

/**
 * The page-side half of `readVitals`: runs inside the document and copies the collector's object out.
 *
 * Exported so a driver other than Playwright (the survey runs on puppeteer-core) reads exactly the same
 * object - `page.evaluate(readCollector, COLLECTOR.globalName)` - and then calls `finishVitals`.
 * It must not close over anything in this module: the driver serialises its source into the page.
 */
export function readCollector(name: string): VitalsSnapshot | null {
  const store = window as unknown as Record<string, VitalsSnapshot | undefined>
  return store[name] ? { ...store[name] } : null
}

/** The Node-side half: adds the INP blame to a snapshot read out of the page. */
export function finishVitals(snapshot: VitalsSnapshot | null): VitalsSnapshot | null {
  return snapshot ? attributeInp(snapshot) : null
}

/**
 * "Good / needs improvement / poor" cut-offs. They are Google's published thresholds, and they are
 * shared with the dashboard through `thresholds` in survey.config.mjs so the two can never grade the
 * same number differently.
 *
 * The explicit key list is the compiler's check that every new snapshot field is either graded or
 * deliberately not: `inpFloor` is metadata about how INP was measured, so it has no band.
 */
const GRADES: Record<keyof Omit<VitalsSnapshot, 'cls' | 'interactions' | 'inpFloor' | 'clsShifts' | 'longFrames' | 'worstEvent' | 'markers' | 'targets'>, [number, number]> = {
  lcp: survey.thresholds.lcp,
  inp: survey.thresholds.inp,
  fcp: survey.thresholds.fcp,
  ttfb: survey.thresholds.ttfb,
}

function gradeMs(value: number | null, key: keyof typeof GRADES): string {
  if (value === null) return 'n/a'
  const [good, poor] = GRADES[key]
  return value <= good ? 'good' : value <= poor ? 'needs-improvement' : 'poor'
}

function gradeCls(value: number): string {
  const [good, poor] = survey.thresholds.cls
  return value <= good ? 'good' : value <= poor ? 'needs-improvement' : 'poor'
}

const ms = (value: number | null) => (value === null ? 'n/a' : `${value}ms`)

export function formatVitals(vitals: VitalsSnapshot): string {
  return (
    `LCP ${ms(vitals.lcp)} (${gradeMs(vitals.lcp, 'lcp')}) · ` +
    `INP ${ms(vitals.inp)} (${gradeMs(vitals.inp, 'inp')}) · ` +
    `CLS ${vitals.cls.toFixed(3)} (${gradeCls(vitals.cls)}) · ` +
    `FCP ${ms(vitals.fcp)} (${gradeMs(vitals.fcp, 'fcp')}) · ` +
    `TTFB ${ms(vitals.ttfb)} (${gradeMs(vitals.ttfb, 'ttfb')}) · ` +
    `${vitals.interactions} interactions`
  )
}


/**
 * The attribution as sentences, one per finding.
 *
 * Separate from `formatVitals`, which the gate prints and annotates: appending a clause there would
 * change lines that already have readers, and that test is about the numbers. Here the point is the
 * noun - which script, which image, which element.
 */
export function attributionLines(vitals: VitalsSnapshot): string[] {
  const lines: string[] = []
  const worst = vitals.worstEvent
  if (worst) {
    lines.push(
      `INP ${worst.duration}ms (${worst.kind} on ${worst.target}) = input delay ${worst.delay}ms + handling ${worst.processing}ms + next paint ${worst.presentation}ms`
        + (worst.causedBy ? `, caused by ${worst.causedBy}${worst.frameMs ? ` [${worst.frameMs}ms frame]` : ''}` : ', no long animation frame overlapped it'),
    )
  }
  for (const shift of vitals.clsShifts) {
    if (shift.value <= 0) continue
    const howFar = shift.delta ? ` (${shift.delta.top >= 0 ? 'down' : 'up'} ${Math.abs(shift.delta.top)}px)` : ''
    lines.push(`CLS ${shift.value.toFixed(4)} ${shift.moved}${shift.when ? ` ${shift.when}` : ''}${howFar}: ${shift.why}`)
  }
  const frame = vitals.longFrames[0]
  if (!worst && frame) {
    lines.push(`longest frame ${frame.duration}ms at ${frame.at}ms: ${frame.scripts[0]?.invoker ?? 'no script attributed'}`)
  }
  return lines
}
