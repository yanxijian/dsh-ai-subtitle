window.__ModuleLoader__.load({
  id: 'dsh-ai-subtitle',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useRef, useState } = React

    const TAB_ID = 'dsh-ai-subtitle/studio'
    const TAB_KIND = 'subtitle-studio'
    const PANEL_ID = 'subtitle-studio-panel'
    const API = '/dsh-ai-subtitle/api'
    // Bump whenever the bundle needs to be distinguishable in the running page.
    const BUILD = 'ui-2027-01-02f'
    function trace(message) {
      try {
        const payload = JSON.stringify({ msg: String(message).slice(0, 300) })
        fetch(API + '/debug', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: payload,
          keepalive: true,
        }).catch(() => {})
      } catch {
        // diagnostics only
      }
    }

    const shortPath = (value) => String(value || "").split(/[\\/]/).filter(Boolean).pop() || String(value || "")
    const clipTime = (value) => {
      const total = Math.max(0, Number(value) || 0)
      return String(Math.floor(total / 60)).padStart(2, '0') + ':' + (total % 60).toFixed(2).padStart(5, '0')
    }
    const clipKeyFor = (dir, start, end) => String(dir || '') + '|' + Number(start).toFixed(3) + '|' + Number(end).toFixed(3) + '|0.8'

    const MOUNT_GUARD = { start: 0, count: 0 }
    /** Stop rendering when the panel is remounted in a loop, which freezes the page. */
    function mountAllowed() {
      const now = Date.now()
      // Only a real remount loop (tens of mounts per second) should trip this;
      // the panel legitimately mounts once per entry point and on tab switches.
      if (!MOUNT_GUARD.start || now - MOUNT_GUARD.start > 1000) {
        MOUNT_GUARD.start = now
        MOUNT_GUARD.count = 0
      }
      MOUNT_GUARD.count += 1
      return MOUNT_GUARD.count <= 40
    }

    try {
      window.addEventListener('error', (event) => {
        trace('window.error: ' + (event && event.message ? event.message : 'unknown'))
      })
      window.addEventListener('unhandledrejection', (event) => {
        const reason = event && event.reason
        trace('window.rejection: ' + String(reason && reason.message ? reason.message : reason))
      })
      trace('bundle:init')
    } catch {
      // diagnostics must never break the bundle
    }


    const tokens = {
      text: 'var(--dsw-alias-text-primary, inherit)',
      muted: 'var(--dsw-alias-text-secondary, rgba(127,127,127,0.9))',
      panel: 'var(--dsw-alias-bg-secondary, rgba(127,127,127,0.08))',
      border: 'var(--dsw-alias-border-secondary, rgba(127,127,127,0.25))',
      accent: 'var(--dsw-alias-text-link, #3d6ef2)',
      danger: 'var(--dsw-alias-text-danger, #d0453e)',
      ok: 'var(--dsw-alias-text-success, #2e9e5b)',
      info: '#3d7bfd',
      warn: '#c9910a',
    }

    async function callApi(path, init) {
      const options = { method: 'GET', ...init }
      if (options.body) {
        options.headers = { 'content-type': 'application/json', ...(options.headers || {}) }
      }
      const response = await fetch(API + path, options)
      const text = await response.text()
      try {
        const parsed = JSON.parse(text)
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          // Keep the transport status out of JSON.stringify snapshots while
          // letting callers distinguish a definitive 4xx from a transient 5xx.
          Object.defineProperty(parsed, 'httpStatus', { value: response.status, enumerable: false })
        }
        return parsed
      } catch {
        return { error: text || response.statusText, httpStatus: response.status }
      }
    }

    const JOB_POLL_MS = 2000
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

    /**
     * Poll a server job until it is terminal or the server gives a definitive
     * answer. Network failures and 5xx/429 responses leave the job running on
     * the server, so keep polling instead of detaching the UI from it.
     */
    async function waitForJob(jobId, { onProgress, onTransient } = {}) {
      for (;;) {
        await wait(JOB_POLL_MS)
        let job
        try {
          job = await callApi('/job?id=' + encodeURIComponent(jobId))
        } catch (error) {
          if (onTransient) onTransient(String(error && error.message ? error.message : error))
          continue
        }
        if (!job || typeof job !== 'object') {
          if (onTransient) onTransient('任务状态响应异常')
          continue
        }
        if (job.error && !job.status) {
          const status = Number(job.httpStatus)
          const definitive = /^unknown job$/i.test(String(job.error))
            || (status >= 400 && status < 500 && status !== 408 && status !== 429)
          if (definitive) return { status: 'failed', error: String(job.error), pollError: true }
          if (onTransient) onTransient(String(job.error))
          continue
        }
        if (job.status === 'done' || job.status === 'failed' || job.status === 'cancelled') return job
        if (job.status === 'running') {
          if (onProgress) onProgress(job)
          continue
        }
        if (onTransient) onTransient('任务状态响应异常')
      }
    }

    const label = { font: 'inherit', padding: '6px 10px', borderRadius: 8, cursor: 'pointer', minHeight: 32, boxSizing: 'border-box' }
    const button = { ...label, className: 'subs-btn', border: '1px solid ' + tokens.border, borderColor: tokens.border, fontWeight: 400, background: 'transparent', color: tokens.text }
    const primary = { ...button, className: 'subs-btn subs-btn-primary', borderColor: tokens.accent, color: tokens.accent, fontWeight: 600 }
    const dangerButton = { ...button, className: 'subs-btn subs-btn-danger', color: tokens.danger, borderColor: tokens.danger }
    const quietButton = { ...button, className: 'subs-btn subs-btn-quiet', color: tokens.muted }

    /**
     * Button with hover/press feedback computed in React state, so the effect does
     * not depend on a stylesheet being injected or on class names surviving.
     */
    function B(props) {
      const { style, className, children, disabled, onClick, ...rest } = props || {}
      const [hover, setHover] = useState(false)
      const [press, setPress] = useState(false)
      const base = style || {}
      const veil = disabled
        ? 'transparent'
        : press
          ? 'var(--subs-press, rgba(127, 127, 127, 0.28))'
          : hover
            ? 'var(--subs-hover, rgba(127, 127, 127, 0.16))'
            : 'transparent'
      const handleClick = (event) => {
        setPress(false)
        // A mouse-clicked button stays focused in browsers. Combined with the
        // focus-driven hover state below, that made toolbar buttons look
        // highlighted after an editing toggle. Clear mouse focus, but keep
        // keyboard focus (detail === 0) so keyboard navigation stays visible.
        if (event && event.detail > 0) {
          setHover(false)
          if (event.currentTarget && typeof event.currentTarget.blur === 'function') event.currentTarget.blur()
        }
        if (onClick) onClick(event)
      }
      return h('button',
        {
          ...rest,
          className,
          disabled,
          onClick: handleClick,
          style: { ...base, backgroundColor: veil, transition: 'background-color 120ms ease' },
          onMouseEnter: () => setHover(true),
          onMouseLeave: () => {
            setHover(false)
            setPress(false)
          },
          onMouseDown: () => setPress(true),
          onMouseUp: () => setPress(false),
          onFocus: () => setHover(true),
          onBlur: () => {
            setHover(false)
            setPress(false)
          },
        },
        children,
      )
    }
        const STYLE_SHEET = `
      .subs-scope input:focus,
      .subs-scope input:focus-visible {
        outline: none;
        box-shadow: none;
        border-color: var(--dsw-alias-text-link, #3d6ef2) !important;
      }
      .subs-scope {
        /* Neutral veil instead of coloured fills: it mixes the current text colour,
           so a dark skin lightens on hover while a light skin darkens. */
        --subs-hover: rgba(127, 127, 127, 0.16);
        --subs-press: rgba(127, 127, 127, 0.28);
      }
      .subs-scope,
      .subs-scroll {
        /* Match the current DSH foreground so the thumb adapts to light/dark skins. */
        --subs-scrollbar: rgba(127, 127, 127, 0.38);
        --subs-scrollbar-hover: rgba(127, 127, 127, 0.62);
        scrollbar-width: thin;
        scrollbar-color: var(--subs-scrollbar) transparent;
      }
      @supports (color: color-mix(in srgb, red, blue)) {
        .subs-scope {
          --subs-hover: color-mix(in srgb, var(--dsw-alias-text-primary, #8a8a8a) 10%, transparent);
          --subs-press: color-mix(in srgb, var(--dsw-alias-text-primary, #8a8a8a) 20%, transparent);
        }
        .subs-scope,
        .subs-scroll {
          --subs-scrollbar: color-mix(in srgb, var(--dsw-alias-text-primary, #8a8a8a) 30%, transparent);
          --subs-scrollbar-hover: color-mix(in srgb, var(--dsw-alias-text-primary, #8a8a8a) 52%, transparent);
        }
      }
      .subs-scope::-webkit-scrollbar,
      .subs-scroll::-webkit-scrollbar { width: 10px; height: 10px; }
      .subs-scope::-webkit-scrollbar-track,
      .subs-scroll::-webkit-scrollbar-track { background: transparent; }
      .subs-scope::-webkit-scrollbar-thumb,
      .subs-scroll::-webkit-scrollbar-thumb {
        background-color: var(--subs-scrollbar);
        border: 2px solid transparent;
        background-clip: content-box;
        border-radius: 999px;
      }
      .subs-scope::-webkit-scrollbar-thumb:hover,
      .subs-scroll::-webkit-scrollbar-thumb:hover { background-color: var(--subs-scrollbar-hover); }
      .subs-scope::-webkit-scrollbar-corner,
      .subs-scroll::-webkit-scrollbar-corner { background: transparent; }
      .subs-btn:focus-visible {
        outline: 2px solid var(--dsw-alias-text-link, #3d7bfd);
        outline-offset: 2px;
      }
      .subs-btn:disabled {
        opacity: 0.45;
        cursor: not-allowed;
      }
      .subs-badge {
        transition: background-color 120ms ease;
      }
      .subs-badge:hover {
        background-color: var(--subs-hover);
      }
      .subs-overlay { animation: subs-fade 120ms ease-out; }
      .subs-modal { animation: subs-pop 140ms cubic-bezier(0.2, 0.9, 0.3, 1.1); }
      @keyframes subs-fade { from { opacity: 0 } to { opacity: 1 } }
      @keyframes subs-pop { from { opacity: 0; transform: translateY(6px) scale(0.98) } to { opacity: 1; transform: none } }
    `

    const input = {
      width: '100%',
      boxSizing: 'border-box',
      padding: '6px 8px',
      borderRadius: 8,
      border: '1px solid ' + tokens.border,
      background: 'transparent',
      color: tokens.text,
      font: 'inherit',
      userSelect: 'text',
      WebkitUserSelect: 'text',
    }
    const card = {
      border: '1px solid ' + tokens.border,
      borderRadius: 10,
      padding: 10,
      marginBottom: 10,
      background: tokens.panel,
    }
    const sectionTitle = { fontSize: 12, fontWeight: 600, color: tokens.muted, marginBottom: 6 }
    const code = { fontSize: 11, color: tokens.muted, wordBreak: 'break-all', fontFamily: 'ui-monospace, monospace', userSelect: 'text', WebkitUserSelect: 'text', cursor: 'text' }

    function Modal({ title, subtitle, children, actions, onClose, width, height, inlineActions, scrollPaddingRight = 0 }) {
      return h(
        'div',
        {
          role: 'dialog',
          'aria-modal': 'true',
          className: 'subs-overlay',
          onClick: onClose,
          style: {
            position: 'fixed',
            inset: 0,
            zIndex: 2000,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: 16,
            background: 'rgba(0,0,0,0.45)',
          },
        },
        h(
          'div',
          {
            onClick: (event) => event.stopPropagation(),
            className: 'subs-modal',
            style: {
              width: width || 'min(440px, 100%)',
              height: height || undefined,
              maxHeight: height ? undefined : '80vh',
              display: 'flex',
              flexDirection: 'column',
              overflow: 'hidden',
              background: 'var(--dsw-alias-bg-primary, #1b1f27)',
              border: '1px solid ' + tokens.border,
              borderRadius: 12,
              padding: 16,
              color: tokens.text,
              boxShadow: '0 16px 48px rgba(0,0,0,0.4)',
            },
          },
          h(
            'div',
            { style: { flexShrink: 0, display: 'flex', alignItems: 'flex-start', gap: 8 } },
            h(
              'div',
              { style: { flex: 1, minWidth: 0 } },
              h('div', { style: { fontSize: 16, fontWeight: 600, marginBottom: subtitle ? 6 : 10 } }, title),
              subtitle ? h('div', { style: { ...code, marginBottom: 10, wordBreak: 'break-all' } }, subtitle) : null,
            ),
            h(
              B,
              {
                title: '关闭',
                className: 'subs-modal-x',
                style: {
                  flex: '0 0 auto',
                  width: 28,
                  height: 28,
                  minWidth: 28,
                  padding: 0,
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  border: 'none',
                  background: 'transparent',
                  lineHeight: 0,
                  color: tokens.muted,
                  borderRadius: 8,
                },
                onClick: onClose,
              },
              h(
                'svg',
                { width: 14, height: 14, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': true },
                h('path', { d: 'M6 6l12 12M18 6L6 18', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round' }),
              ),
            ),
          ),
          h('div', { style: { flex: 1, minHeight: 0, overflow: 'auto', paddingRight: scrollPaddingRight } }, children),
          h(
            'div',
            {
              style: {
                flexShrink: 0,
                display: 'flex',
                flexDirection: inlineActions ? 'row' : 'column',
                justifyContent: inlineActions ? 'flex-end' : undefined,
                flexWrap: 'wrap',
                gap: 8,
                marginTop: 12,
              },
            },
            actions,
          ),
        ),
      )
    }

    function Badge({ ok, children }) {
      return h(
        'span',
        {
          style: {
            fontSize: 11,
            padding: '1px 6px',
            borderRadius: 999,
            border: '1px solid ' + (ok ? tokens.ok : tokens.danger),
            color: ok ? tokens.ok : tokens.danger,
          },
        },
        children,
      )
    }

    function Progress({ pct, status }) {
      const value = Math.max(0, Math.min(100, Number(pct) || 0))
      return h(
        'div',
        { style: { height: 4, borderRadius: 999, background: tokens.border, overflow: 'hidden', marginTop: 4 } },
        h('div', {
          style: {
            width: value + '%',
            height: '100%',
            background: status === 'failed' ? tokens.danger : tokens.accent,
            transition: 'width 300ms ease',
          },
        }),
      )
    }


    /** Native <select> popups follow the OS theme, which breaks inside the dark panel. */
    function RouteSelect({ value, options, onChange, placeholder }) {
      const [open, setOpen] = useState(false)
      const [rect, setRect] = useState(null)
      const anchor = useRef(null)
      const current = options.find((option) => option.value === value)

      const toggle = () => {
        if (!open && anchor.current) {
          const box = anchor.current.getBoundingClientRect()
          setRect({ left: box.left, top: box.bottom + 4, width: box.width })
        }
        setOpen(!open)
      }

      return h(
        'div',
        { style: { marginTop: 6, position: 'relative' } },
        h(
          'div',
          {
            ref: anchor,
            onClick: toggle,
            style: { ...input, display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, cursor: 'pointer', userSelect: 'none' },
          },
          h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, current ? current.label : placeholder || '选择模型'),
          h('span', { style: { opacity: 0.6, fontSize: 10 } }, open ? '▲' : '▼'),
        ),
        open
          ? h('div', { key: 'backdrop', style: { position: 'fixed', inset: 0, zIndex: 900 }, onClick: () => setOpen(false) })
          : null,
        open && rect
          ? h(
              'div',
              {
                key: 'menu',
                style: {
                  position: 'fixed',
                  left: rect.left,
                  top: rect.top,
                  width: rect.width,
                  maxHeight: 260,
                  overflow: 'auto',
                  zIndex: 1000,
                  padding: 4,
                  borderRadius: 8,
                  border: '1px solid ' + tokens.border,
                  background: 'var(--dsw-alias-bg-primary, #1b1f27)',
                  boxShadow: '0 12px 32px rgba(0,0,0,0.45)',
                },
              },
              options.map((option) =>
                h(
                  'div',
                  {
                    key: option.value,
                    onClick: () => {
                      onChange(option.value)
                      setOpen(false)
                    },
                    style: {
                      padding: '8px 10px',
                      fontSize: 12,
                      borderRadius: 6,
                      cursor: 'pointer',
                      color: option.value === value ? tokens.accent : tokens.text,
                      background: option.value === value ? 'var(--subs-hover, rgba(127,127,127,0.16))' : 'transparent',
                      userSelect: 'none',
                    },
                  },
                  option.label,
                ),
              ),
            )
          : null,
      )
    }

    /** A render error must never take the host page down with it. */
    class Boundary extends React.Component {
      constructor(props) {
        super(props)
        this.state = { error: null }
      }

      static getDerivedStateFromError(error) {
        return { error }
      }

      render() {
        if (this.state.error) {
          return h(
            'div',
            { style: { padding: 16, color: '#d0453e', fontSize: 12, lineHeight: 1.6 } },
            '字幕工作台渲染出错：' + String(this.state.error && this.state.error.message ? this.state.error.message : this.state.error),
          )
        }
        return this.props.children
      }
    }

    function Studio() {
      return h(
        'div',
        {
          style: {
            maxWidth: 760,
            margin: '0 auto',
            padding: '20px 24px 40px',
            color: tokens.text,
            fontSize: 13,
          },
        },
        h(StudioBody),
      )
    }

    function StudioBody({ showHeader = true } = {}) {
      const [status, setStatus] = useState(null)
      const [error, setError] = useState('')
      const [installDir, setInstallDir] = useState('')
      const [installDirDraft, setInstallDirDraft] = useState('')
      const [withModel, setWithModel] = useState(false)
      const [media, setMedia] = useState('')
      const [autoCleanupOn, setAutoCleanupOn] = useState(true)
      const [strongIsolationOn, setStrongIsolationOn] = useState(true)
      const [speakerCheckOn, setSpeakerCheckOn] = useState(true)
      const [postProcessOpen, setPostProcessOpen] = useState(false)
      const [notice, setNotice] = useState('')
      const [projects, setProjects] = useState([])
      const [detail, setDetail] = useState(null)
      const [review, setReview] = useState(null)
      const [llmRoute, setLlmRoute] = useState(null)
      const [translateBusy, setTranslateBusy] = useState(false)
      const [translateJobId, setTranslateJobId] = useState('')
      const [translateNotice, setTranslateNotice] = useState('')
      const [translateError, setTranslateError] = useState('')
      const [clipPlayer, setClipPlayer] = useState(null)
      const [writeNotice, setWriteNotice] = useState('')
      const [hints, setHints] = useState({ tags: [], note: '' })
      const [tagDraft, setTagDraft] = useState('')
      const [contextDialog, setContextDialog] = useState(false)
      const [glossaryInfo, setGlossaryInfo] = useState(null)
      const [glossaryText, setGlossaryText] = useState('')
      const [library, setLibrary] = useState({ version: 2, sets: [] })
      const [libJp, setLibJp] = useState('')
      const [libZh, setLibZh] = useState('')
      const [hintName, setHintName] = useState('')
      const [libraryOpen, setLibraryOpen] = useState(false)
      const [selectedSets, setSelectedSets] = useState([])
      const [libSetId, setLibSetId] = useState('')
      const [newSetTitle, setNewSetTitle] = useState('')
      const [newSetDefault, setNewSetDefault] = useState(false)
      const [editTerm, setEditTerm] = useState(null)
      const [editHint, setEditHint] = useState(null)
      const [setTitleDraft, setSetTitleDraft] = useState('')
      const [proofread, setProofread] = useState(true)
      const [overview, setOverview] = useState(null)
      const [overviewFresh, setOverviewFresh] = useState(false)
      const [overviewBusy, setOverviewBusy] = useState(false)
      const [audit, setAudit] = useState(null)
      const [auditBusy, setAuditBusy] = useState(false)
      const [auditDrafts, setAuditDrafts] = useState({})
      const [fastTranslate, setFastTranslate] = useState(false)
      const [feedbackDraft, setFeedbackDraft] = useState({})
      const [batchNote, setBatchNote] = useState('')
      const [reviewBatch, setReviewBatch] = useState(null)
      const [reviewInput, setReviewInput] = useState('')
      const [reviewAllowEmpty, setReviewAllowEmpty] = useState(false)
      const [cueSource, setCueSource] = useState('')
      const [showHidden, setShowHidden] = useState(false)
      const [editing, setEditing] = useState(false)
      const [draft, setDraft] = useState([])
      const [runtimeOpen, setRuntimeOpen] = useState(false)
      const [picker, setPicker] = useState(null)
      const [recent, setRecent] = useState({ files: [], dirs: [] })
      const [recentOpen, setRecentOpen] = useState(false)
      const [pickerTarget, setPickerTarget] = useState('install')
      const [projectsInfo, setProjectsInfo] = useState(null)
      const [projectsDialog, setProjectsDialog] = useState(false)
      const [helpDialog, setHelpDialog] = useState(false)
      const [mergeDialog, setMergeDialog] = useState(false)
      const [qualityOpen, setQualityOpen] = useState(false)
      const [quality, setQuality] = useState(null)
      const [speakerOpen, setSpeakerOpen] = useState(false)
      const [speakerData, setSpeakerData] = useState(null)
      const [speakerDraft, setSpeakerDraft] = useState({})
      const [speakerSaving, setSpeakerSaving] = useState(false)
      const [audioDialog, setAudioDialog] = useState(false)
      const [projectsDraft, setProjectsDraft] = useState('')
      const [projectsMove, setProjectsMove] = useState(true)
      const [places, setPlaces] = useState([])
      const lastDir = useRef('')
      const [componentDialog, setComponentDialog] = useState('')
      const [componentPath, setComponentPath] = useState('')
      const [removeDialog, setRemoveDialog] = useState('')
      const [deleteDialog, setDeleteDialog] = useState(null)
      const [migrateTarget, setMigrateTarget] = useState('')
      const [pendingActions, setPendingActions] = useState({})
      const mounted = useRef(true)

      const inFlight = useRef(false)
      const refreshSeq = useRef(0)
      const installDirRef = useRef('')
      const projectEpoch = useRef(0)
      const activeProjectDir = useRef('')
      const routeSeq = useRef(0)
      const hintsSeq = useRef(0)
      const glossarySeq = useRef(0)
      const reviewSeq = useRef(0)
      const actionLocks = useRef({})
      const translateBusyRef = useRef(false)
      const lastStatus = useRef('')
      const lastProjects = useRef('')
      const clipAudioRef = useRef(null)
      const clipCacheRef = useRef(new Map())
      const clipRequestRef = useRef(0)

      const projectStillCurrent = (token, dir) =>
        token === projectEpoch.current && activeProjectDir.current === dir

      const beginAction = (name) => {
        if (actionLocks.current[name]) return false
        actionLocks.current[name] = true
        setPendingActions((current) => ({ ...current, [name]: true }))
        return true
      }

      const endAction = (name) => {
        actionLocks.current[name] = false
        setPendingActions((current) => ({ ...current, [name]: false }))
      }

      const commitInstallDir = (value) => {
        const next = String(value || '').trim()
        if (!next) {
          setInstallDirDraft(installDirRef.current)
          return
        }
        setInstallDirDraft(next)
        if (next === installDirRef.current) return
        // Commit the typed directory only on an explicit action. Changing the
        // committed value rebuilds refresh; the editable draft stays inert.
        installDirRef.current = next
        lastStatus.current = ''
        inFlight.current = false
        refreshSeq.current += 1
        setStatus(null)
        setError('')
        setInstallDir(next)
      }

      const clearClipCache = () => {
        clipRequestRef.current += 1
        if (clipAudioRef.current) clipAudioRef.current.pause()
        for (const url of clipCacheRef.current.values()) URL.revokeObjectURL(url)
        clipCacheRef.current.clear()
        setClipPlayer(null)
      }

      const closeProject = () => {
        projectEpoch.current += 1
        activeProjectDir.current = ''
        routeSeq.current += 1
        hintsSeq.current += 1
        glossarySeq.current += 1
        reviewSeq.current += 1
        setDetail(null)
        setEditing(false)
        setDraft([])
        setReview(null)
        setReviewBatch(null)
        setReviewInput('')
        setFeedbackDraft({})
        setBatchNote('')
        setTranslateError('')
        setWriteNotice('')
        setHints({ tags: [], note: '' })
        setGlossaryInfo(null)
        setSelectedSets([])
        setLlmRoute(null)
        clearClipCache()
      }

      const refresh = useCallback(async () => {
        if (typeof document !== 'undefined' && document.hidden) return
        if (inFlight.current) return
        const requestedDir = installDir
        const run = refreshSeq.current + 1
        refreshSeq.current = run
        inFlight.current = true
        try {
          const query = requestedDir ? '?installDir=' + encodeURIComponent(requestedDir) : ''
          const next = await callApi('/status' + query)
          const current = () =>
            mounted.current && refreshSeq.current === run && installDirRef.current === requestedDir
          const currentFor = (dir) =>
            mounted.current && refreshSeq.current === run && installDirRef.current === dir
          if (!current()) return
          if (next.error) setError(String(next.error))
          else {
            const signature = JSON.stringify(next)
            if (signature !== lastStatus.current) {
              lastStatus.current = signature
              setStatus(next)
            }
            setError('')
            if (!requestedDir) {
              installDirRef.current = next.root
              setInstallDir(next.root)
              setInstallDirDraft(next.root)
            }
          }
          if (next.error) trace('status:error ' + next.error)
          const list = await callApi('/projects')
          if (currentFor(requestedDir || next.root) && Array.isArray(list.projects)) {
            const signature = JSON.stringify(list.projects)
            if (signature !== lastProjects.current) {
              lastProjects.current = signature
              setProjects(list.projects)
            }
          }
        } finally {
          if (refreshSeq.current === run) inFlight.current = false
        }
      }, [installDir])

      useEffect(() => {
        mounted.current = true
        refresh()
        loadProjectsInfo()
        const timer = setInterval(() => {
          if (typeof document !== 'undefined' && document.hidden) return
          refresh()
        }, 5000)
        const onVisible = () => {
          if (typeof document !== 'undefined' && !document.hidden) refresh()
        }
        if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisible)
        trace('body:mounted')
        return () => {
          mounted.current = false
          clearInterval(timer)
          if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisible)
        trace('body:unmounted')
        }
      }, [refresh])

      useEffect(() => {
        if (!deleteDialog && !componentDialog && !removeDialog && !detail && !picker) return undefined
        const onKey = (event) => {
          if (event.key !== 'Escape') return
          setDeleteDialog(null)
          setComponentDialog('')
          setRemoveDialog('')
          closeProject()
          setPicker(null)
        }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
      }, [deleteDialog, componentDialog, removeDialog, detail, picker])

      const install = async () => {
        if (!beginAction('install')) return
        try {
          setNotice('正在启动安装任务…')
          let result
          try {
            result = await callApi('/install', {
              method: 'POST',
              body: JSON.stringify({ installDir: installDirRef.current || undefined, withModel }),
            })
          } catch (error) {
            setNotice('安装失败：' + String(error && error.message ? error.message : error))
            return
          }
          setNotice(result.error ? '安装失败：' + result.error : '安装任务已启动：' + result.jobId)
          refresh()
        } finally {
          endAction('install')
        }
      }

      const KIND_LABEL = { install: '安装', transcribe: '转写', translate: '翻译' }
      const STATUS_LABEL = { running: '进行中', done: '完成', failed: '失败', cancelled: '已取消' }
      const PHASE_LABEL = {
        starting: '准备',
        ffmpeg: 'ffmpeg',
        python: 'Python',
        venv: '虚拟环境',
        torch: 'PyTorch',
        transformers: 'transformers',
        'faster-whisper': 'faster-whisper',
        verify: '校验',
        model: '模型',
        probe: '探测',
        audio: '音频',
        asr: '识别',
        post: '整理',
        translate: '翻译',
        done: '完成',
      }

      const applyPick = (target, chosen) => {
        if (target === 'projects') setProjectsDraft(chosen)
        else if (target === 'media') setMedia(chosen)
        else commitInstallDir(chosen)
      }

      const browseFor = async (mode, startDir, target = 'install') => {
        const result = await callApi('/fs/pick', { method: 'POST', body: JSON.stringify({ mode }) })
        if (result && result.path) {
          applyPick(target, result.path)
          return
        }
        if (result && result.canceled) return
        setPickerTarget(target)
        openPicker(mode, startDir)
      }

      const openProjectsFolder = async () => {
        const dir = projectsInfo ? projectsInfo.projectsDir : ''
        const result = await callApi('/open-folder', { method: 'POST', body: JSON.stringify({ dir }) })
        if (result.error) setNotice('打开失败：' + result.error)
      }

      const tidySubtitles = async () => {
        if (!detail || translateBusyRef.current || !beginAction('tidy')) return
        const dir = detail.dir
        const token = projectEpoch.current
        try {
          let merged
          try {
            merged = await callApi('/review/merge', { method: 'POST', body: JSON.stringify({ dir }) })
          } catch (error) {
            if (projectStillCurrent(token, dir)) {
              setMergeDialog(false)
              setNotice('整理失败（合并）：' + String(error && error.message ? error.message : error))
            }
            return
          }
          if (!projectStillCurrent(token, dir)) return
          if (merged.error) {
            setMergeDialog(false)
            setNotice('整理失败（合并）：' + merged.error)
            return
          }
          let split
          try {
            split = await callApi('/review/split', { method: 'POST', body: JSON.stringify({ dir }) })
          } catch (error) {
            if (projectStillCurrent(token, dir)) {
              setMergeDialog(false)
              setNotice('整理失败（拆分）：' + String(error && error.message ? error.message : error))
              await openProject({ dir })
            }
            return
          }
          if (!projectStillCurrent(token, dir)) return
          setMergeDialog(false)
          if (split.error) {
            setNotice('整理失败（拆分）：' + split.error)
            await openProject({ dir })
            return
          }
          setNotice(
            '整理完成：合并 ' + merged.merged + ' 处、拆分 ' + split.split + ' 处，' + merged.before + ' 条 → ' + split.after + ' 条',
          )
          await openProject({ dir })
          refresh()
        } finally {
          endAction('tidy')
        }
      }

      const removeAudio = async () => {
        if (!detail) return
        const dir = detail.dir
        const token = projectEpoch.current
        const result = await callApi('/project/audio', { method: 'POST', body: JSON.stringify({ dir }) })
        if (!projectStillCurrent(token, dir)) return
        setAudioDialog(false)
        if (result.error) {
          setNotice('删除音频失败：' + result.error)
          return
        }
        setNotice('已删除音频，释放 ' + Math.round(result.freed / 1024 / 1024) + ' MB')
        refresh()
      }

      const openQuality = async () => {
        if (!detail) return
        const dir = detail.dir
        const token = projectEpoch.current
        const result = await callApi('/quality?dir=' + encodeURIComponent(dir))
        if (!projectStillCurrent(token, dir)) return
        if (result.error) {
          setNotice('质量报告：' + result.error)
          return
        }
        setQuality(result)
        setQualityOpen(true)
      }

      const openSpeakers = async () => {
        if (!detail) return
        const dir = detail.dir
        const token = projectEpoch.current
        let result
        try {
          result = await callApi('/speakers?dir=' + encodeURIComponent(dir))
        } catch (error) {
          setNotice('读取说话人侧车失败：' + String(error && error.message ? error.message : error))
          return
        }
        if (!projectStillCurrent(token, dir)) return
        if (result.error) {
          setNotice('读取说话人侧车失败：' + result.error)
          return
        }
        const data = result.speakers || null
        const draft = {}
        for (const cluster of (data && data.clusters) || []) {
          draft[String(cluster.id)] = cluster.name || ''
        }
        setSpeakerData(data)
        setSpeakerDraft(draft)
        setSpeakerOpen(true)
      }

      const saveSpeakerNames = async () => {
        if (!detail || !speakerData) return
        const dir = detail.dir
        const token = projectEpoch.current
        setSpeakerSaving(true)
        try {
          const names = {}
          for (const cluster of speakerData.clusters || []) {
            names[String(cluster.id)] = speakerDraft[String(cluster.id)] || ''
          }
          let result
          try {
            result = await callApi('/speakers/names', { method: 'POST', body: JSON.stringify({ dir, names }) })
          } catch (error) {
            setNotice('保存说话人名字失败：' + String(error && error.message ? error.message : error))
            return
          }
          if (!projectStillCurrent(token, dir)) return
          if (result.error) {
            setNotice('保存说话人名字失败：' + result.error)
            return
          }
          const data = result.speakers || null
          const draft = {}
          for (const cluster of (data && data.clusters) || []) {
            draft[String(cluster.id)] = cluster.name || ''
          }
          setSpeakerData(data)
          setSpeakerDraft(draft)
          setNotice('说话人名字已保存；重新打开质量报告可见更新后的名称')
        } finally {
          setSpeakerSaving(false)
        }
      }

      const resplitNow = async () => {
        if (!detail || translateBusyRef.current) return
        const dir = detail.dir
        const token = projectEpoch.current
        translateBusyRef.current = true
        setTranslateBusy(true)
        setTranslateNotice('智能拆分中…')
        setTranslateError('')
        let jobError = ''
        let splitWarning = ''
        try {
          let result
          try {
            result = await callApi('/review/resplit', { method: 'POST', body: JSON.stringify({ dir }) })
          } catch (error) {
            if (projectStillCurrent(token, dir)) {
              const message = String(error && error.message ? error.message : error)
              setNotice('智能拆分失败：' + message)
              setTranslateError(message)
            }
            return
          }
          if (result.error) {
            if (projectStillCurrent(token, dir)) {
              setTranslateError(result.error)
              setNotice('智能拆分失败：' + result.error)
            }
            return
          }
          setNotice('智能拆分已开始')
          const job = await waitForJob(result.jobId, {
            onProgress: (currentJob) => {
              if (activeProjectDir.current !== dir) return
              setTranslateError('')
              setNotice('智能拆分中：' + (currentJob.msg || currentJob.pct + '%'))
            },
            onTransient: (message) => {
              setNotice('智能拆分状态查询失败：' + message + '，仍在重试…')
              if (activeProjectDir.current === dir) {
                setTranslateError('智能拆分状态查询失败，仍在重试…')
              }
            },
          })
          if (job.status === 'done') {
            const info = job.result || {}
            if (info.failed > 0) {
              const reason = info.lastError ? '：' + info.lastError : ''
              splitWarning = '智能拆分完成，但有 ' + info.failed + ' 条未能拆分' + reason
              setNotice(splitWarning)
            } else {
              setNotice('智能拆分完成')
            }
          } else if (job.status === 'failed') {
            jobError = job.error || '未知错误'
            setNotice(job.pollError ? '智能拆分：' + jobError : '智能拆分失败')
          } else if (job.status === 'cancelled') {
            setNotice('智能拆分已取消')
          }
          if (activeProjectDir.current === dir) {
            await openProject({ dir })
            if (splitWarning) setTranslateError(splitWarning)
            else if (jobError) setTranslateError(jobError)
          }
          refresh()
        } finally {
          translateBusyRef.current = false
          setTranslateBusy(false)
          setTranslateNotice('')
        }
      }

      const libraryAction = async (payload) => {
        if (!detail) return false
        const dir = detail.dir
        const token = projectEpoch.current
        const result = await callApi('/library', { method: 'POST', body: JSON.stringify({ dir, ...payload }) })
        if (!projectStillCurrent(token, dir)) return false
        if (result.error) {
          setNotice('术语库：' + result.error)
          return false
        }
        if (result.library) setLibrary(result.library)
        return true
      }

      const openLibrary = async () => {
        setLibraryOpen(true)
        const result = await callApi('/library')
        if (result.error) setNotice('术语库：' + result.error)
        else if (result.library) {
          setLibrary(result.library)
          if (!libSetId && result.library.sets.length > 0) {
            setLibSetId(result.library.sets[0].id)
            setSetTitleDraft(result.library.sets[0].title)
          }
        }
      }

      const globalLibraryAction = async (payload) => {
        const result = await callApi('/library', { method: 'POST', body: JSON.stringify(payload) })
        if (result.error) {
          setNotice('术语库：' + result.error)
          return false
        }
        if (result.library) setLibrary(result.library)
        return true
      }

      const addGlobalSet = async () => {
        const title = newSetTitle.trim()
        if (!title) {
          setNotice('先给套起个名字，比如人名')
          return
        }
        const result = await callApi('/library', {
          method: 'POST',
          body: JSON.stringify({ action: 'create-set', title, default: newSetDefault }),
        })
        if (result.error) {
          setNotice('术语库：' + result.error)
          return
        }
        setLibrary(result.library)
        setNewSetTitle('')
        setNewSetDefault(false)
        const created = result.library.sets[result.library.sets.length - 1]
        if (created) {
          setLibSetId(created.id)
          setSetTitleDraft(created.title)
        }
      }

      const renameGlobalSet = async () => {
        const title = setTitleDraft.trim()
        if (!libSetId || !title) return
        if (await globalLibraryAction({ action: 'rename-set', id: libSetId, title })) setNotice('已改名：' + title)
      }

      const deleteGlobalSet = async () => {
        if (!libSetId) return
        if (!window.confirm('删除这个套？里面的术语和模板会一起删除。')) return
        if (await globalLibraryAction({ action: 'delete-set', id: libSetId })) {
          setLibSetId('')
          setSetTitleDraft('')
        }
      }

      const toggleDefault = async () => {
        if (!libSetId || !currentSet) return
        if (await globalLibraryAction({ action: 'set-default', id: libSetId, default: !currentSet.default })) {
          setNotice(currentSet.default ? '已取消默认套' : '已设为默认套')
        }
      }

      const saveTermEdit = async () => {
        if (!editTerm || !libSetId) return
        if (!editTerm.jp.trim() || !editTerm.zh.trim()) {
          setNotice('日文和中文都要填')
          return
        }
        const ok = await globalLibraryAction({
          action: 'update-term',
          id: libSetId,
          fromJp: editTerm.fromJp,
          jp: editTerm.jp.trim(),
          zh: editTerm.zh.trim(),
        })
        if (ok) setEditTerm(null)
      }

      const saveHintEdit = async () => {
        if (!editHint || !libSetId) return
        if (!editHint.name.trim()) {
          setNotice('模板名不能为空')
          return
        }
        const tags = editHint.tagsText
          .split(',')
          .map((item) => item.trim())
          .filter(Boolean)
        const ok = await globalLibraryAction({
          action: 'save-hint',
          id: libSetId,
          name: editHint.name.trim(),
          tags,
          note: editHint.note,
        })
        if (ok) setEditHint(null)
      }

      const addSetTerm = async () => {
        if (!libSetId) {
          setNotice('先选一个套')
          return
        }
        if (!libJp.trim() || !libZh.trim()) {
          setNotice('先填日文和中文')
          return
        }
        if (await globalLibraryAction({ action: 'add-term', id: libSetId, jp: libJp.trim(), zh: libZh.trim() })) {
          setLibJp('')
          setLibZh('')
        }
      }

      const reloadSets = async (dir) => {
        const result = await callApi('/library?dir=' + encodeURIComponent(dir))
        if (!result.error) {
          setLibrary(result.library)
          setSelectedSets(result.selected || [])
        }
      }

      const toggleSet = async (id) => {
        if (!detail) return
        const dir = detail.dir
        const token = projectEpoch.current
        const next = selectedSets.includes(id)
          ? selectedSets.filter((item) => item !== id)
          : [...selectedSets, id]
        glossarySeq.current += 1
        const result = await callApi('/glossary/sets', {
          method: 'POST',
          body: JSON.stringify({ dir, sets: next }),
        })
        if (!projectStillCurrent(token, dir)) return
        if (result.error) {
          setNotice('术语库：' + result.error)
          return
        }
        setSelectedSets(next)
        const glossary = await callApi('/glossary?dir=' + encodeURIComponent(dir))
        if (!projectStillCurrent(token, dir)) return
        if (!glossary.error) setGlossaryInfo(glossary.glossary)
      }

      const applyHintPreset = async (setId, name) => {
        if (!detail) return
        const dir = detail.dir
        const token = projectEpoch.current
        if (await libraryAction({ action: 'apply-hint', id: setId, name })) {
          if (!projectStillCurrent(token, dir)) return
          setNotice('已套用背景模板：' + name)
          await loadHints(dir, token)
        }
      }

      const saveCurrentHint = async () => {
        const name = hintName.trim()
        if (!name) {
          setNotice('先给背景模板起个名字')
          return
        }
        if (selectedSets.length === 0) {
          setNotice('先在项目里勾选一个套，模板会存进那个套')
          return
        }
        if (await libraryAction({ action: 'save-project-hint', id: selectedSets[0], name })) {
          setNotice('已存到套：' + name)
        }
      }

      const loadProjectsInfo = async () => {
        const info = await callApi('/settings')
        if (!info.error) setProjectsInfo(info)
      }

      const openProjectsDialog = async () => {
        const info = await callApi('/settings')
        if (info.error) {
          setNotice('读取设置失败：' + info.error)
          return
        }
        setProjectsInfo(info)
        setProjectsDraft(info.projectsDir || info.defaultDir)
        setProjectsMove(true)
        setProjectsDialog(true)
      }

      const saveProjectsDir = async () => {
        if (!projectsDraft.trim()) return
        const result = await callApi('/settings/projects', {
          method: 'POST',
          body: JSON.stringify({ dir: projectsDraft.trim(), move: projectsMove }),
        })
        if (result.error) {
          setNotice('切换失败：' + result.error)
          return
        }
        const parts = ['项目目录已切换到 ' + result.projectsDir]
        if (projectsMove) parts.push('已移动 ' + result.moved + ' 个项目')
        if (result.failed && result.failed.length) parts.push('未移动：' + result.failed.join('、'))
        setNotice(parts.join('，'))
        setProjectsDialog(false)
        closeProject()
        refresh()
        loadProjectsInfo()
      }

      const clearTasks = async () => {
        const result = await callApi('/job/clear', { method: 'POST', body: '{}' })
        if (result.error) setNotice('清空失败：' + result.error)
        else if (!result.removed) setNotice('没有可清空的任务')
        refresh()
      }

      const removeTask = async (id) => {
        const result = await callApi('/job/remove', { method: 'POST', body: JSON.stringify({ id }) })
        if (result.error || !result.ok) setNotice('删除失败：任务仍在运行或不存在')
        refresh()
      }

      const cancelTask = async (id) => {
        const result = await callApi('/job/cancel', { method: 'POST', body: JSON.stringify({ id }) })
        setNotice(result.error ? '取消失败：' + result.error : '已取消任务 ' + id)
        refresh()
      }


      const loadDir = async (mode, dir) => {
        setPicker({ mode, dir: dir || '', loading: true, error: '' })
        const query = dir ? '?dir=' + encodeURIComponent(dir) : ''
        const result = await callApi('/fs/list' + query)
        if (result.error) {
          setPicker((current) => ({ ...(current || {}), mode, loading: false, error: result.error }))
          return
        }
        lastDir.current = result.dir || ''
        setPicker({
          mode,
          dir: result.dir || '',
          parent: result.parent,
          root: Boolean(result.root),
          dirs: result.dirs || [],
          files: result.files || [],
          truncated: Boolean(result.truncated),
          loading: false,
          error: '',
        })
      }

      const openPicker = async (mode, startDir) => {
        const initial = startDir && startDir.trim() ? startDir.trim() : lastDir.current
        if (places.length === 0) {
          const list = await callApi('/fs/places')
          if (Array.isArray(list.places)) setPlaces(list.places)
        }
        const info = await callApi('/recent')
        if (!info.error) setRecent({ files: info.files || [], dirs: info.dirs || [] })
        setRecentOpen(false)
        loadDir(mode, initial)
      }

      const pickEntry = (mode, entry, isDir) => {
        if (isDir) {
          loadDir(mode, entry.path)
          return
        }
        applyPick('media', entry.path)
        setPicker(null)
      }

      const probeSources = async () => {
        setNotice('正在测速…')
        const result = await callApi('/runtime/probe', { method: 'POST', body: '{}' })
        if (result.error) {
          setNotice('测速失败：' + result.error)
          return
        }
        const report = (result.sources && result.sources.report) || {}
        const summary = Object.entries(report).map(([group, info]) => group + '=' + info.label).join('，')
        setNotice('测速完成：' + summary)
        refresh()
      }

      const sourceRows = () => {
        const sources = status && status.sources
        if (!sources || !sources.report) {
          return [h('div', { key: 'none', style: code }, '尚未测速；安装时会自动选择最快的源（国内镜像 / 国际源）')]
        }
        const rows = [h('div', { key: 'at', style: code }, '测得时间：' + String(sources.measuredAt || '').replace('T', ' ').slice(0, 19))]
        const why = (reason) => {
          const text = String(reason || '')
          if (text === 'global unreachable') return '国际源不可达'
          if (text === 'domestic unreachable') return '国内源不可达'
          const faster = text.match(/^global ([0-9.]+)x faster/)
          if (faster) return '国际源快 ' + faster[1] + ' 倍'
          const kept = text.match(/^domestic kept \(global only ([0-9.]+)x/)
          if (kept) return '保留国内源（国际仅 ' + kept[1] + ' 倍）'
          return text
        }
        for (const [group, info] of Object.entries(sources.report)) {
          rows.push(
            h('div', { key: group, style: code }, group + '：' + info.label + ' · ' + info.speed + ' KB/s · ' + why(info.reason)),
          )
        }
        return rows
      }

      const removeComponent = async (name) => {
        const result = await callApi('/runtime/remove', { method: 'POST', body: JSON.stringify({ component: name }) })
        if (result.error) {
          setNotice('删除失败：' + result.error)
          return
        }
        setNotice('已删除 ' + name + '，重新安装或指定已有路径即可恢复')
        setComponentDialog('')
        refresh()
      }

      const useComponentPath = async (name) => {
        if (!componentPath.trim()) {
          setNotice('请填写目录路径')
          return
        }
        const result = await callApi('/runtime/use-path', {
          method: 'POST',
          body: JSON.stringify({ component: name, path: componentPath.trim() }),
        })
        if (result.error) {
          setNotice('应用失败：' + result.error)
          return
        }
        setNotice('已改用外部路径：' + componentPath.trim())
        setComponentDialog('')
        setComponentPath('')
        refresh()
      }

      const clearComponentPath = async (name) => {
        const result = await callApi('/runtime/clear-path', { method: 'POST', body: JSON.stringify({ component: name }) })
        if (result.error) setNotice('清除失败：' + result.error)
        else setNotice('已恢复使用运行时自带的 ' + name)
        setComponentDialog('')
        refresh()
      }

      const migrate = async () => {
        if (!migrateTarget.trim()) {
          setNotice('请填写迁移目标目录')
          return
        }
        if (!beginAction('migrate')) return
        try {
          let result
          try {
            result = await callApi('/runtime/migrate', {
              method: 'POST',
              body: JSON.stringify({ target: migrateTarget.trim() }),
            })
          } catch (error) {
            setNotice('迁移失败：' + String(error && error.message ? error.message : error))
            return
          }
          if (result.error) {
            setNotice('迁移失败：' + result.error)
            return
          }
          commitInstallDir(result.root)
          setMigrateTarget('')
          setNotice('已迁移到 ' + result.root)
        } finally {
          endAction('migrate')
        }
      }

      const transcribe = async () => {
        if (!media.trim()) {
          setNotice('请先填写视频或音频的绝对路径')
          return
        }
        if (!beginAction('transcribe')) return
        try {
          setNotice('正在启动转写任务…')
          let result
          try {
            result = await callApi('/transcribe', {
              method: 'POST',
              body: JSON.stringify({
                installDir: installDirRef.current || undefined,
                media: media.trim(),
                autoCleanup: autoCleanupOn,
                strongIsolation: strongIsolationOn,
                speakerCheck: speakerCheckOn,
              }),
            })
          } catch (error) {
            setNotice('转写失败：' + String(error && error.message ? error.message : error))
            return
          }
          setNotice(result.error ? '转写失败：' + result.error : '转写任务已启动：' + result.jobId)
          refresh()
        } finally {
          endAction('transcribe')
        }
      }

      const reviewLabel = (progress) => {
        if (!progress || progress.batches === 0) return null
        if (progress.translated >= progress.batches) return h('span', { style: { color: tokens.ok } }, '已翻译')
        if (progress.translated === 0) return h('span', { style: { color: tokens.warn } }, '待翻译')
        return h('span', null, '翻译 ' + progress.translated + '/' + progress.batches + ' 批')
      }

      const exportProject = async (dir, location) => {
        const result = await callApi('/export', { method: 'POST', body: JSON.stringify({ dir, location }) })
        if (result.error) {
          setNotice('导出失败：' + result.error)
          return
        }
        const renamed = result.backup ? '；旧字幕改名为 ' + shortPath(result.backup) : ''
        const where = location === 'video' ? '视频目录' : '项目目录'
        setNotice('已导出 ' + result.stats.cues + ' 条字幕到' + where + '：' + shortPath(result.out) + renamed)
        refresh()
      }

      const loadRoute = async (dir = activeProjectDir.current, token = projectEpoch.current) => {
        if (!dir || !projectStillCurrent(token, dir)) return
        const seq = ++routeSeq.current
        let result
        try {
          result = await callApi('/llm/route?dir=' + encodeURIComponent(dir))
        } catch (error) {
          if (projectStillCurrent(token, dir)) setNotice('读取模型失败：' + String(error && error.message ? error.message : error))
          return
        }
        if (!projectStillCurrent(token, dir) || seq !== routeSeq.current) return
        if (!result.error) setLlmRoute(result)
      }

      const chooseRoute = async (value) => {
        if (!detail || !value) return
        const dir = detail.dir
        const token = projectEpoch.current
        const separator = value.indexOf('/')
        const provider = value.slice(0, separator)
        const model = value.slice(separator + 1)
        routeSeq.current += 1
        let result
        try {
          result = await callApi('/llm/route', { method: 'POST', body: JSON.stringify({ dir, provider, model }) })
        } catch (error) {
          if (projectStillCurrent(token, dir)) setNotice('保存模型失败：' + String(error && error.message ? error.message : error))
          return
        }
        if (!projectStillCurrent(token, dir)) return
        if (result.error) {
          setNotice('保存模型失败：' + result.error)
          return
        }
        setLlmRoute((current) => (current ? { ...current, active: { provider, model } } : { providers: [], active: { provider, model } }))
      }

      const understandNow = async () => {
        if (!detail || translateBusyRef.current) return
        const dir = detail.dir
        const token = projectEpoch.current
        translateBusyRef.current = true
        setTranslateBusy(true)
        setOverviewBusy(true)
        setTranslateNotice('AI 通读全片中…')
        setTranslateError('')
        let jobError = ''
        try {
          const payload = { dir, refresh: true }
          if (llmRoute && llmRoute.active) {
            payload.provider = llmRoute.active.provider
            payload.model = llmRoute.active.model
          }
          let result
          try {
            result = await callApi('/review/overview', { method: 'POST', body: JSON.stringify(payload) })
          } catch (error) {
            if (projectStillCurrent(token, dir)) {
              const message = String(error && error.message ? error.message : error)
              setNotice('通读全片失败：' + message)
              setTranslateError(message)
            }
            return
          }
          if (result.error) {
            if (projectStillCurrent(token, dir)) {
              setNotice('通读全片失败：' + result.error)
              setTranslateError(result.error)
            }
            return
          }
          if (!result.jobId) {
            if (projectStillCurrent(token, dir)) {
              setNotice('已生成全片摘要')
              await openProject({ dir })
            }
            return
          }
          setTranslateJobId(result.jobId)
          setNotice('开始 AI 通读全片，整理人物、专名和内容摘要…')
          const job = await waitForJob(result.jobId, {
            onProgress: (currentJob) => {
              if (activeProjectDir.current !== dir) return
              setNotice('AI 通读中：' + (currentJob.msg || currentJob.pct + '% ' + (currentJob.phase || '')))
              setTranslateNotice(currentJob.msg || 'AI 通读中…')
            },
            onTransient: (message) => {
              if (activeProjectDir.current === dir) setTranslateNotice('状态查询失败，正在重试…')
              setNotice('通读状态查询失败：' + message + '，仍在重试…')
            },
          })
          if (job.status === 'done') {
            setNotice('全片摘要已生成；勾选「AI 先通读全片，再校正日文」后翻译会自动带入全片语境')
          } else if (job.status === 'failed') {
            jobError = job.error || '未知错误'
            setNotice('通读全片失败：' + jobError)
          } else if (job.status === 'cancelled') {
            setNotice('通读全片已取消')
          }
          if (activeProjectDir.current === dir) {
            await openProject({ dir })
            if (jobError) setTranslateError(jobError)
          }
        } finally {
          translateBusyRef.current = false
          setTranslateBusy(false)
          setOverviewBusy(false)
          setTranslateNotice('')
          setTranslateJobId('')
        }
      }

      const loadAuditInfo = async (dir, token = projectEpoch.current) => {
        if (!projectStillCurrent(token, dir)) return
        let result
        try {
          result = await callApi('/review/audit?dir=' + encodeURIComponent(dir))
        } catch {
          return
        }
        if (!projectStillCurrent(token, dir)) return
        if (result.error) {
          setAudit(null)
          setAuditDrafts({})
          return
        }
        const data = result.audit || result.review ? result : null
        setAudit(data)
        const drafts = {}
        if (data && data.review && Array.isArray(data.review.items)) {
          const suspects = new Map((data.audit && data.audit.suspects ? data.audit.suspects : []).map((suspect) => [suspect.id, suspect]))
          for (const item of data.review.items) {
            const suspect = suspects.get(item.id)
            drafts[item.id] = {
              jp: item.jp || (suspect && suspect.current) || '',
              zh: item.zh || '',
            }
          }
        }
        setAuditDrafts(drafts)
      }

      const auditNow = async () => {
        if (!detail || translateBusyRef.current) return
        const dir = detail.dir
        const token = projectEpoch.current
        translateBusyRef.current = true
        setTranslateBusy(true)
        setAuditBusy(true)
        setTranslateNotice('AI 识别复核中…')
        setTranslateError('')
        let jobError = ''
        try {
          const payload = { dir }
          if (llmRoute && llmRoute.active) {
            payload.provider = llmRoute.active.provider
            payload.model = llmRoute.active.model
          }
          let result
          try {
            result = await callApi('/review/audit', { method: 'POST', body: JSON.stringify(payload) })
          } catch (error) {
            if (projectStillCurrent(token, dir)) {
              const message = String(error && error.message ? error.message : error)
              setNotice('识别复核失败：' + message)
              setTranslateError(message)
            }
            return
          }
          if (result.error) {
            if (projectStillCurrent(token, dir)) {
              setNotice('识别复核失败：' + result.error)
              setTranslateError(result.error)
            }
            return
          }
          if (result.jobId) setTranslateJobId(result.jobId)
          setNotice('开始识别复核：复听可疑段并交给 AI 复核…')
          const job = await waitForJob(result.jobId, {
            onProgress: (currentJob) => {
              if (activeProjectDir.current !== dir) return
              setNotice('识别复核中：' + (currentJob.msg || currentJob.pct + '% ' + (currentJob.phase || '')))
              setTranslateNotice(currentJob.msg || '识别复核中…')
            },
            onTransient: (message) => {
              if (activeProjectDir.current === dir) setTranslateNotice('状态查询失败，正在重试…')
              setNotice('识别复核状态查询失败：' + message + '，仍在重试…')
            },
          })
          if (job.status === 'done') {
            setNotice('识别复核完成，请在「识别复核」里确认候选')
          } else if (job.status === 'failed') {
            jobError = job.error || '未知错误'
            setNotice('识别复核失败：' + jobError)
          } else if (job.status === 'cancelled') {
            setNotice('识别复核已取消')
          }
          if (activeProjectDir.current === dir) {
            await openProject({ dir })
            if (jobError) setTranslateError(jobError)
          }
        } finally {
          translateBusyRef.current = false
          setTranslateBusy(false)
          setAuditBusy(false)
          setTranslateNotice('')
          setTranslateJobId('')
        }
      }

      const auditApply = async (id, draft) => {
        if (!detail || !beginAction('auditDecision')) return
        const dir = detail.dir
        const token = projectEpoch.current
        try {
          let result
          try {
            result = await callApi('/review/audit/apply', {
              method: 'POST',
              body: JSON.stringify({
                dir,
                ids: [id],
                jp: draft && draft.jp ? draft.jp.trim() : undefined,
                zh: draft && draft.zh ? draft.zh.trim() : undefined,
              }),
            })
          } catch (error) {
            if (projectStillCurrent(token, dir)) setNotice('采用失败：' + String(error && error.message ? error.message : error))
            return
          }
          if (!projectStillCurrent(token, dir)) return
          if (result.error) {
            setNotice('采用失败：' + result.error)
            return
          }
          const skipped = Array.isArray(result.skipped) ? result.skipped : []
          if (result.total) {
            setNotice('已采用识别复核建议 ' + id + '（写入 ' + result.total + ' 处）'
              + (skipped.length ? '；跳过：' + skipped.map((item) => item.reason || '未写入').join('；') : ''))
          } else if (skipped.length) {
            setNotice('未写入识别复核建议 ' + id + '：' + skipped.map((item) => item.reason || '未写入').join('；'))
          } else {
            setNotice('没有可应用的改动：' + id)
          }
          await openProject({ dir })
        } finally {
          endAction('auditDecision')
        }
      }

      const auditIgnore = async (id) => {
        if (!detail || !beginAction('auditDecision')) return
        const dir = detail.dir
        const token = projectEpoch.current
        try {
          let result
          try {
            result = await callApi('/review/audit/decision', { method: 'POST', body: JSON.stringify({ dir, id, decision: 'ignored' }) })
          } catch (error) {
            if (projectStillCurrent(token, dir)) setNotice('忽略失败：' + String(error && error.message ? error.message : error))
            return
          }
          if (!projectStillCurrent(token, dir)) return
          if (result.error) {
            setNotice('忽略失败：' + result.error)
            return
          }
          await loadAuditInfo(dir, token)
          setNotice('已忽略 ' + id + ' 的复核建议')
        } finally {
          endAction('auditDecision')
        }
      }

      const stopClip = () => {
        clipRequestRef.current += 1
        if (clipAudioRef.current) clipAudioRef.current.pause()
        setClipPlayer(null)
      }

      const playClip = async (start, end, label) => {
        if (!detail) return
        const s = Number(start)
        const e = Number(end)
        if (!Number.isFinite(s) || !Number.isFinite(e) || s < 0 || e <= s) {
          setNotice('试听时间范围无效')
          return
        }
        const dir = detail.dir
        const token = projectEpoch.current
        const pad = 0.8
        const key = clipKeyFor(dir, s, e)
        const request = clipRequestRef.current + 1
        clipRequestRef.current = request
        const base = {
          key,
          label: label || '',
          rate: clipPlayer && clipPlayer.key === key ? clipPlayer.rate : 1,
          loop: clipPlayer && clipPlayer.key === key ? Boolean(clipPlayer.loop) : false,
        }
        if (clipAudioRef.current) clipAudioRef.current.pause()
        let url = clipCacheRef.current.get(key)
        if (url) {
          setClipPlayer({ ...base, url, nonce: Date.now() })
          return
        }
        // Show a fixed loading bar immediately; list buttons keep their width
        // and label so nothing below the clicked row reflows while loading.
        setClipPlayer({ ...base, url: null, nonce: Date.now() })
        try {
          const query = new URLSearchParams({ dir, start: String(s), end: String(e), pad: String(pad) })
          const response = await fetch(API + '/audio/clip?' + query.toString(), { cache: 'no-store' })
          if (!response.ok) {
            let message = ''
            try {
              const info = await response.json()
              if (info && info.error) message = String(info.error)
            } catch { /* non-JSON error body */ }
            if (!message) message = 'HTTP ' + response.status
            throw new Error(message)
          }
          const blob = await response.blob()
          if (request !== clipRequestRef.current || !projectStillCurrent(token, dir)) return
          url = URL.createObjectURL(blob)
          clipCacheRef.current.set(key, url)
        } catch (error) {
          if (request === clipRequestRef.current && projectStillCurrent(token, dir)) {
            setNotice('试听失败：' + String(error && error.message ? error.message : error))
            setClipPlayer(null)
          }
          return
        }
        if (!projectStillCurrent(token, dir)) return
        setClipPlayer({ ...base, url, nonce: Date.now() })
      }

      const toggleClipRate = () => {
        setClipPlayer((previous) => {
          if (!previous) return previous
          const rate = previous.rate === 1 ? 0.75 : 1
          if (clipAudioRef.current) clipAudioRef.current.playbackRate = rate
          return { ...previous, rate }
        })
      }

      const toggleClipLoop = () => {
        setClipPlayer((previous) => {
          if (!previous) return previous
          const loop = !previous.loop
          if (clipAudioRef.current) clipAudioRef.current.loop = loop
          return { ...previous, loop }
        })
      }

      useEffect(() => {
        const audio = clipAudioRef.current
        if (!audio || !clipPlayer || !clipPlayer.url) return
        audio.playbackRate = clipPlayer.rate || 1
        audio.loop = Boolean(clipPlayer.loop)
        audio.currentTime = 0
        audio.play().catch(() => setNotice('试听片段已加载；如果未自动播放，请点播放器上的播放按钮'))
      }, [clipPlayer ? clipPlayer.nonce : null])

      useEffect(() => () => {
        for (const url of clipCacheRef.current.values()) URL.revokeObjectURL(url)
        clipCacheRef.current.clear()
      }, [])

      const translateNow = async (all) => {
        if (!detail || translateBusyRef.current) return
        const dir = detail.dir
        const token = projectEpoch.current
        translateBusyRef.current = true
        setTranslateBusy(true)
        setTranslateNotice('翻译中…')
        setTranslateError('')
        let jobError = ''
        try {
          const payload = { dir, mode: proofread ? 'proofread' : 'translate', concurrency: fastTranslate ? 3 : 1 }
          if (all) payload.all = true
          else if (reviewBatch) payload.batch = reviewBatch.batch
          if (llmRoute && llmRoute.active) {
            payload.provider = llmRoute.active.provider
            payload.model = llmRoute.active.model
          }
          let result
          try {
            result = await callApi('/review/translate', { method: 'POST', body: JSON.stringify(payload) })
          } catch (error) {
            if (projectStillCurrent(token, dir)) {
              const message = String(error && error.message ? error.message : error)
              setNotice('翻译失败：' + message)
              setTranslateError(message)
            }
            return
          }
          if (result.error) {
            if (projectStillCurrent(token, dir)) {
              setNotice('翻译失败：' + result.error)
              setTranslateError(result.error)
            }
            return
          }
          if (result.jobId) {
            setTranslateJobId(result.jobId)
            setNotice('开始翻译：共 ' + result.total + ' 批')
            setTranslateNotice('准备中…')
            const job = await waitForJob(result.jobId, {
              onProgress: (currentJob) => {
                if (activeProjectDir.current !== dir) return
                setTranslateError('')
                setNotice('翻译中：' + (currentJob.msg || currentJob.pct + '% ' + (currentJob.phase || '')))
                setTranslateNotice(currentJob.msg || '翻译中…')
              },
              onTransient: (message) => {
                setNotice('翻译状态查询失败：' + message + '，仍在重试…')
                if (activeProjectDir.current === dir) setTranslateNotice('状态查询失败，正在重试…')
              },
            })
            if (job.status === 'done') {
              setNotice('翻译完成')
            } else if (job.status === 'failed') {
              jobError = job.error || '未知错误'
              setNotice(job.pollError ? '翻译任务：' + jobError : '翻译失败：' + jobError)
            } else if (job.status === 'cancelled') {
              setNotice('翻译已取消')
            }
            if (activeProjectDir.current === dir) {
              await openProject({ dir })
              if (jobError) setTranslateError(jobError)
            }
            refresh()
            return
          }
          if (!projectStillCurrent(token, dir)) return
          setNotice('已翻译批次 ' + result.batch + '（' + result.route + '），写入 ' + result.cues + ' 条' + (result.jpChanged ? '，校正日文 ' + result.jpChanged + ' 条' : ''))
          setFeedbackDraft({})
          setBatchNote('')
          setTranslateError('')
          await openProject({ dir })
        } finally {
          translateBusyRef.current = false
          setTranslateBusy(false)
          setTranslateNotice('')
          setTranslateJobId('')
        }
      }

      const saveFeedbackAndRetranslate = async () => {
        if (!detail || !reviewBatch || translateBusyRef.current || !beginAction('saveFeedback')) return
        const dir = detail.dir
        const token = projectEpoch.current
        const batch = reviewBatch.batch
        const drafts = { ...feedbackDraft }
        const batchText = batchNote
        try {
          for (const [range, note] of Object.entries(drafts)) {
            if (!note.trim()) continue
            let saved
            try {
              saved = await callApi('/review/feedback', { method: 'POST', body: JSON.stringify({ dir, batch, range, note }) })
            } catch (error) {
              if (projectStillCurrent(token, dir)) setNotice('保存意见失败：' + String(error && error.message ? error.message : error))
              return
            }
            if (!projectStillCurrent(token, dir)) return
            if (saved.error) {
              setNotice('保存意见失败：' + saved.error)
              return
            }
          }
          if (batchText.trim()) {
            let saved
            try {
              saved = await callApi('/review/feedback', { method: 'POST', body: JSON.stringify({ dir, batch, note: batchText }) })
            } catch (error) {
              if (projectStillCurrent(token, dir)) setNotice('保存意见失败：' + String(error && error.message ? error.message : error))
              return
            }
            if (!projectStillCurrent(token, dir)) return
            if (saved.error) {
              setNotice('保存意见失败：' + saved.error)
              return
            }
          }
          setBatchNote('')
          await translateNow(false)
        } finally {
          endAction('saveFeedback')
        }
      }

      const loadHints = async (dir, token = projectEpoch.current) => {
        if (!projectStillCurrent(token, dir)) return
        const seq = ++hintsSeq.current
        let result
        try {
          result = await callApi('/hints?dir=' + encodeURIComponent(dir))
        } catch (error) {
          if (projectStillCurrent(token, dir)) setNotice('读取背景失败：' + String(error && error.message ? error.message : error))
          return
        }
        if (!projectStillCurrent(token, dir) || seq !== hintsSeq.current) return
        if (!result.error) setHints({ tags: result.tags || [], note: result.note || '' })
      }

      const loadGlossaryInfo = async (dir, token = projectEpoch.current) => {
        if (!projectStillCurrent(token, dir)) return false
        const seq = ++glossarySeq.current
        let result
        try {
          result = await callApi('/glossary?dir=' + encodeURIComponent(dir))
        } catch {
          return false
        }
        if (!projectStillCurrent(token, dir) || seq !== glossarySeq.current) return false
        if (!result.error) setGlossaryInfo(result.glossary)
        let lib
        try {
          lib = await callApi('/library?dir=' + encodeURIComponent(dir))
        } catch {
          return false
        }
        if (!projectStillCurrent(token, dir) || seq !== glossarySeq.current) return false
        if (!lib.error) {
          setLibrary(lib.library)
          setSelectedSets(lib.selected || [])
        }
        return true
      }

      const openContextDialog = async () => {
        if (!detail) return
        const dir = detail.dir
        const token = projectEpoch.current
        await loadGlossaryInfo(dir, token)
        if (!projectStillCurrent(token, dir)) return
        setContextDialog(true)
      }

      const saveContext = async () => {
        if (!detail) return
        const dir = detail.dir
        const token = projectEpoch.current
        let result
        try {
          result = await callApi('/hints', {
            method: 'POST',
            body: JSON.stringify({ dir, tags: hints.tags, note: hints.note }),
          })
        } catch (error) {
          if (projectStillCurrent(token, dir)) setNotice('保存失败：' + String(error && error.message ? error.message : error))
          return
        }
        if (!projectStillCurrent(token, dir)) return
        if (result.error) {
          setNotice('保存失败：' + result.error)
          return
        }
        setHints(result.hints)
        setNotice('背景与标签已保存，下一次翻译会带上')
      }

      const addTag = () => {
        const tag = tagDraft.trim()
        if (!tag) return
        if (!hints.tags.includes(tag)) setHints({ ...hints, tags: [...hints.tags, tag].slice(0, 20) })
        setTagDraft('')
      }

      const importGlossary = async () => {
        if (!detail) return
        if (!glossaryText.trim()) {
          setNotice('请先粘贴 CSV 内容')
          return
        }
        const dir = detail.dir
        const token = projectEpoch.current
        let result
        try {
          result = await callApi('/glossary/import', {
            method: 'POST',
            body: JSON.stringify({ dir, text: glossaryText }),
          })
        } catch (error) {
          if (projectStillCurrent(token, dir)) setNotice('导入失败：' + String(error && error.message ? error.message : error))
          return
        }
        if (!projectStillCurrent(token, dir)) return
        if (result.error) {
          setNotice('导入失败：' + result.error)
          return
        }
        setGlossaryText('')
        await loadGlossaryInfo(dir, token)
        if (projectStillCurrent(token, dir)) {
          setNotice('术语表已导入：新增 ' + result.summary.added + '，更新 ' + result.summary.updated)
        }
      }

      const exportGlossary = async () => {
        if (!detail) return
        const dir = detail.dir
        const token = projectEpoch.current
        const result = await callApi('/glossary/export', { method: 'POST', body: JSON.stringify({ dir }) })
        if (!projectStillCurrent(token, dir)) return
        if (result.error) {
          setNotice('导出失败：' + result.error)
          return
        }
        setNotice('已导出 CSV：' + result.path)
      }

      const loadReview = async (dir, batchId, token = projectEpoch.current) => {
        if (!projectStillCurrent(token, dir)) return
        const seq = ++reviewSeq.current
        let status
        try {
          status = await callApi('/review/status?dir=' + encodeURIComponent(dir))
        } catch (error) {
          if (projectStillCurrent(token, dir) && seq === reviewSeq.current) {
            setNotice('读取翻译进度失败：' + String(error && error.message ? error.message : error))
          }
          return
        }
        if (!projectStillCurrent(token, dir) || seq !== reviewSeq.current) return
        if (status.error) {
          setReview(null)
          setReviewBatch(null)
          setOverview(null)
          setOverviewFresh(false)
          setAudit(null)
          setAuditDrafts({})
          return
        }
        setReview(status)
        setOverview(status.overview && status.overview.exists ? status.overview.overview : null)
        setOverviewFresh(Boolean(status.overview && status.overview.fresh))
        const wanted = batchId || status.next
        if (!wanted) {
          setReviewBatch(null)
          return
        }
        let got
        try {
          got = await callApi('/review/next?dir=' + encodeURIComponent(dir) + '&batch=' + encodeURIComponent(wanted))
        } catch (error) {
          if (projectStillCurrent(token, dir) && seq === reviewSeq.current) {
            setReviewBatch(null)
            setNotice('读取批次失败：' + String(error && error.message ? error.message : error))
          }
          return
        }
        if (!projectStillCurrent(token, dir) || seq !== reviewSeq.current) return
        setReviewBatch(got.error || got.done ? null : got)
      }

      const applyReview = async () => {
        if (!detail || !reviewBatch || !beginAction('applyReview')) return
        const dir = detail.dir
        const token = projectEpoch.current
        try {
          let result
          try {
            result = await callApi('/review/apply', {
              method: 'POST',
              body: JSON.stringify({ dir, batch: reviewBatch.batch, lines: reviewInput, allowEmpty: reviewAllowEmpty }),
            })
          } catch (error) {
            if (projectStillCurrent(token, dir)) setNotice('应用失败：' + String(error && error.message ? error.message : error))
            return
          }
          if (!projectStillCurrent(token, dir)) return
          if (result.error) {
            setNotice('应用失败：' + result.error)
            return
          }
          const skipped = result.skipped ? `，跳過 ${result.skipped} 段` : ''
          setNotice(`已应用批次 ${result.batch}：写入 ${result.cues} 条${skipped}`)
          setReviewInput('')
          await openProject({ dir })
        } finally {
          endAction('applyReview')
        }
      }

      const copyBatch = async () => {
        if (!reviewBatch) return
        try {
          await navigator.clipboard.writeText(reviewBatch.lines)
          setNotice('已复制批次 ' + reviewBatch.batch + '，粘贴给模型即可')
        } catch {
          setNotice('浏览器不允许写剪贴板，请手动选择下方文本复制')
        }
      }

      const openProject = async (project) => {
        if (!project || !project.dir) return
        const dir = project.dir
        const token = projectEpoch.current + 1
        projectEpoch.current = token
        const previousDir = activeProjectDir.current
        activeProjectDir.current = dir
        if (previousDir !== dir) {
          routeSeq.current += 1
          hintsSeq.current += 1
          glossarySeq.current += 1
          reviewSeq.current += 1
          setDetail(null)
          setEditing(false)
          setDraft([])
          setReview(null)
          setReviewBatch(null)
          setOverview(null)
          setOverviewFresh(false)
          setReviewInput('')
          setFeedbackDraft({})
          setBatchNote('')
          setTranslateError('')
          setWriteNotice('')
          setHints({ tags: [], note: '' })
          setGlossaryInfo(null)
          setSelectedSets([])
          setLlmRoute(null)
          clearClipCache()
        }
        let next
        try {
          next = await callApi('/project?dir=' + encodeURIComponent(dir))
        } catch (error) {
          if (projectStillCurrent(token, dir)) setNotice('读取项目失败：' + String(error && error.message ? error.message : error))
          return
        }
        if (!projectStillCurrent(token, dir)) return
        if (next.error) {
          setNotice('读取项目失败：' + next.error)
          return
        }
        setDetail(next)
        setEditing(false)
        setDraft(Array.isArray(next.cueList) ? next.cueList.map((cue) => ({ ...cue })) : [])
        setReviewInput('')
        setReviewBatch(null)
        setReview(null)
        setFeedbackDraft({})
        setBatchNote('')
        setTranslateError('')
        setWriteNotice('')
        loadRoute(next.dir, token)
        loadHints(next.dir, token)
        loadReview(next.dir, undefined, token)
        loadAuditInfo(next.dir, token)
      }

      const togglePin = async (project) => {
        const result = await callApi('/pin', {
          method: 'POST',
          body: JSON.stringify({ dir: project.dir, pinned: !project.pinned }),
        })
        if (result.error) setNotice('置顶失败：' + result.error)
        refresh()
      }

      const removeProject = async (dir, mode) => {
        const result = await callApi('/delete', { method: 'POST', body: JSON.stringify({ dir, mode }) })
        setDeleteDialog(null)
        if (result.error) {
          setNotice('删除失败：' + result.error)
          return
        }
        setNotice(mode === 'files' ? '已删除本地项目目录' : '已从列表移除（本地文件保留）')
        if (detail && detail.dir === dir) {
          closeProject()
        }
        refresh()
      }

      const restoreProject = async (project) => {
        const result = await callApi('/restore', { method: 'POST', body: JSON.stringify({ dir: project.dir }) })
        if (result.error) setNotice('恢复失败：' + result.error)
        refresh()
      }

      const updateDraft = (index, field, value) => {
        setDraft((current) =>
          current.map((cue, position) => {
            if (position !== index) return cue
            // typing text over a skipped range turns it back into a normal cue
            const next = { ...cue, [field]: value }
            if ((field === 'jp' || field === 'zh') && String(value).trim()) delete next.skip
            return next
          }),
        )
      }

      const saveEdits = async () => {
        if (!detail || !beginAction('saveCues')) return
        const dir = detail.dir
        const token = projectEpoch.current
        setWriteNotice('')
        try {
          const cues = draft.map((cue) => {
            const out = { from: cue.from, to: cue.to, jp: cue.jp, zh: cue.zh }
            if (cue.skip === true) out.skip = true
            // projectDetail carries effective times for every cue; only a fixed
            // (or just-nudged) cue should turn those back into manual timing.
            if (cue.fixed === true) {
              if (Number.isFinite(Number(cue.start))) out.start = Number(cue.start)
              if (Number.isFinite(Number(cue.end))) out.end = Number(cue.end)
            }
            return out
          })
          let result
          try {
            result = await callApi('/save-cues', {
              method: 'POST',
              body: JSON.stringify({ dir, cues, baseRevision: detail.revision ?? null }),
            })
          } catch (error) {
            setNotice('保存失败：' + String(error && error.message ? error.message : error))
            return
          }
          if (result.code === 'CUES_CHANGED') {
            const message = '保存已取消：项目字幕已被其他操作更新。请重新打开项目，确认最新内容后再修改并保存。'
            setWriteNotice(message)
            setNotice(message)
            return
          }
          if (result.error) {
            setNotice('保存失败：' + result.error)
            return
          }
          if (!projectStillCurrent(token, dir)) return
          setNotice('已保存 ' + result.count + ' 条 cue')
          await openProject({ dir })
        } finally {
          endAction('saveCues')
        }
      }

      const importCues = async () => {
        if (!detail || !cueSource.trim()) {
          setNotice('请先选择项目并填写字幕内容文件的绝对路径')
          return
        }
        if (!beginAction('importCues')) return
        const dir = detail.dir
        const token = projectEpoch.current
        setWriteNotice('')
        try {
          let result
          try {
            result = await callApi('/import-cues', {
              method: 'POST',
              body: JSON.stringify({ dir, from: cueSource.trim(), baseRevision: detail.revision ?? null }),
            })
          } catch (error) {
            setNotice('导入失败：' + String(error && error.message ? error.message : error))
            return
          }
          if (result.code === 'CUES_CHANGED') {
            const message = '导入已取消：项目字幕已被其他操作更新。请重新打开项目，确认最新内容后再导入。'
            setWriteNotice(message)
            setNotice(message)
            return
          }
          if (result.error) {
            setNotice('导入失败：' + result.error)
            return
          }
          if (!projectStillCurrent(token, dir)) return
          setNotice('已导入字幕内容')
          await openProject({ dir })
        } finally {
          endAction('importCues')
        }
      }

      const exportSrt = async (location) => {
        if (!detail || !beginAction('exportSrt')) return
        const dir = detail.dir
        const token = projectEpoch.current
        try {
          let result
          try {
            result = await callApi('/export', { method: 'POST', body: JSON.stringify({ dir, location }) })
          } catch (error) {
            if (projectStillCurrent(token, dir)) setNotice('导出失败：' + String(error && error.message ? error.message : error))
            return
          }
          if (!projectStillCurrent(token, dir)) return
          if (result.error) {
            setNotice('导出失败：' + result.error + (result.details ? '（' + result.details.join('; ') + '）' : ''))
            return
          }
          const renamed = result.backup ? '；旧字幕改名为 ' + shortPath(result.backup) : ''
          const where = location === 'video' ? '视频目录' : '项目目录'
          setNotice('已导出 ' + result.stats.cues + ' 条字幕到' + where + '：' + shortPath(result.out) + renamed)
          await openProject({ dir })
          refresh()
        } finally {
          endAction('exportSrt')
        }
      }

      const currentSet = library.sets.find((set) => set.id === libSetId) || null
      const effectiveSetIds = [
        ...library.sets.filter((set) => set.default === true).map((set) => set.id),
        ...selectedSets,
      ]
      const selectedPresets = effectiveSetIds.flatMap((id) => {
        const set = library.sets.find((item) => item.id === id)
        return set ? set.hints.map((hint) => ({ ...hint, setId: set.id, setTitle: set.title })) : []
      })

      const components = (status && status.components) || []
      const jobs = (status && status.jobs) || []
      const visibleProjects = projects.filter((project) => showHidden || !project.hidden)

      // --- cue editing helpers -------------------------------------------------
      const splitPoint = (text, ratio) => {
        if (!text) return 0
        const marks = '。！？、，,.!? '
        let best = -1
        let bestDistance = Infinity
        for (let position = 0; position < text.length; position += 1) {
          if (!marks.includes(text[position])) continue
          const distance = Math.abs((position + 1) / text.length - ratio)
          if (distance < bestDistance) {
            bestDistance = distance
            best = position + 1
          }
        }
        const cut = best === -1 ? Math.round(text.length * ratio) : best
        return Math.min(Math.max(cut, 1), text.length - 1)
      }

      const splitCue = (index) => {
        setDraft((current) => {
          const cue = current[index]
          if (!cue) return current
          const jpText = String(cue.jp || '')
          const zhText = String(cue.zh || '')
          if (jpText.length < 4) return current
          const jpCut = splitPoint(jpText, 0.5)
          const zhCut = zhText.length > 2 ? splitPoint(zhText, 0.5) : zhText.length
          const span = Math.max(0.4, Number(cue.end) - Number(cue.start))
          const mid = +(Number(cue.start) + span * (jpCut / Math.max(1, jpText.length))).toFixed(2)
          const first = {
            from: cue.from,
            to: cue.to,
            jp: jpText.slice(0, jpCut).trim(),
            zh: zhText.slice(0, zhCut).trim(),
            start: Number(cue.start),
            end: mid,
            fixed: true,
          }
          const second = {
            from: cue.from,
            to: cue.to,
            jp: jpText.slice(jpCut).trim(),
            zh: zhText.slice(zhCut).trim(),
            start: mid,
            end: Number(cue.end),
            fixed: true,
          }
          return [...current.slice(0, index), first, second, ...current.slice(index + 1)]
        })
      }

      const mergeNext = (index) => {
        setDraft((current) => {
          const first = current[index]
          const second = current[index + 1]
          if (!first || !second) return current
          const merged = {
            from: first.from,
            to: second.to,
            jp: String(first.jp || '') + String(second.jp || ''),
            zh: String(first.zh || '') + String(second.zh || ''),
            start: Math.min(Number(first.start), Number(second.start)),
            end: Math.max(Number(first.end), Number(second.end)),
            fixed: true,
          }
          return [...current.slice(0, index), merged, ...current.slice(index + 2)]
        })
      }

      const nudgeTime = (index, edge, delta) => {
        setDraft((current) =>
          current.map((cue, position) => {
            if (position !== index) return cue
            if (edge === 'start') {
              const start = Math.max(0, +(Number(cue.start) + delta).toFixed(2))
              return { ...cue, start, end: Math.max(Number(cue.end), start + 0.2), fixed: true }
            }
            const end = +(Number(cue.end) + delta).toFixed(2)
            return { ...cue, end: Math.max(end, Number(cue.start) + 0.2), fixed: true }
          }),
        )
      }

      const resetTimes = () => {
        setDraft((current) =>
          current.map((cue) => ({
            from: cue.from,
            to: cue.to,
            jp: cue.jp,
            zh: cue.zh,
            ...(cue.skip === true ? { skip: true } : {}),
          })),
        )
      }

      const small = { ...button, padding: '2px 7px', fontSize: 11, minHeight: 26 }
      const chipButton = { ...quietButton, padding: '0 10px', minHeight: 26, height: 26, fontSize: 12, lineHeight: 1 }
      const iconButton = { ...chipButton, width: 26, padding: 0, justifyContent: 'center' }
    /** Between the tiny inline buttons and the main toolbar actions. */
    const medium = { ...button, padding: '4px 10px', fontSize: 12, minHeight: 30 }

      const auditSuspects = audit && audit.audit && Array.isArray(audit.audit.suspects) ? audit.audit.suspects : []
      const auditItems = audit && audit.review && Array.isArray(audit.review.items)
        ? audit.review.items.filter((item) => item.action !== 'keep' && item.decision !== 'accepted' && item.decision !== 'ignored')
        : []
      const auditPending = auditItems.length
      const clipIsLoading = (start, end) => Boolean(detail && clipPlayer && !clipPlayer.url && clipPlayer.key === clipKeyFor(detail.dir, start, end))

      return h(
        'div',
        { className: 'subs-scope', style: { color: tokens.text, fontSize: 13, userSelect: 'none', WebkitUserSelect: 'none' } },
        h('style', { dangerouslySetInnerHTML: { __html: STYLE_SHEET } }),

        showHeader
          ? h(
              'div',
              { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 12, marginBottom: 14 } },
              h(
                'div',
                { style: { minWidth: 0 } },
                h('div', { style: { fontSize: 18, fontWeight: 600, marginBottom: 4 } }, '字幕工作台'),
                h('div', { style: code }, '日语视频 → 中日双语字幕 · 自带 ffmpeg / Python / Whisper 运行时 · ' + BUILD),
              ),
              h(
                'div',
                { style: { display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 6, flexShrink: 0 } },
                h(B, { style: medium, onClick: openLibrary }, '术语库'),
                h(B, { style: medium, onClick: () => setHelpDialog(true) }, '使用说明'),
              ),
            )
          : null,

        clipPlayer
          ? h(
              'div',
              {
                key: 'clip-player',
                style: {
                  position: 'fixed',
                  bottom: 16,
                  left: '50%',
                  transform: 'translateX(-50%)',
                  zIndex: 3000,
                  width: 'min(640px, calc(100vw - 32px))',
                  boxSizing: 'border-box',
                  padding: '10px 12px',
                  border: '1px solid ' + tokens.border,
                  borderRadius: 12,
                  background: 'var(--dsw-alias-bg-primary, #1b1f27)',
                  color: tokens.text,
                  boxShadow: '0 16px 40px rgba(0,0,0,0.35)',
                },
              },
              h(
                'div',
                { style: { display: 'flex', alignItems: 'center', gap: 6, marginBottom: 6 } },
                h('div', { style: { flex: 1, minWidth: 0, fontSize: 11, color: tokens.muted, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, '试听：' + (clipPlayer.label || '原声片段') + (clipPlayer.url ? '' : ' · 正在加载…')),
                clipPlayer.url
                  ? h(B, { style: small, onClick: toggleClipRate, title: '切换试听速度' }, clipPlayer.rate === 1 ? '速度 1×' : '速度 0.75×')
                  : null,
                clipPlayer.url
                  ? h(B, { style: clipPlayer.loop ? { ...small, color: tokens.accent, borderColor: tokens.accent } : small, onClick: toggleClipLoop, title: '循环播放当前片段' }, clipPlayer.loop ? '循环中' : '循环')
                  : null,
                h(B, { style: small, onClick: stopClip, title: '关闭试听播放器' }, '关闭'),
              ),
              clipPlayer.url
                ? h('audio', {
                    ref: clipAudioRef,
                    src: clipPlayer.url,
                    controls: true,
                    preload: 'auto',
                    style: { width: '100%', height: 32, display: 'block' },
                    onError: () => setNotice('试听音频播放失败'),
                  })
                : h('div', { style: { fontSize: 12, color: tokens.muted, padding: '2px 0 4px' } }, '正在准备试听片段…'),
            )
          : null,

        h(
          'div',
          { style: { ...card } },
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6 } },
            h('strong', null, '字幕工作台'),
            h(Badge, { ok: Boolean(status && status.ready) }, status && status.ready ? '就绪' : '未就绪'),
          ),
          h('div', { style: code }, status ? status.root : '读取运行时状态…'),
          h(
            'div',
            { style: { display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 8 } },
            components.map((component) => {
              const color = component.status === 'managed' ? tokens.ok : component.status === 'external' ? tokens.info : tokens.warn
              return h(
                'span',
                {
                  key: component.name,
                  className: 'subs-badge',
                  title: component.path || '未安装',
                  style: {
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 4,
                    fontSize: 11,
                    padding: '2px 4px 2px 8px',
                    borderRadius: 999,
                    border: '1px solid ' + color,
                    color,
                    cursor: 'pointer',
                  },
                  onClick: () => {
                    setComponentDialog(componentDialog === component.name ? '' : component.name)
                    setComponentPath('')
                  },
                },
                (component.status === 'missing' ? '× ' : '✓ ') + component.label,
                component.removable
                  ? h(B,
                      {
                        title: '删除这个组件',
                        className: 'subs-x',
                        style: {
                          border: '1px solid ' + color,
                          background: 'transparent',
                          color,
                          borderRadius: 999,
                          width: 16,
                          height: 16,
                          lineHeight: '12px',
                          fontSize: 11,
                          cursor: 'pointer',
                          padding: 0,
                        },
                        onClick: (event) => {
                          event.stopPropagation()
                          setRemoveDialog(removeDialog === component.name ? '' : component.name)
                        },
                      },
                      '×',
                    )
                  : null,
              )
            }),
          ),

          status && status.backend
            ? h('div', { style: { ...code, marginTop: 6 } }, '后端：' + status.backend + ' · 模型：' + status.model)
            : null,
          h('div', { style: { marginTop: 8, fontSize: 11, color: tokens.muted, lineHeight: 1.6 } }, '首次使用先安装运行时；翻译用 DSH 已配置的模型'),
        ),

        h(
          'div',
          { style: { ...card } },
          h(
            'div',
            { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 } },
            h('div', { style: sectionTitle }, '运行时'),
            h(B, { style: small, onClick: () => setRuntimeOpen(!runtimeOpen) }, runtimeOpen ? '收起' : '展开'),
          ),
          runtimeOpen
            ? [
                h(
                  'div',
                  { key: 'sources', style: { marginBottom: 8 } },
                  h('div', { style: sectionTitle }, '下载源'),
                  sourceRows(),
                  h(B, { style: { ...small, marginTop: 6 }, onClick: probeSources }, '重新测速'),
                ),
                h(
                  'div',
                  { key: 'dir', style: { display: 'flex', gap: 6 } },
                  h('input', {
                    style: input,
                    value: installDirDraft,
                    placeholder: '安装目录（默认 %LOCALAPPDATA%\\DshSubtitle）',
                    onChange: (event) => setInstallDirDraft(event.target.value),
                    onBlur: (event) => commitInstallDir(event.target.value),
                    onKeyDown: (event) => {
                      if (event.key !== 'Enter') return
                      event.preventDefault()
                      commitInstallDir(event.currentTarget.value)
                    },
                  }),
                  h(
                    B,
                    { style: { ...button, flex: '0 0 auto' }, onClick: () => browseFor('dir', installDirDraft) },
                    '浏览',
                  ),
                ),
                h(
                  'label',
                  { key: 'model', style: { display: 'flex', gap: 6, alignItems: 'center', margin: '8px 0', fontSize: 12, color: tokens.muted } },
                  h('input', { type: 'checkbox', checked: withModel, onChange: (event) => setWithModel(event.target.checked) }),
                  '同时下载 Whisper 模型（约 1.5 GB）',
                ),
                h(B, { key: 'install', style: primary, onClick: install, disabled: pendingActions.install }, '安装 / 修复运行时'),
                h(
                  'div',
                  { key: 'migrate', style: { marginTop: 10, paddingTop: 8, borderTop: '1px solid ' + tokens.border } },
                  h('div', { style: sectionTitle }, '迁移运行时'),
                  h(
                    'div',
                    { style: { ...code, color: status && status.managed ? tokens.muted : tokens.warn } },
                    status && status.managed
                      ? '当前目录由本插件安装，可以整体搬走（原目录会被移除）'
                      : '当前目录不是本插件安装的，不允许迁移',
                  ),
                  h('input', {
                    style: { ...input, marginTop: 6 },
                    value: migrateTarget,
                    placeholder: '目标目录，例如 %LOCALAPPDATA%\\DshSubtitle',
                    onChange: (event) => setMigrateTarget(event.target.value),
                  }),
                  h(B, { style: { ...button, marginTop: 6 }, onClick: migrate, disabled: pendingActions.migrate }, '一键迁移'),
                ),
              ]
            : h('div', { style: code }, status && status.ready ? '已就绪，展开可安装、迁移或管理组件' : '未就绪，展开进行安装'),
        ),

        h(
          'div',
          { style: { ...card } },
          h('div', { style: sectionTitle }, '转写'),
          h(
            'div',
            { style: { display: 'flex', gap: 6 } },
            h('input', {
              style: input,
              value: media,
              placeholder: '视频或音频的绝对路径，例如 %USERPROFILE%\\Videos\\foo.mp4',
              onChange: (event) => setMedia(event.target.value),
            }),
            h(
              B,
              {
                style: { ...button, flex: '0 0 auto' },
                onClick: () => {
                  const cut = media.lastIndexOf('\\')
                  browseFor('file', cut > 2 ? media.slice(0, cut) : '')
                },
              },
              '浏览',
            ),
          ),
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: 8, marginTop: 8, flexWrap: 'wrap' } },
            h(B, { style: primary, onClick: transcribe, disabled: pendingActions.transcribe }, '开始转写'),
            h(
              B,
              {
                key: 'post-process-toggle',
                style: { ...medium, marginLeft: 'auto' },
                'aria-expanded': postProcessOpen,
                onClick: () => setPostProcessOpen((value) => !value),
              },
              '转写后处理 · ' + (postProcessOpen ? '收起 ▴' : '展开 ▾'),
            ),
          ),
          postProcessOpen
            ? h(
              'div',
              { style: { marginTop: 8, padding: '8px 10px', border: '1px solid ' + tokens.border, borderRadius: 8, display: 'flex', flexDirection: 'column', gap: 5, fontSize: 11, color: tokens.muted, lineHeight: 1.6 } },
              h(
                'label',
                { style: { display: 'flex', gap: 6, alignItems: 'center' } },
                h('input', { type: 'checkbox', checked: autoCleanupOn, onChange: (event) => setAutoCleanupOn(event.target.checked) }),
                '自动清理回卷重复与短促幻听',
              ),
              h(
                'label',
                { style: { display: 'flex', gap: 6, alignItems: 'flex-start', opacity: autoCleanupOn ? 1 : 0.55 } },
                h('input', {
                  type: 'checkbox',
                  style: { marginTop: 3 },
                  checked: strongIsolationOn,
                  disabled: !autoCleanupOn,
                  onChange: (event) => setStrongIsolationOn(event.target.checked),
                }),
                '强隔离：额外删除前后静默 ≥3 秒的孤立短应答（更激进，可能误删真实短句）',
              ),
              h(
                'label',
                { style: { display: 'flex', gap: 6, alignItems: 'center' } },
                h('input', { type: 'checkbox', checked: speakerCheckOn, onChange: (event) => setSpeakerCheckOn(event.target.checked) }),
                '检测疑似说话人变化（仅写入提示，不改字幕）',
              ),
            )
            : null,
        ),

        h(
          'div',
          { style: { ...card } },
          h(
            'div',
            { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 } },
            h('div', { style: sectionTitle }, '任务'),
            jobs.some((job) => job.status !== 'running')
              ? h(B, { style: medium, onClick: clearTasks }, '清空已结束')
              : null,
          ),
          jobs.length === 0
            ? h('div', { style: { ...code, marginTop: 4 } }, '暂无任务')
            : jobs.map((job) =>
                h(
                  'div',
                  { key: job.id, style: { padding: '12px 0', borderBottom: '1px solid ' + tokens.border } },
                  h(
                    'div',
                    { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, marginBottom: 2 } },
                    h(
                      'span',
                      { style: { fontSize: 13, fontWeight: 500 } },
                      (KIND_LABEL[job.kind] || job.kind) + ' · ' + (STATUS_LABEL[job.status] || job.status),
                    ),
                    h(
                      'span',
                      { style: { display: 'flex', gap: 6, alignItems: 'center' } },
                      h('span', { style: code }, job.pct + '% ' + (PHASE_LABEL[job.phase] || job.phase || '')),
                      job.status === 'running'
                        ? h(B, { style: medium, onClick: () => cancelTask(job.id) }, '取消')
                        : h(B, { style: medium, onClick: () => removeTask(job.id) }, '删除'),
                    ),
                  ),
                  h(Progress, { pct: job.pct, status: job.status }),
                  job.msg ? h('div', { style: { ...code, marginTop: 4 } }, job.msg) : null,
                  job.error ? h('div', { style: { ...code, color: tokens.danger, marginTop: 8 } }, job.error) : null,
                  job.projectDir ? h('div', { style: { ...code, marginTop: 4 } }, job.projectDir) : null,
                ),
              ),
        ),

        h(
          'div',
          { style: { ...card } },
          h(
            'div',
            { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 } },
            h('div', { style: sectionTitle }, '项目'),
            h(
              'label',
              { style: { display: 'flex', gap: 4, alignItems: 'center', fontSize: 11, color: tokens.muted }, title: '只从列表移除、文件仍保留的项目会出现在这里，可以再恢复' },
              h('input', { type: 'checkbox', checked: showHidden, onChange: (event) => setShowHidden(event.target.checked) }),
              '显示已移除的项目',
            ),
          ),
          h(
            'div',
            { style: { display: 'flex', gap: 8, alignItems: 'center', marginBottom: 8, flexWrap: 'wrap' } },
            h(
              'span',
              { style: { ...code, fontSize: 11, flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', userSelect: 'text' } },
              projectsInfo ? projectsInfo.projectsDir : '项目目录读取中…',
            ),
            h(B, { style: medium, onClick: openProjectsDialog }, '更改目录'),
            h(B, { style: medium, onClick: openProjectsFolder }, '打开目录'),
          ),
          visibleProjects.length === 0
            ? h('div', { style: code }, '还没有项目，先在下面转写一个视频')
            : h(
                'div',
                { style: { display: 'flex', flexDirection: 'column', gap: 6, maxHeight: 'min(50vh, 480px)', overflowY: 'auto', paddingRight: 6, scrollbarWidth: 'thin' } },
                visibleProjects.map((project) =>
                  h(
                    'div',
                    { key: project.dir, className: 'subs-row', style: { display: 'flex', flexDirection: 'column', gap: 4, padding: 6, marginLeft: -6, marginRight: -6, borderRadius: 8 } },
                    h(
                      'div',
                      { style: { display: 'flex', alignItems: 'center', gap: 6 } },
                      h(B,
                        {
                          style: { ...button, flex: 1, textAlign: 'left', opacity: project.hidden ? 0.55 : 1 },
                          onClick: () => openProject(project),
                        },
                        project.name,
                      ),
                      project.review && project.review.translated < project.review.batches
                        ? h(B, {
                            style: { ...primary, padding: '4px 10px', flex: '0 0 auto' },
                            onClick: () => openProject(project),
                          }, project.review.translated === 0 ? '开始翻译' : '继续翻译')
                        : [
                            h(B, {
                              key: 'export-project',
                              style: { ...medium, flex: '0 0 auto' },
                              title: '导出到项目目录',
                              onClick: () => exportProject(project.dir),
                            }, '导出到项目'),
                            h(B, {
                              key: 'export-video',
                              style: { ...medium, flex: '0 0 auto' },
                              title: '导出到视频目录，文件名与视频一致',
                              onClick: () => exportProject(project.dir, 'video'),
                            }, '导出到视频'),
                          ],
                      h(B, {
                        style: { ...button, padding: '6px 8px' },
                        title: project.pinned ? '取消置顶' : '置顶',
                        onClick: () => togglePin(project),
                      }, project.pinned ? '★' : '☆'),
                      h(B, {
                        style: { ...dangerButton, padding: '6px 8px' },
                        title: '删除',
                        onClick: () => setDeleteDialog({ dir: project.dir, name: project.name }),
                      }, '删除'),
                      project.hidden
                        ? h(B, {
                            style: { ...button, padding: '6px 8px' },
                            title: '恢复显示',
                            onClick: () => restoreProject(project),
                          }, '恢复到列表')
                        : null,
                    ),
                    h(
                      'div',
                      { style: { ...code, display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' } },
                      h('span', null, project.fragments + ' 句'),
                      h('span', null, project.cues + ' 条字幕'),
                      reviewLabel(project.review),
                      project.srt ? h('span', null, 'SRT') : null,
                      project.hidden ? h('span', { style: { color: tokens.danger } }, '已从列表移除') : null,
                    ),
                  ),
                ),
              ),
        ),

        detail
          ? h(Modal, {
              title: detail.name,
              subtitle: detail.stats ? detail.stats.cues + ' 条 · 平均 ' + detail.stats.avgDuration + 's' : '',
              width: 'min(880px, 94vw)',
              height: '84vh',
              scrollPaddingRight: 12,
              onClose: closeProject,
              actions: [
                h(B, { key: 'close', style: quietButton, onClick: closeProject }, '关闭'),
              ],
              children: [
                h(
                  'div',
                  { key: 'stepper', style: { display: 'flex', gap: 6, alignItems: 'center', marginBottom: 8, fontSize: 12, color: tokens.muted, flexWrap: 'wrap' } },
                  h('span', { style: { color: tokens.ok } }, '① 转写 ✓'),
                  h('span', null, '→'),
                  h('span', { style: review && review.translated >= review.batches ? { color: tokens.ok } : { color: tokens.text } }, review ? '② 翻译 ' + review.translated + '/' + review.batches + ' 批' : '② 翻译 …'),
                  h('span', null, '→'),
                  h('span', null, '③ 导出字幕'),
                ),
                detail.errors && detail.errors.length
                  ? h('div', { key: 'errors', style: { ...code, color: tokens.danger, marginBottom: 8 } }, detail.errors.join('；'))
                  : null,
                writeNotice
                  ? h(
                      'div',
                      {
                        key: 'write-notice',
                        role: 'alert',
                        style: { ...code, color: tokens.danger, marginBottom: 8, padding: 8, border: '1px solid ' + tokens.danger, borderRadius: 6 },
                      },
                      writeNotice,
                    )
                  : null,
                h(
                  'div',
                  { key: 'toolbar', style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
                  h(B, { key: 'export-srt', style: primary, onClick: () => exportSrt(), disabled: pendingActions.exportSrt }, '导出字幕'),
                  h(B, { key: 'export-video', style: button, onClick: () => exportSrt('video'), disabled: pendingActions.exportSrt }, '导出到视频目录'),
                  h(B,
                    {
                      key: 'toggle-editing',
                      style: editing ? primary : button,
                      onClick: () => {
                        if (!editing) setDraft((detail.cueList || []).map((cue) => ({ ...cue })))
                        setEditing(!editing)
                      },
                      disabled: !detail.cueList || detail.cueList.length === 0,
                    },
                    editing ? '取消修改' : '逐条修改',
                  ),
                  editing
                    ? h(B, { key: 'save-edits', style: primary, onClick: saveEdits, disabled: pendingActions.saveCues }, '保存修改')
                    : h(B, { key: 'refresh-project', style: button, onClick: () => openProject(detail) }, '刷新'),
                  editing ? h(B, { key: 'reset-times', style: quietButton, onClick: resetTimes }, '全部恢复自动时间') : null,
                  h(B, { key: 'tidy', style: button, onClick: () => setMergeDialog(true), disabled: editing || translateBusy || pendingActions.tidy }, '整理字幕'),
                  h(B, { key: 'resplit', style: button, onClick: resplitNow, disabled: editing || translateBusy }, '智能拆分'),
                  h(B, { key: 'quality', style: button, onClick: openQuality, disabled: !detail.cueList || detail.cueList.length === 0 }, '质量报告'),
                  h(B, { key: 'speakers', style: button, onClick: openSpeakers, disabled: editing }, '说话人'),
                  h(
                    B,
                    { key: 'overview', style: button, onClick: understandNow, disabled: editing || translateBusy || !review },
                    overviewBusy ? 'AI 通读中…' : overview ? '重新通读全片' : 'AI通读全片',
                  ),
                  h(
                    B,
                    { key: 'audit', style: button, onClick: auditNow, disabled: editing || translateBusy || !review },
                    auditBusy ? 'AI 识别复核中…' : audit && audit.review ? '重新识别复核' : 'AI识别复核',
                  ),
                  h(B, { key: 'delete-audio', style: quietButton, onClick: () => setAudioDialog(true) }, '删除音频'),
                ),
                !editing && review && review.batches > 0 && review.translated < review.batches
                  ? h(
                      'div',
                      { key: 'review', style: { marginTop: 10, padding: 10, border: '1px solid ' + tokens.border, borderRadius: 8 } },
                      h(
                        'div',
                        { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
                        h('div', { style: sectionTitle }, '自动翻译 · 第 ' + (reviewBatch ? reviewBatch.batch.replace('-', '–') : '…') + ' 句'),
                        h('span', { style: code }, llmRoute && llmRoute.active ? llmRoute.active.provider + '/' + llmRoute.active.model : '模型解析中…'),
                        h(B, { style: medium, onClick: () => loadRoute(detail.dir) }, '刷新模型'),
                      ),
                      llmRoute && llmRoute.providers && llmRoute.providers.length > 0
                        ? h(RouteSelect, {
                            value: llmRoute.active ? llmRoute.active.provider + '/' + llmRoute.active.model : '',
                            placeholder: '选择模型',
                            options: llmRoute.providers.flatMap((provider) =>
                              provider.models.map((model) => ({
                                value: provider.id + '/' + model,
                                label: provider.name + ' · ' + model,
                              })),
                            ),
                            onChange: chooseRoute,
                          })
                        : null,
                      h(
                        'div',
                        { style: { display: 'flex', gap: 6, marginTop: 8, alignItems: 'center', flexWrap: 'wrap' } },
                        hints.tags.length > 0
                          ? hints.tags.map((tag) => h('span', { key: tag, style: { ...small, cursor: 'default', padding: '2px 8px', opacity: 0.9 } }, '#' + tag))
                          : h('span', { style: { ...code, marginRight: 4 } }, '未设置背景标签'),
                        h(B, { style: medium, onClick: openContextDialog }, '背景与术语'),
                      ),
                      h(
                        'div',
                        { style: { display: 'flex', gap: 6, marginTop: 8, flexWrap: 'wrap' } },
                        h(B, { style: primary, onClick: () => translateNow(false), disabled: translateBusy || !reviewBatch }, translateBusy ? translateNotice || '翻译中…' : '自动翻译本批'),
                        h(B, { style: button, onClick: () => translateNow(true), disabled: translateBusy }, '自动翻译全部剩余'),
                        translateJobId
                          ? h(B, {
                              style: dangerButton,
                              onClick: async () => {
                                let result
                                try {
                                  result = await callApi('/job/cancel', { method: 'POST', body: JSON.stringify({ id: translateJobId }) })
                                } catch (error) {
                                  setNotice('取消请求失败：' + String(error && error.message ? error.message : error))
                                  return
                                }
                                if (result.error || result.ok === false) {
                                  setNotice('取消请求失败：' + (result.error || '任务已结束或不存在'))
                                  return
                                }
                                setNotice(overviewBusy ? '已请求取消通读' : '已请求取消翻译')
                              },
                            }, overviewBusy ? '停止通读' : '停止翻译')
                          : null,
                        h(B, { style: small, onClick: () => loadReview(detail.dir) }, '刷新进度'),
                        h(
                          'label',
                          { style: { display: 'flex', gap: 4, alignItems: 'center', fontSize: 11, color: tokens.muted } },
                          h('input', { type: 'checkbox', checked: proofread, onChange: (event) => setProofread(event.target.checked) }),
                          'AI 先通读全片，再校正日文',
                        ),
                        h(
                          'label',
                          { style: { display: 'flex', gap: 4, alignItems: 'center', fontSize: 11, color: tokens.muted } },
                          h('input', { type: 'checkbox', checked: fastTranslate, onChange: (event) => setFastTranslate(event.target.checked) }),
                          '并发翻译（更快，可能触发限流）',
                        ),
                      ),
                      proofread
                        ? h(
                            'div',
                            { style: { marginTop: 6, fontSize: 10, color: tokens.muted, lineHeight: 1.6 } },
                            '勾选后，如果还没有全片摘要，会先用 AI 通读整片，整理内容梗概、人物关系和专名，再带着这些信息逐批校正日文并翻译；不需要你懂日语。',
                          )
                        : null,
                      translateError
                        ? h(
                            'div',
                            { style: { marginTop: 8, padding: 8, borderRadius: 6, border: '1px solid ' + tokens.danger, color: tokens.danger, fontSize: 11, lineHeight: 1.6, userSelect: 'text' } },
                            '翻译失败：' + translateError,
                          )
                        : null,
                      reviewBatch && reviewBatch.cues && reviewBatch.cues.length > 0
                        ? h(
                            'div',
                            { style: { marginTop: 10 } },
                            h('div', { style: sectionTitle }, '这一段的结果与意见'),
                            reviewBatch.cues.map((cue) =>
                              h(
                                'div',
                                { key: cue.from + '-' + cue.to, style: { padding: '6px 0', borderTop: '1px solid ' + tokens.border } },
                                h('div', { style: code }, cue.from + '-' + cue.to + (cue.skip ? ' · 跳过' : '')),
                                h('div', null, cue.jp),
                                h('div', { style: { color: tokens.muted } }, cue.zh || '（空）'),
                                h('input', {
                                  style: { ...input, marginTop: 4, fontSize: 11 },
                                  placeholder: '对这一条的意见，例如：称呼应译成“老板”',
                                  value: feedbackDraft[cue.from + '-' + cue.to] || '',
                                  onChange: (event) => setFeedbackDraft({ ...feedbackDraft, [cue.from + '-' + cue.to]: event.target.value }),
                                }),
                              ),
                            ),
                            h('input', {
                              style: { ...input, marginTop: 8, fontSize: 11 },
                              placeholder: '整批意见（可选）',
                              value: batchNote,
                              onChange: (event) => setBatchNote(event.target.value),
                            }),
                            h(
                              'div',
                              { style: { display: 'flex', gap: 6, marginTop: 8, flexWrap: 'wrap' } },
                              h(B, { style: button, onClick: saveFeedbackAndRetranslate, disabled: translateBusy || pendingActions.saveFeedback }, '保存意见并重译本批'),
                              h(B, { style: small, onClick: () => { setFeedbackDraft({}); setBatchNote('') } }, '清空意见'),
                            ),
                          )
                        : null,
                      h(
                        'details',
                        { style: { marginTop: 10 } },
                        h('summary', { style: { cursor: 'pointer', fontSize: 11, color: tokens.muted } }, '手动：复制批次 / 粘贴模型结果'),
                        h('textarea', {
                          readOnly: true,
                          value: reviewBatch ? reviewBatch.lines : '',
                          onFocus: (event) => event.target.select(),
                          style: { ...input, height: 110, fontSize: 11, marginTop: 6, fontFamily: 'ui-monospace, monospace' },
                        }),
                        h('div', { style: { display: 'flex', gap: 6, marginTop: 6 } }, h(B, { style: small, onClick: copyBatch, disabled: !reviewBatch }, '复制本批')),
                        h('textarea', {
                          placeholder: '粘贴 from-to|jp|zh 行',
                          value: reviewInput,
                          onChange: (event) => setReviewInput(event.target.value),
                          style: { ...input, height: 100, fontSize: 11, marginTop: 6, fontFamily: 'ui-monospace, monospace' },
                        }),
                        h(
                          'div',
                          { style: { display: 'flex', gap: 8, marginTop: 6, alignItems: 'center' } },
                          h(B, { style: primary, onClick: applyReview, disabled: !reviewBatch || !reviewInput.trim() || pendingActions.applyReview }, '应用本批'),
                          h(
                            'label',
                            { style: { display: 'flex', gap: 4, alignItems: 'center', fontSize: 11, color: tokens.muted } },
                            h('input', { type: 'checkbox', checked: reviewAllowEmpty, onChange: (event) => setReviewAllowEmpty(event.target.checked) }),
                            '允许空中文',
                          ),
                        ),
                      ),
                    )
                  : h(
                      'div',
                      { key: 'review-done', style: { marginTop: 10, padding: 10, border: '1px solid ' + tokens.border, borderRadius: 8 } },
                      h('div', { style: { ...code, color: review && review.batches > 0 ? tokens.ok : tokens.muted, marginBottom: 8 } }, review && review.batches > 0 ? '已全部翻译完成，可以导出字幕了' : '还没有字幕内容，点上面的「自动翻译本批」开始'),
                      h(B, { style: primary, onClick: () => exportSrt(), disabled: pendingActions.exportSrt }, '导出字幕'),
                    ),
                overview && !editing
                  ? h(
                      'details',
                      { key: 'overview', style: { marginTop: 10, padding: 10, border: '1px solid ' + tokens.border, borderRadius: 8 } },
                      h('summary', { style: { cursor: 'pointer', fontSize: 11, color: tokens.accent, outline: 'none' } }, 'AI 全片摘要 · ' + (overview.title || '已通读全片') + (overviewFresh ? '' : ' · 已过期（转写已变化，建议重新通读全片）')),
                      h(
                        'div',
                        { style: { marginTop: 8, fontSize: 12, lineHeight: 1.8, userSelect: 'text' } },
                        h('div', null, overview.summary),
                        overview.people && overview.people.length > 0
                          ? h('div', { style: { marginTop: 6 } }, '人物：' + overview.people.map((person) => person.name + (person.role ? '（' + person.role + '）' : '')).join('；'))
                          : null,
                        overview.terms && overview.terms.length > 0
                          ? h('div', { style: { marginTop: 6 } }, '专名：' + overview.terms.map((term) => (term.jp || term.name || '') + (term.zh ? ' → ' + term.zh : '')).join('；'))
                          : null,
                        overview.source
                          ? h(
                              'div',
                              { style: { ...code, marginTop: 8 } },
                              '来源：' + (overview.source.kind === 'cues' ? '校对后的日文字幕' : '原始 ASR') + ' · ' + overview.source.chars + ' 字' + (overview.route ? ' · ' + overview.route.provider + '/' + overview.route.model : ''),
                            )
                          : null,
                      ),
                    )
                  : null,
                !editing && audit && audit.audit
                  ? h(
                      'details',
                      { key: 'audit', style: { marginTop: 10, padding: 10, border: '1px solid ' + tokens.border, borderRadius: 8 } },
                      h('summary', { style: { cursor: 'pointer', fontSize: 11, color: tokens.accent, outline: 'none' } }, '识别复核 · ' + (auditPending ? '待确认 ' + auditPending + ' 项' : '没有待确认项')),
                      h(
                        'div',
                        { style: { marginTop: 8 } },
                        h('div', { style: { fontSize: 11, color: tokens.muted, lineHeight: 1.6 } },
                          detail.cueCount > 0
                            ? '项目已有字幕，识别复核建议不能再写入 asr.json；这里仅供查看。识别复核应在翻译前完成。'
                            : '采用前请核对当前字幕、前文/后文和输入框内容。低/中置信只是候选，不要一次全部采用；若建议包含相邻字幕，请先删掉重复部分再采用。采用会修改原始转写，之后需要重新翻译。',
                        ),
                        h('div', { style: { fontSize: 11, color: tokens.muted, marginTop: 4 } }, '点「▶ 试听」可播放原始音频片段；试听不会修改任何内容。'),
                        auditItems.length === 0
                          ? h('div', { style: { fontSize: 12, color: tokens.muted, marginTop: 6 } }, '没有待确认的识别复核项（重新识别复核会覆盖当前结果）。')
                          : null,
                        auditItems.map((item) => {
                            const suspect = auditSuspects.find((entry) => entry.id === item.id)
                            const draft = auditDrafts[item.id] || { jp: '', zh: '' }
                            const beforeText = suspect && suspect.context && Array.isArray(suspect.context.before)
                              ? suspect.context.before.map((entry) => entry.text).filter(Boolean).join(' ｜ ')
                              : ''
                            const afterText = suspect && suspect.context && Array.isArray(suspect.context.after)
                              ? suspect.context.after.map((entry) => entry.text).filter(Boolean).join(' ｜ ')
                              : ''
                            return h(
                            'div',
                            { key: item.id, style: { padding: '8px 0', borderTop: '1px solid ' + tokens.border } },
                            h(
                              'div',
                              { style: { display: 'flex', alignItems: 'center', gap: 6 } },
                              h('div', { style: { ...code, flex: 1 } }, item.id + ' · ' + (suspect ? Number(suspect.start).toFixed(2) + '–' + Number(suspect.end).toFixed(2) + 's' : '') + ' · ' + item.action + ' · ' + item.confidence),
                              suspect
                                ? h(
                                    B,
                                    {
                                      style: small,
                                      disabled: clipIsLoading(suspect.start, suspect.end),
                                      onClick: () => playClip(suspect.start, suspect.end, '复核 ' + item.id + ' · ' + clipTime(suspect.start) + '–' + clipTime(suspect.end)),
                                    },
                                    '▶ 试听',
                                  )
                                : null,
                            ),
                            h('div', { style: { fontSize: 11, color: tokens.muted } }, '当前：' + ((suspect && suspect.current) || '（无字幕）')),
                            beforeText || afterText
                              ? h('div', { style: { fontSize: 11, color: tokens.muted, lineHeight: 1.6 } }, '前文：' + (beforeText || '—') + ' ｜ 后文：' + (afterText || '—'))
                              : null,
                            item.reason ? h('div', { style: { fontSize: 11, color: tokens.muted, lineHeight: 1.6 } }, '依据：' + item.reason) : null,
                            suspect && suspect.candidates && suspect.candidates.length > 0
                              ? h('div', { style: { ...code, color: tokens.muted, lineHeight: 1.6 } }, '复听候选：' + suspect.candidates.slice(0, 4).join(' ｜ '))
                              : null,
                            h('input', {
                              style: { ...input, marginTop: 5, fontSize: 11 },
                              placeholder: '建议日文（可修改）',
                              value: draft.jp,
                              disabled: detail.cueCount > 0,
                              onChange: (event) => setAuditDrafts({ ...auditDrafts, [item.id]: { ...draft, jp: event.target.value } }),
                            }),
                            h('input', {
                              style: { ...input, marginTop: 4, fontSize: 11 },
                              placeholder: '中文译文（可修改）',
                              value: draft.zh,
                              disabled: detail.cueCount > 0,
                              onChange: (event) => setAuditDrafts({ ...auditDrafts, [item.id]: { ...draft, zh: event.target.value } }),
                            }),
                            h(
                              'div',
                              { style: { display: 'flex', gap: 6, marginTop: 5, flexWrap: 'wrap' } },
                              h(B, {
                                style: primary,
                                onClick: () => auditApply(item.id, draft),
                                disabled: translateBusy || pendingActions.auditDecision || detail.cueCount > 0 || !draft.jp.trim(),
                              }, '采用这条'),
                              h(B, {
                                style: small,
                                onClick: () => auditIgnore(item.id),
                                disabled: translateBusy || pendingActions.auditDecision,
                              }, '忽略'),
                            ),
                          )
                        }),
                      ),
                    )
                  : null,
                h('input', {
                  key: 'import',
                  style: { ...input, marginTop: 8 },
                  value: cueSource,
                  placeholder: '高级：从文件导入字幕内容（cues.json 绝对路径）',
                  onChange: (event) => setCueSource(event.target.value),
                }),
                h(B, { key: 'import-btn', style: { ...button, marginTop: 6 }, onClick: importCues, disabled: pendingActions.importCues }, '从文件导入'),
                editing
                  ? h(
                      'div',
                      { key: 'editor', style: { marginTop: 10 } },
                      draft.map((cue, index) =>
                        h(
                          'div',
                          { key: index, style: { padding: '8px 0', borderBottom: '1px solid ' + tokens.border } },
                          h(
                            'div',
                            { style: code },
                            '#' + (index + 1) + ' · ' + Number(cue.start).toFixed(2) + 's → ' + Number(cue.end).toFixed(2) + 's · 第 ' + cue.from + (cue.to > cue.from ? '–' + cue.to : '') + ' 句' + (cue.fixed ? ' · 手动时间' : '') + (cue.skip ? ' · 已删除（不显示）' : ''),
                          ),
                          h('input', {
                            style: { ...input, marginTop: 4 },
                            value: cue.jp,
                            placeholder: cue.skip ? '已删除，不显示在字幕里' : '',
                            onChange: (event) => updateDraft(index, 'jp', event.target.value),
                          }),
                          h('input', {
                            style: { ...input, marginTop: 4, color: tokens.muted },
                            value: cue.zh,
                            onChange: (event) => updateDraft(index, 'zh', event.target.value),
                          }),
                          h(
                            'div',
                            { style: { display: 'flex', gap: 4, flexWrap: 'wrap', marginTop: 6 } },
                            h(B, {
                              style: small,
                              disabled: clipIsLoading(cue.start, cue.end),
                              onClick: () => playClip(cue.start, cue.end, '字幕 #' + (index + 1) + ' · ' + clipTime(cue.start) + '–' + clipTime(cue.end)),
                            }, '▶ 试听'),
                            h(B, { style: small, onClick: () => nudgeTime(index, 'start', -0.1) }, '起点 −0.1'),
                            h(B, { style: small, onClick: () => nudgeTime(index, 'start', 0.1) }, '起点 +0.1'),
                            h(B, { style: small, onClick: () => nudgeTime(index, 'end', -0.1) }, '终点 −0.1'),
                            h(B, { style: small, onClick: () => nudgeTime(index, 'end', 0.1) }, '终点 +0.1'),
                            h(B, { style: small, onClick: () => splitCue(index) }, '拆分'),
                          h(B, { style: small, disabled: index === draft.length - 1, onClick: () => mergeNext(index) }, '与下一条合并'),
                          h(
                            B,
                            { style: cue.skip ? small : dangerButton, onClick: () => setDraft((current) => current.map((item, i) => (i === index ? { ...item, skip: !item.skip } : item))) },
                            cue.skip ? '恢复' : '删除',
                          ),
                          ),
                        ),
                      ),
                    )
                  : detail.rows && detail.rows.length
                    ? h(
                        'div',
                        { key: 'preview', style: { marginTop: 10 } },
                        detail.rows.slice(0, 60).map((row, index) =>
                          h(
                            'div',
                            { key: index, style: { padding: '6px 0', borderBottom: '1px solid ' + tokens.border } },
                            h(
                              'div',
                              { style: { display: 'flex', alignItems: 'center', gap: 6 } },
                              h('div', { style: { ...code, flex: 1 } }, row.start + 's → ' + row.end + 's'),
                              h(B, {
                                style: small,
                                disabled: clipIsLoading(row.start, row.end),
                                onClick: () => playClip(row.start, row.end, '字幕 #' + (index + 1) + ' · ' + clipTime(row.start) + '–' + clipTime(row.end)),
                              }, '▶ 试听'),
                            ),
                            h('div', { style: { userSelect: 'text', WebkitUserSelect: 'text' } }, row.jp),
                            h('div', { style: { color: tokens.muted, userSelect: 'text', WebkitUserSelect: 'text' } }, row.zh),
                          ),
                        ),
                      )
                    : null,
              ],
            })
          : null,

        picker
          ? h(Modal, {
              title: picker.mode === 'dir' ? '选择安装目录' : '选择视频 / 音频文件',
              subtitle: picker.dir || '驱动器',
              width: 'min(720px, 94vw)',
              height: '76vh',
              inlineActions: true,
              onClose: () => setPicker(null),
              children: [
                (recent.files.length > 0 || recent.dirs.length > 0)
                  ? h(
                      'div',
                      { key: 'recent', style: { marginBottom: 8 } },
                      h(
                        B,
                        {
                          style: { ...medium, width: '100%', textAlign: 'left', justifyContent: 'flex-start' },
                          onClick: () => setRecentOpen(!recentOpen),
                        },
                        (recentOpen ? '▾ ' : '▸ ') + '最近使用（' + recent.files.length + ' 个文件 / ' + recent.dirs.length + ' 个文件夹）',
                      ),
                      recentOpen
                        ? h(
                            'div',
                            { style: { display: 'flex', flexDirection: 'column', gap: 4, marginTop: 6 } },
                            picker.mode === 'file'
                              ? recent.files.map((entry) =>
                                  h(
                                    B,
                                    {
                                      key: entry,
                                      title: entry,
                                      style: { ...small, width: '100%', textAlign: 'left', justifyContent: 'flex-start', fontSize: 12, height: 30, padding: '0 10px' },
                                      onClick: () => {
                                        applyPick('media', entry)
                                        setPicker(null)
                                      },
                                    },
                                    '🎬 ' + entry.split(/[\\/]/).pop(),
                                  ),
                                )
                              : null,
                            recent.dirs.map((entry) =>
                              h(
                                B,
                                {
                                  key: entry,
                                  title: entry,
                                  style: { ...small, width: '100%', textAlign: 'left', justifyContent: 'flex-start', fontSize: 12, height: 30, padding: '0 10px' },
                                  onClick: () => loadDir(picker.mode, entry),
                                },
                                '📁 ' + entry,
                              ),
                            ),
                          )
                        : null,
                    )
                  : null,
                places.length > 0
                  ? h(
                      'div',
                      { key: 'places', style: { display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 8 } },
                      places.map((place) =>
                        h(
                          B,
                          { key: place.path, style: { ...small, fontSize: 12, padding: '6px 10px' }, onClick: () => loadDir(picker.mode, place.path) },
                          place.name,
                        ),
                      ),
                    )
                  : null,
                h(
                  'div',
                  { key: 'bar', style: { display: 'flex', gap: 6, marginBottom: 8 } },
                  h('input', {
                    style: input,
                    value: picker.dir || '',
                    placeholder: '直接输入路径后回车',
                    onChange: (event) => setPicker({ ...picker, dir: event.target.value }),
                    onKeyDown: (event) => {
                      if (event.key === 'Enter') loadDir(picker.mode, picker.dir)
                    },
                  }),
                  h(B, { style: { ...button, flex: '0 0 auto' }, onClick: () => loadDir(picker.mode, picker.dir) }, '前往'),
                  h(B, { style: { ...button, flex: '0 0 auto' }, onClick: () => loadDir(picker.mode, '') }, '驱动器'),
                ),
                picker.error ? h('div', { key: 'err', style: { ...code, color: tokens.danger } }, picker.error) : null,
                picker.loading ? h('div', { key: 'loading', style: code }, '读取中…') : null,
                h(
                  'div',
                  { key: 'list' },
                  picker.parent !== null && picker.parent !== undefined
                    ? h(
                        B,
                        { key: 'parent', style: { ...small, width: '100%', textAlign: 'left', justifyContent: 'flex-start', fontSize: 13, height: 34, padding: '0 10px', marginBottom: 4 }, onClick: () => loadDir(picker.mode, picker.parent) },
                        '⬆ 上一级',
                      )
                    : null,
                  (picker.dirs || []).map((entry) =>
                    h(
                      B,
                      { key: entry.path, style: { ...small, width: '100%', textAlign: 'left', justifyContent: 'flex-start', fontSize: 13, height: 34, padding: '0 10px', marginBottom: 4 }, onClick: () => pickEntry(picker.mode, entry, true) },
                      '📁 ' + entry.name,
                    ),
                  ),
                  picker.mode === 'file'
                    ? (picker.files || []).map((entry) =>
                        h(
                          B,
                          { key: entry.path, style: { ...small, width: '100%', textAlign: 'left', justifyContent: 'flex-start', fontSize: 13, height: 34, padding: '0 10px', marginBottom: 4 }, onClick: () => pickEntry(picker.mode, entry, false) },
                          '🎬 ' + entry.name + '  ·  ' + (entry.size / 1048576).toFixed(1) + ' MB',
                        ),
                      )
                    : null,
                  picker.mode === 'file' && !picker.loading && (picker.files || []).length === 0
                    ? h('div', { key: 'empty', style: code }, '这个目录里没有找到视频 / 音频文件')
                    : null,
                ),
              ],
              actions: [
                picker.mode === 'dir'
                  ? h(B, { key: 'choose', style: primary, onClick: () => { applyPick(pickerTarget, picker.dir); setPicker(null) } }, '选择当前文件夹')
                  : null,
                h(B, { key: 'cancel', style: quietButton, onClick: () => setPicker(null) }, '取消'),
              ].filter(Boolean),
            })
          : null,

        contextDialog
          ? h(Modal, {
              title: '背景与术语',
              subtitle: '标签和说明会随每次翻译一起交给模型；术语表用于统一人名与专有名词',
              width: 'min(720px, 94vw)',
              height: '78vh',
              onClose: () => setContextDialog(false),
              children: [
                h('div', { key: 'h1', style: sectionTitle }, '背景标签'),
                h(
                  'div',
                  { key: 'tags', style: { display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 6 } },
                  hints.tags.length > 0
                    ? hints.tags.map((tag) =>
                        h(
                          B,
                          {
                            key: tag,
                            style: { ...small, padding: '3px 8px' },
                            title: '点击移除',
                            onClick: () => setHints({ ...hints, tags: hints.tags.filter((item) => item !== tag) }),
                          },
                          '#' + tag + ' ×',
                        ),
                      )
                    : h('span', { style: { ...code, opacity: 0.7 } }, '还没有标签，例如「声优节目」「广播」「游戏实况」'),
                ),
                h(
                  'div',
                  { key: 'tagbar', style: { display: 'flex', gap: 6, marginTop: 8 } },
                  h('input', {
                    style: input,
                    value: tagDraft,
                    placeholder: '输入标签后回车或点「添加」',
                    onChange: (event) => setTagDraft(event.target.value),
                    onKeyDown: (event) => {
                      if (event.key === 'Enter') addTag()
                    },
                  }),
                  h(B, { style: button, onClick: addTag }, '添加'),
                ),
                h('div', { key: 'h2', style: { ...sectionTitle, marginTop: 14 } }, '说明'),
                h('textarea', {
                  key: 'note',
                  style: { ...input, height: 80, marginTop: 6, fontSize: 12 },
                  value: hints.note,
                  placeholder: '例如：这是声优的生放送，称呼要口语化，第三人称用「她」',
                  onChange: (event) => setHints({ ...hints, note: event.target.value }),
                }),
                h(
                  'div',
                  { key: 'savebar', style: { display: 'flex', gap: 6, marginTop: 8 } },
                  h(B, { style: primary, onClick: saveContext }, '保存背景'),
                ),
                h('div', { key: 'h3', style: { ...sectionTitle, marginTop: 16 } }, '术语表（' + (glossaryInfo ? glossaryInfo.terms.length : 0) + ' 条）'),
                glossaryInfo && glossaryInfo.terms.length > 0
                  ? h(
                      'div',
                      { key: 'terms', style: { maxHeight: 160, overflow: 'auto', marginTop: 6 } },
                      glossaryInfo.terms.map((term) =>
                        h('div', { key: term.jp, style: { ...code, padding: '3px 0' } }, term.jp + ' → ' + term.zh),
                      ),
                    )
                  : h('div', { key: 'noterms', style: { ...code, opacity: 0.7 } }, '还没有术语；可以粘贴 CSV 导入'),
                h('textarea', {
                  key: 'csv',
                  style: { ...input, height: 90, marginTop: 8, fontSize: 11, fontFamily: 'ui-monospace, monospace' },
                  value: glossaryText,
                  placeholder: '粘贴 CSV：type,jp,zh,note（每行一条）',
                  onChange: (event) => setGlossaryText(event.target.value),
                }),
                h(
                  'div',
                  { key: 'glossbar', style: { display: 'flex', gap: 6, marginTop: 8, flexWrap: 'wrap' } },
                  h(B, { style: button, onClick: importGlossary }, '导入粘贴的术语'),
                  h(B, { style: button, onClick: exportGlossary }, '导出 CSV'),

                ),
                h('div', { key: 'sets-h3', style: { ...sectionTitle, marginTop: 16 } }, '套用术语库（' + selectedSets.length + '/' + library.sets.length + '）'),
                library.sets.length > 0
                  ? h(
                      'div',
                      { key: 'sets', style: { display: 'flex', flexDirection: 'column', gap: 4, marginTop: 6 } },
                      library.sets.map((set) =>
                        h(
                          'label',
                          { key: set.id, style: { display: 'flex', gap: 6, alignItems: 'center', fontSize: 12, color: tokens.text } },
                          h('input', {
                            type: 'checkbox',
                            checked: set.default === true || selectedSets.includes(set.id),
                            disabled: set.default === true,
                            onChange: () => toggleSet(set.id),
                          }),
                          set.title + (set.default ? ' · 默认（所有项目自动生效）' : '') + '（' + set.terms.length + ' 条术语 · ' + set.hints.length + ' 个模板）',
                        ),
                      ),
                    )
                      : h('div', { key: 'sets-empty', style: { ...code, opacity: 0.7 } }, '还没有术语库套；点页头的「术语库」新建'),
                h('div', { key: 'sets-tip', style: { ...code, opacity: 0.7, marginTop: 4 } }, '默认套自动生效；其他套按项目勾选；项目自己的术语优先'),
                h('div', { key: 'hint-h3', style: { ...sectionTitle, marginTop: 16 } }, '背景模板（' + selectedPresets.length + ' 个）'),
                selectedPresets.length > 0
                  ? h(
                      'div',
                      { key: 'hint-list', style: { maxHeight: 140, overflow: 'auto', marginTop: 6 } },
                      selectedPresets.map((preset) =>
                        h(
                          'div',
                          { key: preset.setId + '/' + preset.name, style: { ...code, display: 'flex', justifyContent: 'space-between', gap: 6, padding: '3px 0' } },
                          h('span', null, preset.setTitle + ' · ' + preset.name),
                          h(B, { style: { ...chipButton }, onClick: () => applyHintPreset(preset.setId, preset.name) }, '套用'),
                        ),
                      ),
                    )
                  : h('div', { key: 'hint-empty', style: { ...code, opacity: 0.7 } }, '先在项目里勾选一个套，或去「术语库」里添加'),
                h(
                  'div',
                  { key: 'hint-save', style: { display: 'flex', gap: 6, marginTop: 6 } },
                  h('input', { style: { ...input, flex: 1 }, value: hintName, placeholder: '模板名称，例如「采访」', onChange: (event) => setHintName(event.target.value) }),
                  h(B, { style: button, onClick: saveCurrentHint }, '保存当前背景到第一个套'),
                ),
              ],
              actions: [h(B, { key: 'close', style: quietButton, onClick: () => setContextDialog(false) }, '关闭')],
            })
          : null,

        audioDialog
          ? h(Modal, {
              title: '删除音频',
              subtitle: '识别结果和字幕都会保留，只删除项目目录里的 audio.wav',
              width: 'min(460px, 92vw)',
              onClose: () => setAudioDialog(false),
              children: h(
                'div',
                { style: { fontSize: 12, lineHeight: 1.8, color: tokens.text } },
                '这个文件是转写时从视频里提取的音频，通常有几百 MB。删除后不能重新转写，但已有的 asr.json 和字幕不受影响。',
              ),
              actions: [
                h(B, { key: 'remove', style: dangerButton, onClick: removeAudio }, '删除'),
                h(B, { key: 'cancel', style: quietButton, onClick: () => setAudioDialog(false) }, '取消'),
              ],
            })
          : null,

        qualityOpen
          ? h(Modal, {
              title: '质量报告',
              subtitle: '自动扫描字幕里的常见问题，点关闭后可在「逐条修改」里处理',
              width: 'min(760px, 94vw)',
              height: '80vh',
              onClose: () => setQualityOpen(false),
              children: h(
                'div',
                { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
                h(
                  'div',
                  { style: { ...code, color: tokens.text } },
                  quality && quality.total > 0
                    ? '共 ' + quality.total + ' 处：' + Object.entries(quality.counts).map(([type, count]) => type + ' ' + count).join(' · ')
                    : '没有发现明显问题',
                ),
                quality
                  ? h(
                      'div',
                      { style: { flex: 1, overflow: 'auto', display: 'flex', flexDirection: 'column', gap: 4 } },
                      quality.items.map((item) =>
                        h(
                          'div',
                          { key: item.type + '-' + item.from + '-' + item.to, style: { ...code, padding: '4px 0', borderBottom: '1px solid ' + tokens.border } },
                          h(
                            'div',
                            null,
                            h('span', { style: { color: tokens.muted } }, '[' + item.type + '] ' + (item.start !== undefined ? Math.floor(item.start / 60) + ':' + String(Math.floor(item.start % 60)).padStart(2, '0') : item.from + '-' + item.to) + ' '),
                            h('span', null, String(item.zh || item.jp).slice(0, 80)),
                          ),
                          item.detail
                            ? h('div', { style: { color: tokens.muted, marginTop: 2 } }, String(item.detail))
                            : null,
                        ),
                      ),
                    )
                  : null,
              ),
              actions: [h(B, { key: 'close', style: quietButton, onClick: () => setQualityOpen(false) }, '关闭')],
            })
          : null,

        speakerOpen
          ? h(Modal, {
              title: '说话人（声纹侧车，实验）',
              subtitle: '匿名簇只表示声音相似；名字由你确认后保存到当前项目的 speakers.json',
              width: 'min(760px, 94vw)',
              height: '80vh',
              onClose: () => setSpeakerOpen(false),
              children: h(
                'div',
                { style: { display: 'flex', flexDirection: 'column', gap: 10, minHeight: 0 } },
                !speakerData
                  ? h(
                      'div',
                      { style: { fontSize: 12, lineHeight: 1.8, color: tokens.text } },
                      '还没有 speakers.json。请先在项目目录运行声纹侧车（需要可选依赖）：',
                      h(
                        'pre',
                        { style: { ...code, whiteSpace: 'pre-wrap', marginTop: 8, padding: 8, border: '1px solid ' + tokens.border, borderRadius: 6 } },
                        'python python/speaker_sidecar.py --project "<项目目录>" --backend anime',
                      ),
                      '生成后再打开本窗口；侧车只读，不会修改字幕。',
                    )
                  : h(
                      'div',
                      { style: { display: 'flex', flexDirection: 'column', gap: 10, minHeight: 0 } },
                      h(
                        'div',
                        { style: { ...code, color: tokens.text } },
                        `${(speakerData.engine && speakerData.engine.backend) || 'speaker'} · ${(speakerData.engine && speakerData.engine.model) || ''} · ${((speakerData.audio && speakerData.audio.range) || []).map((value) => Math.round(Number(value))).join('–')} 秒 · ${(speakerData.clusters || []).length} 簇 / ${(speakerData.turns || []).length} 话轮`,
                      ),
                      h(
                        'div',
                        { style: { fontSize: 12, lineHeight: 1.6, color: tokens.muted } },
                        '匿名簇只表示声音相似；请结合台词/复听填写角色名或备注。名字只保存在当前项目的 speakers.json。',
                      ),
                      h('div', { style: { ...sectionTitle, marginTop: 4 } }, '匿名簇与人工名字'),
                      h(
                        'div',
                        { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
                        (speakerData.clusters || []).map((cluster) =>
                          h(
                            'div',
                            { key: 'speaker-cluster-' + cluster.id, style: { display: 'flex', gap: 8, alignItems: 'center' } },
                            h('span', { style: { ...code, minWidth: 32, color: tokens.accent, fontWeight: 600 } }, 'S' + cluster.id),
                            h('input', {
                              style: { ...input, flex: 1 },
                              value: speakerDraft[String(cluster.id)] || '',
                              placeholder: '未命名（可填角色或声优）',
                              onChange: (event) => setSpeakerDraft((previous) => ({ ...previous, [String(cluster.id)]: event.target.value })),
                            }),
                            h('span', { style: { ...code, whiteSpace: 'nowrap' } }, `${cluster.windows} 窗 · 相似度 ${Number(cluster.meanSimilarity || 0).toFixed(2)}`),
                          ),
                        ),
                      ),
                      h('div', { style: { ...sectionTitle, marginTop: 6 } }, '话轮（前 80 个）'),
                      h(
                        'div',
                        { style: { flex: 1, minHeight: 80, overflow: 'auto', border: '1px solid ' + tokens.border, borderRadius: 8, padding: 8, display: 'flex', flexDirection: 'column', gap: 3 } },
                        (speakerData.turns || []).slice(0, 80).map((turn) =>
                          h(
                            'div',
                            { key: 'speaker-turn-' + turn.start + '-' + turn.cluster, style: code },
                            `${Math.floor(Number(turn.start) / 60)}:${String(Math.floor(Number(turn.start) % 60)).padStart(2, '0')}–${Math.floor(Number(turn.end) / 60)}:${String(Math.floor(Number(turn.end) % 60)).padStart(2, '0')}  ${speakerDraft[String(turn.cluster)] || turn.displayName || turn.speaker}  · ${turn.windowCount} 窗 · 相似度 ${Number(turn.meanSimilarity || 0).toFixed(2)}`,
                          ),
                        ),
                      ),
                      (speakerData.fragments || []).some((fragment) => fragment.mixed)
                        ? h(
                            'div',
                            { style: { ...code, color: tokens.warn } },
                            `mixed 碎片：${(speakerData.fragments || []).filter((fragment) => fragment.mixed).length} 条；建议在「质量报告」里按 speaker_mix 复核。`,
                          )
                        : null,
                    ),
              ),
              actions: speakerData
                ? [
                    h(B, { key: 'save', style: primary, onClick: saveSpeakerNames, disabled: speakerSaving }, speakerSaving ? '保存中…' : '保存名字'),
                    h(B, { key: 'close', style: quietButton, onClick: () => setSpeakerOpen(false) }, '关闭'),
                  ]
                : [h(B, { key: 'close', style: quietButton, onClick: () => setSpeakerOpen(false) }, '关闭')],
            })
          : null,

        mergeDialog
          ? h(Modal, {
              title: '整理字幕',
              subtitle: '先合并过短的相邻句，再按标点拆开过长的句子',
              width: 'min(560px, 92vw)',
              onClose: () => setMergeDialog(false),
              children: h(
                'div',
                { style: { fontSize: 12, lineHeight: 1.8, color: tokens.text } },
                h('div', null, '第一步，合并满足全部条件的相邻两条：'),
                h('div', { style: { ...code, marginTop: 6, display: 'flex', flexDirection: 'column', gap: 2 } },
                  h('span', null, '· 时间间隔不超过 0.8 秒'),
                  h('span', null, '· 两条各自不超过 10 个汉字'),
                  h('span', null, '· 合并后不超过 24 个汉字'),
                  h('span', null, '· 跳过段、手动时间、空中文都不参与'),
                ),
                h('div', { style: { ...code, marginTop: 8 } }, '第二步，把超过 24 个汉字的句子按标点拆成多条，时间按字数比例分配，跨度过大的长句会变成几条短句。'),
                h('div', { style: { ...code, marginTop: 6 } }, '两步都保持连续覆盖；原文件会备份为 cues.json.bak，可在「逐条修改」里再调整。'),
              ),
              actions: [
                h(B, { key: 'merge', style: primary, onClick: tidySubtitles, disabled: pendingActions.tidy }, '开始整理'),
                h(B, { key: 'cancel', style: quietButton, onClick: () => setMergeDialog(false) }, '取消'),
              ],
            })
          : null,

        libraryOpen
          ? h(Modal, {
              title: '术语库',
              subtitle: '默认套对所有项目生效；其他套是自定义套，在项目里按需勾选',
              width: 'min(820px, 94vw)',
              height: '82vh',
              onClose: () => setLibraryOpen(false),
              children: [
                h(
                  'div',
                  { key: 'new', style: { display: 'flex', gap: 6, marginBottom: 10 } },
                  h('input', { style: { ...input, flex: 1 }, value: newSetTitle, placeholder: '新套标题，例如人名或「默认」', onChange: (event) => setNewSetTitle(event.target.value) }),
                  h(
                    'label',
                    { style: { display: 'flex', gap: 4, alignItems: 'center', fontSize: 11, color: tokens.muted } },
                    h('input', { type: 'checkbox', checked: newSetDefault, onChange: (event) => setNewSetDefault(event.target.checked) }),
                    '默认',
                  ),
                  h(B, { style: button, onClick: addGlobalSet }, '新建套'),
                ),
                h(
                  'div',
                  { key: 'body', style: { display: 'grid', gridTemplateColumns: '220px 1fr', gap: 12, minHeight: 0 } },
                  h(
                    'div',
                    { key: 'list', style: { display: 'flex', flexDirection: 'column', gap: 4, maxHeight: '60vh', overflowY: 'auto' } },
                    library.sets.length > 0
                      ? library.sets.map((set) =>
                          h(
                            B,
                            {
                              key: set.id,
                              style: { ...(libSetId === set.id ? primary : quietButton), justifyContent: 'flex-start', padding: '4px 8px', height: 'auto', fontSize: 12 },
                              onClick: () => {
                                setLibSetId(set.id)
                                setSetTitleDraft(set.title)
                                setEditTerm(null)
                                setEditHint(null)
                              },
                            },
                            set.title + (set.default ? ' · 默认' : '') + '（' + set.terms.length + '）',
                          ),
                        )
                      : h('div', { key: 'empty', style: { ...code, opacity: 0.7 } }, '还没有套'),
                  ),
                  libSetId
                    ? h(
                        'div',
                        { key: 'edit', style: { display: 'flex', flexDirection: 'column', gap: 6, minHeight: 0 } },
                        h(
                          'div',
                          { key: 'title', style: { display: 'flex', gap: 6 } },
                          h('input', { style: { ...input, flex: 1 }, value: setTitleDraft, onChange: (event) => setSetTitleDraft(event.target.value) }),
                          h(B, { style: button, onClick: renameGlobalSet }, '保存名称'),
                          h(B, { style: dangerButton, onClick: deleteGlobalSet }, '删除套'),
                        ),
                        h(
                          'label',
                          { key: 'default', style: { display: 'flex', gap: 4, alignItems: 'center', fontSize: 11, color: tokens.muted } },
                          h('input', { type: 'checkbox', checked: currentSet ? currentSet.default === true : false, onChange: toggleDefault }),
                          '设为默认套：所有项目自动生效（只能有一个）',
                        ),
                        h('div', { key: 'terms-title', style: { ...sectionTitle, marginTop: 8 } }, '术语'),
                        h(
                          'div',
                          { key: 'terms', style: { display: 'flex', flexDirection: 'column', gap: 6, maxHeight: '28vh', overflowY: 'auto' } },
                          currentSet && currentSet.terms.length > 0
                            ? currentSet.terms.map((term) =>
                                editTerm && editTerm.fromJp === term.jp
                                  ? h(
                                      'div',
                                      { key: term.jp, style: { display: 'flex', gap: 4, alignItems: 'center', padding: '3px 0' } },
                                      h('input', { style: { ...input, flex: 1 }, value: editTerm.jp, onChange: (event) => setEditTerm({ ...editTerm, jp: event.target.value }) }),
                                      h('input', { style: { ...input, flex: 1 }, value: editTerm.zh, onChange: (event) => setEditTerm({ ...editTerm, zh: event.target.value }) }),
                                      h(B, { style: button, onClick: saveTermEdit }, '保存'),
                                      h(B, { style: { ...chipButton }, onClick: () => setEditTerm(null) }, '取消'),
                                    )
                                  : h(
                                      'div',
                                      { key: term.jp, style: { ...code, display: 'flex', justifyContent: 'space-between', gap: 6, padding: '3px 0' } },
                                      h('span', null, term.jp + ' → ' + term.zh),
                                      h(
                                        'span',
                                        { style: { display: 'flex', gap: 4 } },
                                        h(B, { style: { ...chipButton }, onClick: () => setEditTerm({ fromJp: term.jp, jp: term.jp, zh: term.zh }) }, '编辑'),
                                        h(B, { style: { ...iconButton }, onClick: () => globalLibraryAction({ action: 'remove-term', id: libSetId, jp: term.jp }) }, '×'),
                                      ),
                                    ),
                              )
                            : h('div', { key: 'no-terms', style: { ...code, opacity: 0.7 } }, '这套还没有术语'),
                        ),
                        h(
                          'div',
                          { key: 'add', style: { display: 'flex', gap: 6 } },
                          h('input', { style: { ...input, flex: 1 }, value: libJp, placeholder: '日文', onChange: (event) => setLibJp(event.target.value) }),
                          h('input', { style: { ...input, flex: 1 }, value: libZh, placeholder: '中文', onChange: (event) => setLibZh(event.target.value) }),
                          h(B, { style: button, onClick: addSetTerm }, '添加'),
                        ),
                        h('div', { key: 'hints-title', style: { ...sectionTitle, marginTop: 12 } }, '背景模板'),
                        h(
                          'div',
                          { key: 'hints', style: { display: 'flex', flexDirection: 'column', gap: 6, maxHeight: '30vh', overflowY: 'auto' } },
                          currentSet && currentSet.hints.length > 0
                            ? currentSet.hints.map((preset) =>
                                editHint && editHint.fromName === preset.name
                                  ? h(
                                      'div',
                                      { key: preset.name, style: { display: 'flex', flexDirection: 'column', gap: 4, padding: '4px 0', borderTop: '1px solid ' + tokens.border } },
                                      h('input', { style: input, value: editHint.name, placeholder: '模板名称', onChange: (event) => setEditHint({ ...editHint, name: event.target.value }) }),
                                      h('input', { style: input, value: editHint.tagsText, placeholder: '标签，逗号分隔', onChange: (event) => setEditHint({ ...editHint, tagsText: event.target.value }) }),
                                      h('textarea', { style: { ...input, height: 60, fontSize: 11 }, value: editHint.note, placeholder: '背景说明', onChange: (event) => setEditHint({ ...editHint, note: event.target.value }) }),
                                      h(
                                        'div',
                                        { style: { display: 'flex', gap: 4 } },
                                        h(B, { style: button, onClick: saveHintEdit }, '保存'),
                                        h(B, { style: { ...chipButton }, onClick: () => setEditHint(null) }, '取消'),
                                      ),
                                    )
                                  : h(
                                      'div',
                                      { key: preset.name, style: { ...code, display: 'flex', justifyContent: 'space-between', gap: 6, padding: '3px 0' } },
                                      h('span', null, preset.name),
                                      h(
                                        'span',
                                        { style: { display: 'flex', gap: 4 } },
                                        h(B, { style: { ...chipButton }, onClick: () => setEditHint({ fromName: preset.name, name: preset.name, tagsText: (preset.tags || []).join(','), note: preset.note || '' }) }, '编辑'),
                                        h(B, { style: { ...iconButton }, onClick: () => globalLibraryAction({ action: 'remove-hint', id: libSetId, name: preset.name }) }, '×'),
                                      ),
                                    ),
                              )
                            : h('div', { key: 'no-hints', style: { ...code, opacity: 0.7 } }, '还没有模板；在项目里「保存当前背景」时会写进选中的套'),
                        ),
                        h('div', { key: 'tip', style: { ...code, opacity: 0.7 } }, '模板的标签和说明也可以在这里直接改。'),
                      )
                    : h('div', { key: 'pick', style: { ...code, opacity: 0.7 } }, '左边选一个套，或新建一个'),
                ),
              ],
            })
          : null,

        helpDialog
          ? h(Modal, {
              title: '使用说明',
              subtitle: '从安装运行时到导出字幕的完整流程',
              width: 'min(760px, 94vw)',
              height: '84vh',
              onClose: () => setHelpDialog(false),
              children: [
                h(
                  'div',
                  { key: 'flow', style: { display: 'flex', flexDirection: 'column', gap: 12, fontSize: 12, lineHeight: 1.7 } },
                  h('div', null, h('div', { style: { fontWeight: 600, marginBottom: 4 } }, '① 安装运行时（只做一次）'),
                    h('div', { style: code }, '首次使用点「安装运行时」：下载 ffmpeg、Python、PyTorch（约 3 GB）。有 NVIDIA 显卡自动用 CUDA，没有则用 CPU；可勾选同时下载 Whisper 模型（约 1.6 GB）。')),
                  h('div', null, h('div', { style: { fontWeight: 600, marginBottom: 4 } }, '② 转写'),
                    h('div', { style: code }, '「转写」里选择视频或音频文件，点开始。任务卡显示进度，可随时取消；完成后项目出现在下面的列表里。')),
                  h('div', null, h('div', { style: { fontWeight: 600, marginBottom: 4 } }, '③ 翻译'),
                    h('div', { style: code }, '打开项目 → 选模型 →「自动翻译本批」或「自动翻译全部剩余」。勾选「同时校正日文识别」会先修正同音字、漏字和断句。')),
                  h('div', null, h('div', { style: { fontWeight: 600, marginBottom: 4 } }, '④ 校对与修改'),
                    h('div', { style: code }, '「逐条修改」可改日文和中文、拆分合并、微调时间、删除不需要的行（删除只是不在字幕里显示，不影响导出校验）。也可以给某一条或整批写意见，再「保存意见并重译本批」。')),
                  h('div', null, h('div', { style: { fontWeight: 600, marginBottom: 4 } }, '⑤ 导出'),
                    h('div', { style: code }, '点「导出字幕」，生成与视频同名的 .srt，放在项目目录下。')),
                  h('div', null, h('div', { style: { fontWeight: 600, marginBottom: 4 } }, '背景与术语'),
                    h('div', { style: code }, '「背景与术语」里的标签和说明会随每次翻译交给模型，适合写人名、作品名和节目风格；术语表支持粘贴 CSV 导入和导出。')),
                  h('div', null, h('div', { style: { fontWeight: 600, marginBottom: 4 } }, '注意事项'),
                    h('div', { style: { ...code, display: 'flex', flexDirection: 'column', gap: 2 } },
                      h('span', null, '· 仅支持 Windows；需要 DSH 0.2.1 及以上。'),
                      h('span', null, '· 转写在本机完成；翻译只把你选中的字幕文本发给你在 DSH 里选择的模型服务。'),
                      h('span', null, '· 插件不保存任何 API key，模型凭证由 DSH 管理。'),
                      h('span', null, '· 项目默认在「文档\\DshSubtitle\\projects」，可在面板里更改或直接打开。'),
                      h('span', null, '· 数小时的视频转写较慢，建议先转写完再分几批翻译。'),
                      h('span', null, '· 删除项目时可选「仅从列表移除」或「连本地文件一起删除」，后者不可撤销。'),
                    )),
                ),
              ],
              actions: [h(B, { key: 'close', style: quietButton, onClick: () => setHelpDialog(false) }, '知道了')],
            })
          : null,

        projectsDialog
          ? h(Modal, {
              title: '项目目录',
              subtitle: '新项目会保存在这里，也可以把现有项目一起搬过去',
              width: 'min(640px, 92vw)',
              onClose: () => setProjectsDialog(false),
              children: [
                h('input', {
                  key: 'dir',
                  style: input,
                  value: projectsDraft,
                  placeholder: '例如 %USERPROFILE%\\Documents\\DshSubtitle\\projects',
                  onChange: (event) => setProjectsDraft(event.target.value),
                }),
                h(
                  'div',
                  { key: 'bar', style: { display: 'flex', gap: 6, marginTop: 8, flexWrap: 'wrap' } },
                  h(B, { style: button, onClick: () => browseFor('dir', projectsDraft, 'projects') }, '浏览…'),
                  h(B, { style: small, onClick: () => setProjectsDraft(projectsInfo ? projectsInfo.defaultDir : '') }, '恢复默认（文档）'),
                ),
                h(
                  'label',
                  { key: 'move', style: { display: 'flex', gap: 6, alignItems: 'center', marginTop: 10, fontSize: 12, color: tokens.muted } },
                  h('input', { type: 'checkbox', checked: projectsMove, onChange: (event) => setProjectsMove(event.target.checked) }),
                  '把现有项目一起移动到新目录',
                ),
                projectsInfo && projectsInfo.legacyDir !== projectsInfo.projectsDir
                  ? h('div', { key: 'hint', style: { ...code, marginTop: 8, fontSize: 11 } }, '旧目录仍在：' + projectsInfo.legacyDir)
                  : null,
              ],
              actions: [
                h(B, { key: 'save', style: primary, onClick: saveProjectsDir }, '保存'),
                h(B, { key: 'cancel', style: quietButton, onClick: () => setProjectsDialog(false) }, '取消'),
              ],
            })
          : null,

        deleteDialog
          ? h(Modal, {
              title: '删除项目',
              subtitle: deleteDialog.name,
              onClose: () => setDeleteDialog(null),
              children: h(
                'div',
                { style: { fontSize: 12, color: tokens.muted, lineHeight: 1.6 } },
                '「仅从列表移除」会保留磁盘上的音频、转写结果和字幕文件；「连本地文件一起删除」会删掉整个项目目录，无法撤销。',
              ),
              actions: [
                h(B, { key: 'ref', style: button, onClick: () => removeProject(deleteDialog.dir, 'reference') }, '仅从列表移除（保留文件）'),
                h(B, { key: 'files', style: dangerButton, onClick: () => removeProject(deleteDialog.dir, 'files') }, '连本地文件一起删除'),
                h(B, { key: 'cancel', style: quietButton, onClick: () => setDeleteDialog(null) }, '取消'),
              ],
            })
          : null,

        componentDialog
          ? (() => {
              const component = components.find((item) => item.name === componentDialog)
              if (!component) return null
              const color = component.status === 'managed' ? tokens.ok : component.status === 'external' ? tokens.info : tokens.warn
              const stateText = component.status === 'managed' ? '本插件安装' : component.status === 'external' ? '使用外部路径' : '未安装'
              return h(Modal, {
                title: component.label,
                subtitle: stateText + (component.path ? ' · ' + component.path : ''),
                onClose: () => setComponentDialog(''),
                children: [
                  h(
                    'div',
                    { style: { fontSize: 12, color, lineHeight: 1.6, marginBottom: 8 } },
                    component.status === 'missing'
                      ? '重新安装，或指定一个已经装好它的目录（例如 ffmpeg 所在目录）。'
                      : component.status === 'external'
                        ? '当前使用外部路径；清除后会回到运行时自带的版本。'
                        : '这是本插件安装的组件，删除后可以重新安装。',
                  ),
                  component.status === 'missing'
                    ? h('input', {
                        key: 'path',
                        style: input,
                        value: componentPath,
                        placeholder: '目录路径，例如 %ProgramFiles%\\ffmpeg\\bin',
                        onChange: (event) => setComponentPath(event.target.value),
                      })
                    : null,
                ],
                actions: [
                  h(B, { key: 'install', style: primary, onClick: () => { setComponentDialog(''); install() }, disabled: pendingActions.install }, '重新安装'),
                  component.status === 'missing'
                    ? h(B, { key: 'use', style: button, onClick: () => useComponentPath(component.name) }, '使用这个目录')
                    : null,
                  component.hasOverride
                    ? h(B, { key: 'clear', style: button, onClick: () => clearComponentPath(component.name) }, '清除外部路径')
                    : null,
                  h(B, { key: 'close', style: quietButton, onClick: () => setComponentDialog('') }, '关闭'),
                ].filter(Boolean),
              })
            })()
          : null,

        removeDialog
          ? h(Modal, {
              title: '删除组件：' + removeDialog,
              subtitle: '删除后可以重新安装，或指定已有目录',
              onClose: () => setRemoveDialog(''),
              children: h(
                'div',
                { style: { fontSize: 12, color: tokens.muted, lineHeight: 1.6 } },
                removeDialog === 'python'
                  ? 'Python 会连同 venv 一起删除（venv 依赖它）。'
                  : '只会删除本插件安装的文件，外部来源不受影响。',
              ),
              actions: [
                h(B, { key: 'ok', style: dangerButton, onClick: () => { removeComponent(removeDialog); setRemoveDialog('') } }, '确认删除'),
                h(B, { key: 'cancel', style: quietButton, onClick: () => setRemoveDialog('') }, '取消'),
              ],
            })
          : null,

        h(
          'div',
          { style: { minHeight: 18, marginTop: 4 } },
          notice
            ? h(
                'div',
                { style: { ...code, maxWidth: '100%', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', wordBreak: 'break-word', userSelect: 'text' } },
                notice,
              )
            : null,
          error ? h('div', { style: { ...code, color: tokens.danger } }, '接口错误：' + error) : null,
        ),
      )
    }

    function SafeStudio() {
      if (!mountAllowed()) return h('div', { style: { padding: 16, color: '#c9910a', fontSize: 12 } }, '检测到面板在循环挂载，已暂停渲染以免卡死。请刷新页面；若反复出现请反馈。')
      trace('mount:settings')
      return h(Boundary, null, h(Studio))
    }

    // The host's main panel is a fixed-height flex column that clips overflow.
    // Give the global page its own scroll area so the header actions and
    // project list stay reachable on short or scaled displays.
    function StudioMainPage() {
      if (!mountAllowed()) return h('div', { style: { padding: 16, color: '#c9910a', fontSize: 12 } }, '检测到面板在循环挂载，已暂停渲染以免卡死。请刷新页面；若反复出现请反馈。')
      trace('mount:main')
      return h(
        Boundary,
        null,
        h(
          'div',
          {
            className: 'subs-scroll',
            style: {
              height: '100%',
              flex: '1 1 auto',
              width: '100%',
              minHeight: 0,
              boxSizing: 'border-box',
              overflowY: 'auto',
              overflowX: 'hidden',
              overscrollBehavior: 'contain',
              scrollbarWidth: 'thin',
            },
          },
          h(Studio),
        ),
      )
    }

    function StudioPage() {
      if (!mountAllowed()) return h('div', { style: { padding: 12, color: '#c9910a', fontSize: 12 } }, '检测到面板在循环挂载，已暂停渲染以免卡死。请刷新页面；若反复出现请反馈。')
      trace('mount:sidebar')
      return h(Boundary, null, h('div', { className: 'subs-scroll', style: { padding: 12, height: '100%', overflow: 'auto' } }, h(StudioBody, { showHeader: false })))
    }

    /** Left navigation glyph; the host passes size 18 expanded / 16 collapsed. */
    function SidebarIcon({ size = 16 }) {
      return h(
        'svg',
        { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': true },
        h('rect', { x: 3, y: 5, width: 18, height: 14, rx: 3, stroke: 'currentColor', strokeWidth: 1.8 }),
        h('path', { d: 'M7 11h6M7 14.5h9', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round' }),
      )
    }

    return {
      inject: ['slots', 'sidebarRightTabs'],
      apply(ctx) {
        const registerPanel = (pageCtx) => {
          const pageSlots = pageCtx && pageCtx.slots
          if (!pageSlots) return undefined
          const stops = []
          const attempt = (name, factory) => {
            try {
              stops.push(factory())
            } catch (error) {
              console.warn('[dsh-ai-subtitle] could not register ' + name + ':', error)
            }
          }
          // The global panel body and the left navigation row that opens it.
          attempt('main panel', () => pageSlots.inject('main', () => pageSlots.register({ name: 'main', key: PANEL_ID }, StudioMainPage)))
          attempt('sidebar.panellist', () =>
            pageSlots.inject('sidebar.panellist', () =>
              pageSlots.register(
                { name: 'sidebar.panellist', id: PANEL_ID, order: 20, label: '字幕工作台' },
                SidebarIcon,
              ),
            ),
          )
          attempt('settings.section', () =>
            pageSlots.inject('settings.section', () =>
              pageSlots.register({ name: 'settings.section', id: 'subtitle', order: 8, label: '字幕工作台' }, SafeStudio),
            ),
          )
          console.info('[dsh-ai-subtitle] subtitle studio registered (stops=' + stops.length + ')')
          return () => {
            for (const stop of stops.reverse()) if (stop) stop()
          }
        }

        // The shipped panels register inside a layout-scoped context; follow that
        // shape and fall back to the plain context when layout is unavailable.
        try {
          if (typeof ctx.inject === 'function') ctx.inject(['layout'], registerPanel)
          else registerPanel(ctx)
        } catch (error) {
          console.warn('[dsh-ai-subtitle] layout-scoped registration failed, retrying in place:', error)
          try {
            registerPanel(ctx)
          } catch (inner) {
            console.error('[dsh-ai-subtitle] panel registration failed:', inner)
          }
        }

        try {
          if (ctx.sidebarRightTabs) {
            const slots = ctx.slots
            ctx.effect(() =>
              ctx.sidebarRightTabs.register({
                id: TAB_ID,
                kind: TAB_KIND,
                title: () => '字幕工作台',
                keepMounted: true,
                guide: [
                  {
                    id: 'studio',
                    order: 10,
                    title: () => '字幕工作台',
                    description: () => '安装运行时、转写视频、查看任务进度',
                  },
                ],
              }),
            )
            ctx.effect(() =>
              slots.inject('sidebar.right.pane.tab', () =>
                slots.register({ name: 'sidebar.right.pane.tab', key: TAB_ID }, StudioPage),
              ),
            )
          }
        } catch (error) {
          console.warn('[dsh-ai-subtitle] sidebar tab registration skipped:', error)
        }
      },
    }
  },
})
