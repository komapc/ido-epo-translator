import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Loader2, Copy, CheckCircle, Shuffle, Download, HelpCircle, Server } from 'lucide-react'
import HistoryPanel from './HistoryPanel'
import { useTranslationHistory, type HistoryEntry } from '../hooks/useTranslationHistory'
import { useNeuralTranslator, cachedParts } from '../neural/useNeuralTranslator'
import { PART_MB, partsFor } from '../neural/protocol'
import { LANG_NAME, WIKI, hasApertium, splitDirection, type Direction } from '../langs'
import CompareView, { type Vote } from './CompareView'

type Engine = 'apertium' | 'neural'
type Mode = Engine | 'both'
const ENGINE_KEY = 'translator.engine'
const MODES: readonly (readonly [Mode, string])[] = [['apertium', 'Apertium'], ['neural', 'Neural β'], ['both', 'Compare']]
const enginesFor = (m: Mode): Engine[] => (m === 'both' ? ['apertium', 'neural'] : [m])

/** What the user last asked to translate. `nonce` changes on every Translate click. */
interface TranslateRequest { input: string; direction: Direction; nonce: number }
interface EngineResult extends TranslateRequest { text: string; ok: boolean }

// A result answers a request when it is for the same text and direction. Successful
// results are reused (so switching engines back and forth is instant); a failed one
// only counts for the click that produced it, so clicking Translate again retries.
const answers = (r: EngineResult | undefined, q: TranslateRequest | null): r is EngineResult =>
  !!r && !!q && r.input === q.input && r.direction === q.direction && (r.ok || r.nonce === q.nonce)

const gtag = (...a: unknown[]) => (window as unknown as { gtag?: (...a: unknown[]) => void }).gtag?.(...a)

interface TextTranslatorProps {
  direction: Direction
  /** Language picker and swap button, rendered at the start of the toolbar. */
  languageBar: ReactNode
}

