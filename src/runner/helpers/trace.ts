import { gunzipSync } from 'node:zlib'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
/**
 * The slice of a DevTools-protocol session this file uses. Playwright's `CDPSession` and puppeteer's both
 * fit it, so the trace works whichever driver opened the page: the survey runs on puppeteer-core, the
 * journeys on Playwright. Method syntax on purpose - it lets the drivers' stricter, generic signatures
 * satisfy these loose ones.
 */
export type CdpSessionLike = {
  send(method: string, params?: Record<string, unknown>): Promise<unknown>
  once(event: string, handler: (event: { stream?: string; dataLossOccurred: boolean }) => void): unknown
  detach(): Promise<unknown>
}

/**
 * A Chrome performance trace of a journey, saved to a file DevTools can open.
 *
 * This is not Playwright's own trace viewer (`--trace on`, `playwright show-trace`), which records
 * actions, snapshots and network for debugging the *test*. What gets opened here is Chrome DevTools >
 * Performance > "Load performance profile", which shows the main-thread flame chart: script
 * evaluation, event handlers, style, layout, paint. That is the only view that answers "what was the
 * browser doing during those 400 ms".
 *
 * There is no driver API for it, so this is the DevTools protocol: the caller opens a session (puppeteer's
 * `page.createCDPSession()`, Playwright's `context.newCDPSession(page)`), Chrome's `Tracing` domain streams the recording
 * back as a file handle, and the `IO` domain reads that handle in chunks. No extra dependency,
 * nothing installed, nothing uploaded.
 *
 * A trace is heavy - several megabytes and a measurable CPU cost per page - so the survey records one
 * per journey and keeps the file only where the journey was actually bad.
 */

/**
 * The categories the Performance panel needs, and nothing else.
 *
 * Measured on this machine (one `/products` journey, Playwright's Chromium 159) rather than picked
 * from a list: the wider set these came from cost 13.4 MB on the same journey and 53.9 MB on the
 * homepage, which is not survivable across a 147-row census.
 *
 *   - `devtools.timeline` is the flame chart itself: FunctionCall, EventDispatch, UpdateLayoutTree,
 *     Layout, Paint, AnimationFrame, each with the file and line the browser was in.
 *   - `disabled-by-default-devtools.timeline` is not optional noise: it is the only category that
 *     emits `TracingStartedInBrowser` and `RunTask`, which is how DevTools builds the process tree
 *     and the main-thread task bars. Without it the panel opens on an empty timeline.
 *   - `disabled-by-default-devtools.timeline.frame` adds `BeginFrame` / `Commit`, the frame
 *     boundaries a long animation frame has to be read against.
 *   - `v8` gives the garbage collections that show up between tasks.
 *   - `blink.user_timing`, `user_timing`, `latencyInfo` and `RendererScheduler` are cheap and carry
 *     the marks and the input-latency stages INP is measured from.
 *
 * Deliberately left out, each one measured as pure bulk: `toplevel` (browser-process mojo and watcher
 * events, +2.9 MB), `blink` (compositor and paint-record plumbing, +1.1 MB), `benchmark`,
 * `v8.execute` (duplicates `FunctionCall`), and `disabled-by-default-devtools.timeline.stack`.
 * The stack category was tried twice, including with `traceConfig.enableSampling`, and produced no
 * `Sample` events at all - and `traceConfig` cannot be combined with `categories`, so chasing JS call
 * stacks would mean giving up the timeline for no measured gain. The panel gets the DevTools timeline;
 * the function names this run reports come from Long Animation Frames instead.
 */
const TRACE_CATEGORIES = [
  'devtools.timeline',
  'disabled-by-default-devtools.timeline',
  'disabled-by-default-devtools.timeline.frame',
  'v8',
  'blink.user_timing',
  'user_timing',
  'latencyInfo',
  'RendererScheduler',
].join(',')

/** Chrome base64-encodes each read separately, so a chunk length divisible by 3 needs no padding. */
const READ_BYTES = 3 * 65536

/** Asked for as gzip because a trace is text: 5.4 MB of JSON arrives as 0.37 MB, 15x less to read. */
const GZIP_MAGIC = Buffer.from([0x1f, 0x8b])

const STOP_TIMEOUT_MS = 90_000

