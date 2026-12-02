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
    const BUILD = 'ui-2026-12-03k'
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
        return JSON.parse(text)
      } catch {
        return { error: text || response.statusText }
      }
    }

    const label = { font: 'inherit', padding: '6px 10px', borderRadius: 8, cursor: 'pointer' }
    const button = { ...label, className: 'subs-btn', border: '1px solid ' + tokens.border, background: 'transparent', color: tokens.text }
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
      return h('button',
        {
          ...rest,
          className,
          disabled,
          onClick,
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
      @supports (color: color-mix(in srgb, red, blue)) {
        .subs-scope {
          --subs-hover: color-mix(in srgb, var(--dsw-alias-text-primary, #8a8a8a) 10%, transparent);
          --subs-press: color-mix(in srgb, var(--dsw-alias-text-primary, #8a8a8a) 20%, transparent);
        }
      }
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

    function Modal({ title, subtitle, children, actions, onClose, width, height, inlineActions }) {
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
          h('div', { style: { flex: 1, minHeight: 0, overflow: 'auto' } }, children),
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
        h('div', { style: { fontSize: 18, fontWeight: 600, marginBottom: 4 } }, '字幕工作台'),
        h('div', { style: { ...code, marginBottom: 14 } }, '日语视频 → 中日双语字幕 · 自带 ffmpeg / Python / Whisper 运行时 · ' + BUILD),
        h(StudioBody),
      )
    }

    function StudioBody() {
      const [status, setStatus] = useState(null)
      const [error, setError] = useState('')
      const [installDir, setInstallDir] = useState('')
      const [withModel, setWithModel] = useState(false)
      const [media, setMedia] = useState('')
      const [notice, setNotice] = useState('')
      const [projects, setProjects] = useState([])
      const [detail, setDetail] = useState(null)
      const [cueSource, setCueSource] = useState('')
      const [showHidden, setShowHidden] = useState(false)
      const [editing, setEditing] = useState(false)
      const [draft, setDraft] = useState([])
      const [runtimeOpen, setRuntimeOpen] = useState(false)
      const [picker, setPicker] = useState(null)
      const [places, setPlaces] = useState([])
      const lastDir = useRef('')
      const [componentDialog, setComponentDialog] = useState('')
      const [componentPath, setComponentPath] = useState('')
      const [removeDialog, setRemoveDialog] = useState('')
      const [deleteDialog, setDeleteDialog] = useState(null)
      const [migrateTarget, setMigrateTarget] = useState('')
      const mounted = useRef(true)

      const inFlight = useRef(false)
      const refresh = useCallback(async () => {
        if (inFlight.current) return
        inFlight.current = true
        try {
          const query = installDir ? '?installDir=' + encodeURIComponent(installDir) : ''
          const next = await callApi('/status' + query)
          if (!mounted.current) return
          if (next.error) setError(String(next.error))
          else {
            setStatus(next)
            setError('')
            if (!installDir) setInstallDir(next.root)
          }
          if (next.error) trace('status:error ' + next.error)
          const list = await callApi('/projects')
          if (mounted.current && Array.isArray(list.projects)) setProjects(list.projects)
        } finally {
          inFlight.current = false
        }
      }, [installDir])

      useEffect(() => {
        mounted.current = true
        refresh()
        const timer = setInterval(refresh, 5000)
        trace('body:mounted')
        return () => {
          mounted.current = false
          clearInterval(timer)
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
          setDetail(null)
          setEditing(false)
          setPicker(null)
        }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
      }, [deleteDialog, componentDialog, removeDialog, detail, picker])

      const install = async () => {
        setNotice('正在启动安装任务…')
        const result = await callApi('/install', {
          method: 'POST',
          body: JSON.stringify({ installDir: installDir || undefined, withModel }),
        })
        setNotice(result.error ? '安装失败：' + result.error : '安装任务已启动：' + result.jobId)
        refresh()
      }

      const KIND_LABEL = { install: '安装', transcribe: '转写' }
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
        done: '完成',
      }

      const browseFor = async (mode, startDir) => {
        const result = await callApi('/fs/pick', { method: 'POST', body: JSON.stringify({ mode }) })
        if (result && result.path) {
          if (mode === 'dir') setInstallDir(result.path)
          else setMedia(result.path)
          return
        }
        if (result && result.canceled) return
        openPicker(mode, startDir)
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
        loadDir(mode, initial)
      }

      const pickEntry = (mode, entry, isDir) => {
        if (isDir) {
          loadDir(mode, entry.path)
          return
        }
        setMedia(entry.path)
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
        const result = await callApi('/runtime/migrate', {
          method: 'POST',
          body: JSON.stringify({ target: migrateTarget.trim() }),
        })
        if (result.error) {
          setNotice('迁移失败：' + result.error)
          return
        }
        setInstallDir(result.root)
        setMigrateTarget('')
        setNotice('已迁移到 ' + result.root)
        refresh()
      }

      const transcribe = async () => {
        if (!media.trim()) {
          setNotice('请先填写视频或音频的绝对路径')
          return
        }
        setNotice('正在启动转写任务…')
        const result = await callApi('/transcribe', {
          method: 'POST',
          body: JSON.stringify({ installDir: installDir || undefined, media: media.trim() }),
        })
        setNotice(result.error ? '转写失败：' + result.error : '转写任务已启动：' + result.jobId)
        refresh()
      }

      const openProject = async (project) => {
        const next = await callApi('/project?dir=' + encodeURIComponent(project.dir))
        if (next.error) {
          setNotice('读取项目失败：' + next.error)
          return
        }
        setDetail(next)
        setEditing(false)
        setDraft(Array.isArray(next.cueList) ? next.cueList.map((cue) => ({ ...cue })) : [])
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
          setDetail(null)
          setEditing(false)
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
        if (!detail) return
        const cues = draft.map((cue) => {
          const out = { from: cue.from, to: cue.to, jp: cue.jp, zh: cue.zh }
          if (Number.isFinite(Number(cue.start))) out.start = Number(cue.start)
          if (Number.isFinite(Number(cue.end))) out.end = Number(cue.end)
          return out
        })
        const result = await callApi('/save-cues', {
          method: 'POST',
          body: JSON.stringify({ dir: detail.dir, cues }),
        })
        if (result.error) {
          setNotice('保存失败：' + result.error)
          return
        }
        setNotice('已保存 ' + result.count + ' 条 cue')
        await openProject(detail)
      }

      const importCues = async () => {
        if (!detail || !cueSource.trim()) {
          setNotice('请先选择项目并填写 cues.json 的绝对路径')
          return
        }
        const result = await callApi('/import-cues', {
          method: 'POST',
          body: JSON.stringify({ dir: detail.dir, from: cueSource.trim() }),
        })
        setNotice(result.error ? '导入失败：' + result.error : '已导入 cues.json')
        openProject(detail)
      }

      const exportSrt = async () => {
        if (!detail) return
        const result = await callApi('/export', { method: 'POST', body: JSON.stringify({ dir: detail.dir }) })
        if (result.error) {
          setNotice('导出失败：' + result.error + (result.details ? '（' + result.details.join('; ') + '）' : ''))
          return
        }
        setNotice('已导出：' + result.out + '（' + result.stats.cues + ' 条，最长 ' + result.stats.maxDuration + 's）')
        openProject(detail)
        refresh()
      }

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
          }
          const second = {
            from: cue.from,
            to: cue.to,
            jp: jpText.slice(jpCut).trim(),
            zh: zhText.slice(zhCut).trim(),
            start: mid,
            end: Number(cue.end),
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
              return { ...cue, start, end: Math.max(Number(cue.end), start + 0.2) }
            }
            const end = +(Number(cue.end) + delta).toFixed(2)
            return { ...cue, end: Math.max(end, Number(cue.start) + 0.2) }
          }),
        )
      }

      const resetTimes = () => {
        setDraft((current) => current.map((cue) => ({ from: cue.from, to: cue.to, jp: cue.jp, zh: cue.zh })))
      }

      const small = { ...button, padding: '2px 7px', fontSize: 11 }

      return h(
        'div',
        { className: 'subs-scope', style: { color: tokens.text, fontSize: 13, userSelect: 'none', WebkitUserSelect: 'none' } },
        h('style', { dangerouslySetInnerHTML: { __html: STYLE_SHEET } }),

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
                    value: installDir,
                    placeholder: '安装目录（默认 %LOCALAPPDATA%\\DshSubtitle）',
                    onChange: (event) => setInstallDir(event.target.value),
                  }),
                  h(
                    B,
                    { style: { ...button, flex: '0 0 auto' }, onClick: () => browseFor('dir', installDir) },
                    '浏览',
                  ),
                ),
                h(
                  'label',
                  { key: 'model', style: { display: 'flex', gap: 6, alignItems: 'center', margin: '8px 0', fontSize: 12, color: tokens.muted } },
                  h('input', { type: 'checkbox', checked: withModel, onChange: (event) => setWithModel(event.target.checked) }),
                  '同时下载 Whisper 模型（约 1.5 GB）',
                ),
                h(B, { key: 'install', style: primary, onClick: install }, '安装 / 修复运行时'),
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
                    placeholder: '目标目录，例如 D:\\DshSubtitle',
                    onChange: (event) => setMigrateTarget(event.target.value),
                  }),
                  h(B, { style: { ...button, marginTop: 6 }, onClick: migrate }, '一键迁移'),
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
              placeholder: '视频或音频的绝对路径，例如 D:\\video\\foo.mp4',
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
            { style: { marginTop: 8 } },
            h(B, { style: primary, onClick: transcribe }, '开始转写'),
          ),
        ),

        h(
          'div',
          { style: { ...card } },
          h('div', { style: sectionTitle }, '任务'),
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
                        ? h(B, { style: small, onClick: () => cancelTask(job.id) }, '取消')
                        : null,
                    ),
                  ),
                  h(Progress, { pct: job.pct, status: job.status }),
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
              { style: { display: 'flex', gap: 4, alignItems: 'center', fontSize: 11, color: tokens.muted } },
              h('input', { type: 'checkbox', checked: showHidden, onChange: (event) => setShowHidden(event.target.checked) }),
              '显示已隐藏',
            ),
          ),
          visibleProjects.length === 0
            ? h('div', { style: code }, '还没有项目，先在下面转写一个视频')
            : h(
                'div',
                { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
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
                          }, '恢复')
                        : null,
                    ),
                    h(
                      'div',
                      { style: { ...code, display: 'flex', gap: 8, flexWrap: 'wrap' } },
                      h('span', null, project.fragments + ' 段'),
                      h('span', null, project.cues + ' cue'),
                      project.srt ? h('span', null, 'SRT') : null,
                      project.hidden ? h('span', { style: { color: tokens.danger } }, '已隐藏') : null,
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
              onClose: () => {
                setDetail(null)
                setEditing(false)
              },
              actions: [
                h(B, { key: 'close', style: quietButton, onClick: () => { setDetail(null); setEditing(false) } }, '关闭'),
              ],
              children: [
                detail.errors && detail.errors.length
                  ? h('div', { key: 'errors', style: { ...code, color: tokens.danger, marginBottom: 8 } }, detail.errors.join('；'))
                  : null,
                h(
                  'div',
                  { key: 'toolbar', style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
                  h(B, { style: primary, onClick: exportSrt }, '导出 SRT'),
                  h(B,
                    {
                      style: editing ? primary : button,
                      onClick: () => {
                        if (!editing) setDraft((detail.cueList || []).map((cue) => ({ ...cue })))
                        setEditing(!editing)
                      },
                      disabled: !detail.cueList || detail.cueList.length === 0,
                    },
                    editing ? '取消编辑' : '编辑 cue',
                  ),
                  editing
                    ? h(B, { style: primary, onClick: saveEdits }, '保存修改')
                    : h(B, { style: button, onClick: () => openProject(detail) }, '刷新'),
                  editing ? h(B, { style: quietButton, onClick: resetTimes }, '全部恢复自动时间') : null,
                ),
                h('input', {
                  key: 'import',
                  style: { ...input, marginTop: 8 },
                  value: cueSource,
                  placeholder: '可选：外部 cues.json 绝对路径（导入 AI 校对结果）',
                  onChange: (event) => setCueSource(event.target.value),
                }),
                h(B, { key: 'import-btn', style: { ...button, marginTop: 6 }, onClick: importCues }, '导入 cues.json'),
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
                            '#' + (index + 1) + ' · ' + Number(cue.start).toFixed(2) + 's → ' + Number(cue.end).toFixed(2) + 's · 片段 ' + cue.from + '-' + cue.to + (cue.fixed ? ' · 手动时间' : ''),
                          ),
                          h('input', {
                            style: { ...input, marginTop: 4 },
                            value: cue.jp,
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
                            h(B, { style: small, onClick: () => nudgeTime(index, 'start', -0.1) }, '起点 −0.1'),
                            h(B, { style: small, onClick: () => nudgeTime(index, 'start', 0.1) }, '起点 +0.1'),
                            h(B, { style: small, onClick: () => nudgeTime(index, 'end', -0.1) }, '终点 −0.1'),
                            h(B, { style: small, onClick: () => nudgeTime(index, 'end', 0.1) }, '终点 +0.1'),
                            h(B, { style: small, onClick: () => splitCue(index) }, '拆分'),
                            h(B, { style: small, disabled: index === draft.length - 1, onClick: () => mergeNext(index) }, '与下一条合并'),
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
                            h('div', { style: code }, row.start + 's → ' + row.end + 's'),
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
                  ? h(B, { key: 'choose', style: primary, onClick: () => { setInstallDir(picker.dir); setPicker(null) } }, '选择当前文件夹')
                  : null,
                h(B, { key: 'cancel', style: quietButton, onClick: () => setPicker(null) }, '取消'),
              ].filter(Boolean),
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
                '「仅从列表移除」会保留磁盘上的音频、asr.json、cues.json 和字幕；「连本地文件一起删除」会删掉整个项目目录，无法撤销。',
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
                        placeholder: '目录路径，例如 D:\\tools\\ffmpeg\\bin',
                        onChange: (event) => setComponentPath(event.target.value),
                      })
                    : null,
                ],
                actions: [
                  h(B, { key: 'install', style: primary, onClick: () => { setComponentDialog(''); install() } }, '重新安装'),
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

        notice ? h('div', { style: { ...code, marginTop: 4 } }, notice) : null,
        error ? h('div', { style: { ...code, color: tokens.danger, marginTop: 4 } }, '接口错误：' + error) : null,
      )
    }

    function SafeStudio() {
      if (!mountAllowed()) return h('div', { style: { padding: 16, color: '#c9910a', fontSize: 12 } }, '检测到面板在循环挂载，已暂停渲染以免卡死。请刷新页面；若反复出现请反馈。')
      trace('mount:settings')
      return h(Boundary, null, h(Studio))
    }

    function StudioPage() {
      if (!mountAllowed()) return h('div', { style: { padding: 12, color: '#c9910a', fontSize: 12 } }, '检测到面板在循环挂载，已暂停渲染以免卡死。请刷新页面；若反复出现请反馈。')
      trace('mount:sidebar')
      return h(Boundary, null, h('div', { style: { padding: 12, height: '100%', overflow: 'auto' } }, h(StudioBody)))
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
          attempt('main panel', () => pageSlots.inject('main', () => pageSlots.register({ name: 'main', key: PANEL_ID }, SafeStudio)))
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