const TextTranslator = ({ direction, languageBar }: TextTranslatorProps) => {
  const [inputText, setInputText] = useState('')
  const [request, setRequest] = useState<TranslateRequest | null>(null)
  const [results, setResults] = useState<Partial<Record<Engine, EngineResult>>>({})
  const [inflight, setInflight] = useState<Record<Engine, boolean>>({ apertium: false, neural: false })
  const [vote, setVote] = useState<{ nonce: number; choice: Vote } | null>(null)
  const nonce = useRef(0)
  const [isLoadingArticle, setIsLoadingArticle] = useState(false)
  const [showEngineHelp, setShowEngineHelp] = useState(false)
  const [copied, setCopied] = useState(false)
  const [useColorMode, setUseColorMode] = useState(true)
  const { history, addEntry, removeEntry, clearAll } = useTranslationHistory()
  // 'apertium' on first render so SSR markup and hydration match; the saved choice is applied after mount.
  const [mode, setMode] = useState<Mode>('apertium')
  const neural = useNeuralTranslator(direction)
  const [srcLang, tgtLang] = splitDirection(direction)
  const apertiumOK = hasApertium(direction)
  // Apertium only covers Ido <-> Esperanto; other pairs are neural-only. The saved
  // choice is kept and applies again when the user returns to Esperanto.
  const effMode: Mode = apertiumOK ? mode : 'neural'

  useEffect(() => {
    let saved: string | null = null
    try { saved = window.localStorage.getItem(ENGINE_KEY) } catch { /* storage disabled */ }
    if (saved === 'neural' || saved === 'both') setMode(saved)
  }, [])

  // A returning visitor with the needed model parts already cached gets them loaded
  // without asking again; anything not cached waits for a click on Download.
  useEffect(() => {
    if (effMode === 'apertium' || neural.status !== 'idle') return
    cachedParts().then((cached) => {
      if (partsFor(direction).every((p) => cached.includes(p))) neural.load()
    })
    // `neural` is a new object each render; only these members matter.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [effMode, direction, neural.status, neural.load])

  // Server mode was chosen (now or on an earlier visit): start the server while the user types.
  useEffect(() => {
    if (effMode !== 'apertium' && neural.backend === 'server') neural.wake()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [effMode, neural.backend, neural.wake])

  const chooseMode = (m: Mode) => {
    setMode(m)
    try { window.localStorage.setItem(ENGINE_KEY, m) } catch { /* storage disabled */ }
  }
  const neuralReady = neural.status === 'ready'
  const neuralBlocked = effMode === 'neural' && !neuralReady
  const busy = enginesFor(effMode).some((e) => inflight[e])

  // The current request, if it belongs to the direction on screen.
  const current = request && request.direction === direction ? request : null
  const shown = (e: Engine) => (answers(results[e], current) ? results[e] : undefined)
  const outputEngine: Engine = effMode === 'neural' ? 'neural' : 'apertium'
  const outputText = effMode === 'both' ? '' : shown(effMode)?.text ?? ''

  // Replace exotic Unicode spaces with normal spaces; collapse runs of spaces (but preserve newlines)
  const normalizeDisplayWhitespace = (text: string): string => {
    if (!text) return ''
    const unicodeSpaces = /[\u00A0\u1680\u2000-\u200A\u202F\u205F\u3000\uFEFF]/g
    let out = text.replace(unicodeSpaces, ' ')
    // Drop the unreliable Apertium "#" generation-failure marker. It is a mix
    // of false positives on correct closed-class words (e.g. La<det>, Kiu<prn>,
    // whose echoed surface form is actually right) and honest gaps lt-proc
    // cannot tell apart, so we hide it everywhere while keeping "*" (unknown)
    // and "@" (bidix gap). This used to be done by a `sed s/#//g` stage inside
    // the apertium mode; it now lives here so the shared, upstreamable
    // ido-epo mode stays a pure apertium/lttoolbox/cg pipeline.
    out = out.replace(/#/g, '')
    // Collapse multiple spaces (not newlines) to a single space
    out = out.replace(/[ \t]+/g, ' ')
    // Collapse more than two consecutive newlines to two
    out = out.replace(/\n{3,}/g, '\n\n')
    return out.trim()
  }

  // Calculate translation quality score (percentage of correctly translated words)
  // Only count * (unknown) words as errors
  const calculateQualityScore = (text: string): number => {
    text = normalizeDisplayWhitespace(text)
    if (!text.trim()) return 0
    const words = text.split(/\s+/)
    const totalWords = words.length
    const errorWords = words.filter(word => word.includes('*')).length
    const correctWords = totalWords - errorWords
    return Math.round((correctWords / totalWords) * 100)
  }

  const qualityScore = calculateQualityScore(outputText)
  const hasMarks = /[*@]/.test(outputText)

  // Parse output text and apply color coding
  const renderColoredOutput = (text: string) => {
    if (!text) return null
    const normalized = normalizeDisplayWhitespace(text)
    // Split into paragraphs first, then process words within each
    const paragraphs = normalized.split(/\n\n+/)
    return paragraphs.map((para, pIdx) => {
      const lines = para.split(/\n/)
      const renderedLines = lines.map((line, lIdx) => {
        const segments = line.split(/(\s+)/)
        const renderedSegments = segments.map((segment, sIdx) => {
          if (/^\s+$/.test(segment)) return ' '
          const hasUnknown = segment.includes('*')
          const hasGenError = segment.includes('@')
          if (useColorMode) {
            const clean = segment.replace(/[*#@]/g, '')
            if (!hasUnknown && !hasGenError) return clean
            let colorClass = 'text-white'
            if (hasUnknown) colorClass = 'text-red-400 font-semibold'
            else if (hasGenError) colorClass = 'text-orange-400 font-semibold'
            return <span key={sIdx} className={`${colorClass} inline`}>{clean}</span>
          }
          return segment
        })
        return <span key={lIdx}>{renderedSegments}{lIdx < lines.length - 1 && <br />}</span>
      })
      return <p key={pIdx} className="mb-2 last:mb-0">{renderedLines}</p>
    })
  }

  const handleRandomArticle = async () => {
    setIsLoadingArticle(true)
    try {
      const wiki = WIKI[srcLang]
      const res = await fetch(`https://${wiki}.wikipedia.org/api/rest_v1/page/random/summary`)
      const data = await res.json()
      const text = [data.title, data.extract].filter(Boolean).join('\n\n')
      setInputText(text)
      setRequest(null)
    } catch (error) {
      console.error('Wikipedia fetch error:', error)
    } finally {
      setIsLoadingArticle(false)
    }
  }

  const translateWith = async (engine: Engine, q: TranslateRequest): Promise<{ text: string; ok: boolean }> => {
    if (engine === 'neural') {
      try {
        return { text: await neural.translate(q.input, q.direction), ok: true }
      } catch (error) {
        console.error('Neural translation error:', error)
        const msg = neural.backend === 'server' && error instanceof Error ? error.message : 'neural translation failed'
        return { text: `Error: ${msg}`, ok: false }
      }
    }
    try {
      // Use API endpoint (Cloudflare Worker for Pages, local for dev)
      const endpoint = import.meta.env.VITE_API_URL || '/api/translate'
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: q.input, direction: q.direction }),
      })
      const data = await response.json()
      if (data.translation) return { text: data.translation, ok: true }
      return { text: response.status === 413 && data.error ? `Error: ${data.error}` : 'Translation failed', ok: false }
    } catch (error) {
      console.error('Translation error:', error)
      return { text: 'Error: Could not connect to translation service', ok: false }
    }
  }

  const run = async (engine: Engine, q: TranslateRequest) => {
    setInflight((f) => ({ ...f, [engine]: true }))
    const { text, ok } = await translateWith(engine, q)
    setResults((r) => ({ ...r, [engine]: { ...q, text, ok } }))
    setInflight((f) => ({ ...f, [engine]: false }))
    if (ok) {
      addEntry({ direction: q.direction, input: q.input, output: text, engine })
      // GA4 (live once the shared consent script loads GA): direction, size and engine, never the text itself
      gtag('event', 'translate', { direction: q.direction, chars: q.input.length, engine, mode: effMode })
    }
  }

  // Run every engine the current mode shows that has no answer for the current
  // request yet. This also covers switching engines after translating (the new
  // engine translates the same text) and the neural model finishing its download
  // while "Compare both" is waiting for it.
  useEffect(() => {
    if (!current) return
    for (const e of enginesFor(effMode)) {
      if (e === 'apertium' && !hasApertium(current.direction)) continue
      if (inflight[e] || answers(results[e], current)) continue
      if (e === 'neural' && !neuralReady) continue
      run(e, current)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current, effMode, neuralReady, inflight, results])

  const handleTranslate = () => {
    if (!inputText.trim()) return
    setRequest({ input: inputText, direction, nonce: ++nonce.current })
  }

  const handleVote = (choice: Vote) => {
    if (!current) return
    setVote({ nonce: current.nonce, choice })
    gtag('event', 'compare_vote', { direction, choice, chars: current.input.length })
  }

  const handleCopy = async () => {
    await navigator.clipboard.writeText(outputText)
    setCopied(true)
    setTimeout(() => setCopied(false), 2000)
  }

  const handleRestore = (entry: HistoryEntry) => {
    const engine: Engine = entry.engine ?? 'apertium'
    const q = { input: entry.input, direction: entry.direction, nonce: ++nonce.current }
    setInputText(entry.input)
    setResults((r) => ({ ...r, [engine]: { ...q, text: entry.output, ok: true } }))
    setRequest(q)
    if (apertiumOK && mode !== 'both' && mode !== engine) chooseMode(engine)
  }

  const label = 'text-xs font-semibold uppercase tracking-wider text-white/60'

  return (
    <>
    {/* Toolbar: direction on the left, engine on the right */}
    <div className="flex flex-wrap items-center justify-between gap-3 mb-3">
      {languageBar}
      <div className="flex items-center gap-1">
        <div className="inline-flex bg-white/10 rounded-lg p-1 text-sm" role="radiogroup" aria-label="Translation engine">
          {MODES.map(([value, name]) => {
            const off = !apertiumOK && value !== 'neural'
            return (
              <button
                key={value}
                role="radio"
                aria-checked={effMode === value}
                disabled={off}
                onClick={() => chooseMode(value)}
                title={off ? 'Apertium covers Ido ↔ Esperanto only' : undefined}
                className={`px-3 py-1 rounded-md transition-all disabled:opacity-40 disabled:cursor-not-allowed ${
                  effMode === value ? 'bg-white/25 text-white font-medium shadow-xs' : 'text-white/70 hover:text-white hover:bg-white/10'
                }`}
              >
                {name}
              </button>
            )
          })}
        </div>
        <button
          onClick={() => setShowEngineHelp((v) => !v)}
          aria-expanded={showEngineHelp}
          aria-controls="engine-help"
          aria-label="What is the difference between the engines?"
          title="What is the difference between the engines?"
          className="p-1.5 rounded-full text-white/60 hover:text-white hover:bg-white/10 transition-all"
        >
          <HelpCircle className="w-4 h-4" />
        </button>
      </div>
    </div>
        {showEngineHelp && (
          <div id="engine-help" className="mb-3 p-3 rounded-lg bg-white/10 border border-white/15 text-sm text-white/85 space-y-2">
            <p>
              <b>Apertium (rules)</b> runs on our server. It uses a dictionary and grammar rules, so it is fast and
              predictable, and words it does not know are marked with <code>*</code>. It can sound stiff.
            </p>
            <p>
              <b>Neural β</b> is NLLB-200 (600M), fine-tuned on Ido–Esperanto sentence pairs. By default it runs
              entirely in your browser after a one-time download ({PART_MB.base} MB from Ido, plus {PART_MB.ido} MB
              to write Ido), so your text never leaves your device. If you would rather not download it, you can
              choose to run the same model on our server: your text is then sent to it for translation, and is not
              stored or logged. For Ido ↔ Esperanto, on our held-out test set it scores chrF 73
              against 65 for Apertium. Ido ↔ English, Spanish, French and German are <b>experimental</b>: into Ido
              they go through Esperanto. It works best on everyday sentences; it can make up or change words, so
              check names, numbers and rare terms. It translates one sentence at a time, and the first run after
              loading is slower.
            </p>
            <p>
              <b>Compare both</b> shows the two translations sentence by sentence, with the words that differ
              highlighted. Each engine's result is kept, so switching engines does not translate the same text twice.
            </p>
            <p>
              <a className="underline" href="/about-en#neural">More about the neural engine</a> ·{' '}
              <a className="underline" href="https://huggingface.co/komapc/nllb-ido-multi-onnx" target="_blank" rel="noopener noreferrer">
                model card
              </a>
            </p>
          </div>
        )}

    <div className="grid md:grid-cols-2 gap-4">
      {/* Input Panel */}
      <div className="bg-white/10 backdrop-blur-xs rounded-xl p-4 sm:p-5 shadow-xl">
        <div className="flex justify-between items-center mb-2 min-h-8">
          <h2 className={label}>{LANG_NAME[srcLang]}</h2>
          <button
            onClick={handleRandomArticle}
            disabled={isLoadingArticle}
            className="flex items-center gap-1.5 px-2.5 py-1 text-white/70 hover:text-white hover:bg-white/10 disabled:opacity-50 disabled:cursor-not-allowed text-sm rounded-md transition-all"
            title={`Load random ${LANG_NAME[srcLang]} Wikipedia article`}
          >
            {isLoadingArticle ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : (
              <Shuffle className="w-4 h-4" />
            )}
            Random article
          </button>
        </div>
        <textarea
          value={inputText}
          onChange={(e) => setInputText(e.target.value)}
          onKeyDown={(e) => {
            // Ctrl/Cmd+Enter translates, like most translator sites
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
              e.preventDefault()
              if (!busy && inputText.trim() && !neuralBlocked) handleTranslate()
            }
          }}
          placeholder={`Enter ${LANG_NAME[srcLang]} text here...`}
          className="w-full h-36 sm:h-64 p-4 bg-white/5 border border-white/20 rounded-lg text-white text-[15px] leading-7 placeholder-white/50 focus:outline-hidden focus:ring-2 focus:ring-purple-400 resize-none"
          data-gramm="false"
          aria-label="Input text to translate"
        />
        {!apertiumOK && (
          <p className="mt-3 text-sm text-white/70">
            {LANG_NAME[srcLang]} → {LANG_NAME[tgtLang]} is experimental and neural-only: Apertium covers Ido ↔ Esperanto.
          </p>
        )}
        {effMode !== 'apertium' && !neuralReady && (
          <div className="mt-3 p-3 rounded-lg bg-white/5 border border-white/15 text-sm text-white/85">
            {neural.status === 'loading' ? (
              <>
                <div className="flex items-center gap-2 mb-2">
                  <Loader2 className="w-4 h-4 animate-spin" />
                  {neural.progress.total
                    ? `Downloading the model… ${Math.round(neural.progress.loaded / 1e6)} / ${Math.round(neural.progress.total / 1e6)} MB`
                    : 'Starting…'}
                </div>
                <progress
                  className="w-full h-2 accent-purple-500"
                  max={1}
                  value={neural.progress.total ? neural.progress.loaded / neural.progress.total : 0}
                />
              </>
            ) : (
              <>
                <p className="mb-2">
                  Neural β runs <b>in your browser</b>: your text stays on your device.{' '}
                  {neural.onlyIdoMissing
                    ? <>Writing Ido needs one more part of the model (~{neural.missingMB} MB, cached).</>
                    : <>One-time download, ~{neural.missingMB} MB, cached by the browser.</>}{' '}
                  <a className="underline" href="/about-en#neural">Learn more</a>
                </p>
                {neural.status === 'error' && <p className="mb-2 text-orange-300">Loading failed: {neural.error}</p>}
                <div className="flex flex-wrap gap-2">
                  <button
                    onClick={neural.load}
                    className="flex items-center gap-2 px-3 py-1.5 bg-white/15 hover:bg-white/25 text-white rounded-lg transition-all"
                  >
                    <Download className="w-4 h-4" />
                    Download model (~{neural.missingMB} MB)
                  </button>
                  <button
                    onClick={() => neural.setBackend('server')}
                    className="flex items-center gap-2 px-3 py-1.5 bg-white/5 hover:bg-white/15 border border-white/20 text-white rounded-lg transition-all"
                  >
                    <Server className="w-4 h-4" />
                    Use our server instead
                  </button>
                </div>
                <p className="mt-2 text-white/60">
                  Our server: no download, but your text is sent to it (Google Cloud); it is not stored or logged.
                  Waking up can take ~30 s.
                </p>
              </>
            )}
          </div>
        )}
        {effMode !== 'apertium' && neural.backend === 'server' && (
          <p className="mt-3 text-sm text-white/70">
            {neural.waking
              ? <><Loader2 className="inline w-4 h-4 animate-spin mr-1" />Waking up the neural server (up to ~30 s)…</>
              : 'Neural β runs on our server: your text is sent to it for translation, not stored or logged.'}{' '}
            <button className="underline" onClick={() => neural.setBackend('browser')}>Run it in my browser instead</button>
          </p>
        )}
        <button
          onClick={handleTranslate}
          disabled={busy || !inputText.trim() || neuralBlocked}
          className="mt-3 w-full py-3 bg-purple-600 hover:bg-purple-500 disabled:opacity-50 disabled:hover:bg-purple-600 disabled:cursor-not-allowed text-white font-semibold rounded-lg shadow-lg shadow-purple-900/30 transition-all flex items-center justify-center gap-2"
          aria-label="Translate text"
          title="Ctrl+Enter"
        >
          {busy ? (
            <>
              <Loader2 className="w-5 h-5 animate-spin" />
              {inflight.neural && neural.backend === 'server' && neural.waking ? 'Waking up the server…' : 'Translating...'}
            </>
          ) : (
            'Translate'
          )}
        </button>
      </div>

      {/* Output Panel */}
      <div className="bg-white/10 backdrop-blur-xs rounded-xl p-4 sm:p-5 shadow-xl">
        <div className="flex justify-between items-center mb-2 min-h-8">
          <div className="flex items-center gap-3">
            <h2 className={label}>
              {LANG_NAME[tgtLang]}
            </h2>
            {effMode !== 'both' && busy && <Loader2 className="w-5 h-5 animate-spin text-white/70" />}
            {outputText && outputEngine === 'neural' && (
              <div
                className="px-2 py-0.5 rounded-full text-xs font-medium bg-purple-500/20 text-purple-200"
                title={neural.backend === 'server' ? 'Translated by the neural model on our server' : 'Translated by the neural model in your browser'}
              >
                Neural β
              </div>
            )}
            {outputText && outputEngine === 'apertium' && (
              <div 
                className={`px-2 py-0.5 rounded-full text-xs font-medium whitespace-nowrap ${
                  qualityScore >= 95 
                    ? 'bg-green-500/20 text-green-300' 
                    : qualityScore >= 80 
                    ? 'bg-yellow-500/20 text-yellow-300' 
                    : 'bg-red-500/20 text-red-300'
                }`}
                title="Translation quality: percentage of words correctly translated (excludes red/unknown words)"
              >
                Score: {qualityScore}%
              </div>
            )}
          </div>
          {outputText && effMode !== 'both' && (
            <button
              onClick={handleCopy}
              className="p-1.5 text-white/70 hover:text-white hover:bg-white/10 rounded-md transition-all"
              aria-label="Copy translation to clipboard"
              title="Copy"
            >
              {copied ? (
                <CheckCircle className="w-4 h-4 text-green-400" />
              ) : (
                <Copy className="w-4 h-4" />
              )}
            </button>
          )}
        </div>
        {effMode === 'both' ? (
          <CompareView
            apertium={shown('apertium')?.ok ? normalizeDisplayWhitespace(shown('apertium')!.text) : shown('apertium')?.text ?? null}
            neural={shown('neural')?.text ?? null}
            apertiumPending={!!current && inflight.apertium}
            neuralPending={!!current && inflight.neural}
            neuralUnavailable={!neuralReady}
            vote={vote && current && vote.nonce === current.nonce ? vote.choice : null}
            onVote={handleVote}
          />
        ) : (<>
        {outputText && outputEngine === 'apertium' && hasMarks && (
          <div className="mb-2 flex flex-wrap items-center gap-x-2 gap-y-1">
            <label className="flex items-center gap-2 cursor-pointer text-white/80 text-sm whitespace-nowrap">
              <input
                type="checkbox"
                checked={!useColorMode}
                onChange={(e) => setUseColorMode(!e.target.checked)}
                className="w-4 h-4 rounded-sm border-white/20 bg-white/10 text-purple-600 focus:ring-2 focus:ring-purple-500"
                aria-label="Toggle symbol display mode"
              />
              Show symbols (*@)
            </label>
            <div className="ml-auto flex items-center gap-3 text-xs text-white/70 whitespace-nowrap">
              <span className="flex items-center gap-1">
                <span className="w-3 h-3 bg-red-400 rounded-sm"></span>
                Unknown
              </span>
              <span className="flex items-center gap-1">
                <span className="w-3 h-3 bg-orange-400 rounded-sm"></span>
                Generation error
              </span>
            </div>
          </div>
        )}
        <div className="w-full min-h-36 sm:h-64 p-4 bg-white/5 border border-white/20 rounded-lg text-white overflow-y-auto whitespace-normal break-normal font-sans leading-7 text-[15px]" data-gramm="false">
          {outputText ? (
            outputEngine === 'neural'
              ? <p className="whitespace-pre-wrap">{outputText}</p>
              : renderColoredOutput(outputText)
          ) : (
            <span className="text-white/50">Translation will appear here...</span>
          )}
        </div>
        </>)}
      </div>
    </div>
    <HistoryPanel
      entries={history.filter(e => e.direction === direction)}
      onRestore={handleRestore}
      onRemove={removeEntry}
      onClear={clearAll}
    />
    </>
  )
}

export default TextTranslator