export type TraceOutcome = {
  /** Bytes written to `file`; 0 when there was no file to write. */
  bytes: number
  /**
   * Bytes of trace Chrome produced, saved or not. Discarded traces are still paid for, and a run that
   * throws away forty of them is worth seeing in the summary before someone decides to keep them.
   */
  captured: number
  /**
   * Bytes actually read off the CDP stream - the trace gzip'd. This is the number that says what
   * tracing a whole census costs in wall time, which the decoded size hides.
   */
  wire: number
  /** Why there is no usable trace. A failed trace is a note on the row, never a failed test. */
  error: string | null
}

export type ChromeTrace = {
  /**
   * Stops the recording. Writes the trace to `file` when one is given, otherwise reads and discards
   * the stream - Chrome holds it open until it is drained, so "we did not want it" still has to read
   * it to clean up properly.
   */
  finish(file?: string | null): Promise<TraceOutcome>
}

/**
 * Starts tracing. Returns null when no CDP session can be opened (Firefox, WebKit), so a caller can run
 * the same journey either way.
 */
export async function startChromeTrace(openSession: () => Promise<CdpSessionLike>): Promise<ChromeTrace | null> {
  let cdp: CdpSessionLike
  try {
    cdp = await openSession()
  } catch {
    return null
  }

  // Registered before `Tracing.start`, because a short journey can finish before the caller has had
  // a chance to await anything. The handle arrives on `tracingComplete`, which only fires after
  // `Tracing.end`.
  const completed = new Promise<{ handle: string | null; lost: boolean }>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no tracingComplete within ${STOP_TIMEOUT_MS / 1000}s`)), STOP_TIMEOUT_MS)
    cdp.once('Tracing.tracingComplete', (event) => {
      clearTimeout(timer)
      resolve({ handle: event.stream ?? null, lost: event.dataLossOccurred })
    })
  })
  // Nothing may fail the journey, and a journey that throws before `finish` would leave this
  // rejection unobserved. Swallow it here; `finish` reports the failure instead.
  completed.catch(() => null)

  try {
    await cdp.send('Tracing.start', {
      categories: TRACE_CATEGORIES,
      transferMode: 'ReturnAsStream',
      streamCompression: 'gzip',
      bufferUsageReportingInterval: 5_000,
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return {
      async finish() {
        return { bytes: 0, captured: 0, wire: 0, error: `Tracing.start failed: ${message}` }
      },
    }
  }

  let done = false
  return {
    async finish(file = null) {
      if (done) return { bytes: 0, captured: 0, wire: 0, error: 'the trace was already stopped' }
      done = true
      const target = file ? path.resolve(file) : null
      try {
        await cdp.send('Tracing.end')
        const { handle, lost } = await completed

        if (!handle) {
          await cdp.detach().catch(() => null)
          return { bytes: 0, captured: 0, wire: 0, error: lost ? 'Chrome dropped trace events (ring buffer overflow)' : 'Chrome returned no trace stream' }
        }

        const chunks: Buffer[] = []
        let wire = 0
        for (;;) {
          const read = (await cdp.send('IO.read', { handle, size: READ_BYTES })) as { data: string; base64Encoded?: boolean; eof: boolean }
          const body = Buffer.from(read.data, read.base64Encoded ? 'base64' : 'utf8')
          chunks.push(body)
          wire += body.length
          if (read.eof) break
        }
        await cdp.send('IO.close', { handle }).catch(() => null)
        // Decode when Chrome gzip'd the stream, so what reaches disk is always plain JSON: that is the
        // format DevTools' "Load performance profile" is known to accept, and a kept trace is a file
        // someone else has to open without reading this comment first.
        const streamed = Buffer.concat(chunks, wire)
        const trace = streamed.subarray(0, 2).equals(GZIP_MAGIC) ? gunzipSync(streamed) : streamed
        const captured = trace.length

        if (!target) {
          await cdp.detach().catch(() => null)
          return { bytes: 0, captured, wire, error: null }
        }

        await mkdir(path.dirname(target), { recursive: true })
        await writeFile(target, trace)
        await cdp.detach().catch(() => null)
        return { bytes: trace.length, captured, wire, error: null }
      } catch (error) {
        await cdp.detach().catch(() => null)
        return { bytes: 0, captured: 0, wire: 0, error: error instanceof Error ? error.message : String(error) }
      }
    },
  }
}

/** Human size for a console line and a dashboard cell: traces are measured in megabytes, not rows. */
export function formatTraceSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}
