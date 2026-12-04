// Primitives shared by the status page and the panel.
const { useState, useEffect, useRef, useMemo, useCallback, useLayoutEffect, Fragment } = React
const fmt = window.romiFormat

const reduceMotion = () => matchMedia("(prefers-reduced-motion: reduce)").matches
const cx = (...parts) => parts.filter(Boolean).join(" ")

function Icon({ name, size = 16, className, style }) {
  return (
    <svg
      className={cx("icon", className)}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      style={style}
      dangerouslySetInnerHTML={{ __html: window.romiIcons[name] || "" }}
    ></svg>
  )
}

// The brand mark: a lowercase r whose shoulder is an orbit, with the probe
// riding ahead of it. The probe takes the fleet's health and pulses on each push.
function Mark({ size = 22, tone = "ok", beat }) {
  return (
    <svg className="mark" data-tone={tone} width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <path className="mark-r" d="M5.5 20V12A7 7 0 0 1 12.5 5" />
      <circle className="mark-probe" cx="18.3" cy="5" r="2.5" />
      {beat !== undefined && <circle className="mark-beat" key={beat} cx="18.3" cy="5" r="2.5" />}
    </svg>
  )
}

// Mark and name together; the name is the site's own.
function Brand({ name = "romi", tone, beat, size }) {
  return (
    <>
      <Mark tone={tone} beat={beat} size={size} />
      <span className="brand-name">{name}</span>
    </>
  )
}

// What runs the site, and which release of it: one line, the same in every
// language, set on a single baseline.
const PROJECT_URL = "https://github.com/DejavuMoe/romi"
function Powered({ version }) {
  return (
    <p className="powered">
      <span>Powered by</span>
      <a className="powered-brand" href={PROJECT_URL} target="_blank" rel="noreferrer">
        <Mark size={16} />
        <span className="powered-name">romi</span>
        {version && <span className="powered-version num">{version}</span>}
      </a>
    </p>
  )
}

const Button = React.forwardRef(function Button(
  { kind = "secondary", size, icon, iconAfter, busy, done, className, children, type = "button", ...rest },
  ref,
) {
  return (
    <button
      ref={ref}
      type={type}
      className={cx("btn", `btn-${kind}`, size && `btn-${size}`, busy && "is-busy", done && "is-done", className)}
      aria-busy={busy || undefined}
      {...rest}
      disabled={rest.disabled || busy}
    >
      {busy ? <Icon name="loader-circle" className="spin" /> : done ? <Icon name="check" /> : icon && <Icon name={icon} />}
      {children && <span className="btn-label">{children}</span>}
      {iconAfter && <Icon name={iconAfter} />}
    </button>
  )
})

// An icon-only control. Its accessible name is also the tooltip it shows.
const IconButton = React.forwardRef(function IconButton({ label, icon, kind = "ghost", className, tip = "bottom", ...rest }, ref) {
  return (
    <button ref={ref} type="button" className={cx("btn", `btn-${kind}`, "btn-icon", className)} aria-label={label} data-tip={tip} {...rest}>
      <Icon name={icon} />
      <span className="tip" aria-hidden="true">{label}</span>
    </button>
  )
})

function Kbd({ children }) {
  return <kbd className="kbd">{children}</kbd>
}

let fieldSeq = 0
const useId = (prefix = "f") => {
  const ref = useRef(null)
  if (ref.current === null) ref.current = `${prefix}-${++fieldSeq}`
  return ref.current
}

// Label above, one message line below that holds the hint or, in its place, the
// error. A field with neither has no line: fields then follow each other at
// one distance, and an error that appears takes its line when it is needed.
function Field(props) {
  const { label, hint, error, children, className, htmlFor, optional, inline } = props
  const reserve = hint || error
  const id = useId("field")
  const control = htmlFor || `${id}-control`
  const messageId = `${id}-message`
  const child = React.Children.only(children)
  const described = hint || error ? messageId : undefined
  const enhanced = React.cloneElement(child, {
    id: child.props.id || control,
    "aria-describedby": described,
    "aria-invalid": error ? true : undefined,
  })
  return (
    <div className={cx("field", error && "has-error", inline && "field-inline", className)}>
      <label className="field-label" htmlFor={child.props.id || control}>
        <span>{label}</span>
        {optional && <span className="field-optional">{T("可选")}</span>}
      </label>
      {enhanced}
      {reserve && (
        <p className={cx("field-message", error && "is-error")} id={messageId} role={error ? "alert" : undefined}>
          {error ? <Icon name="circle-alert" size={12} /> : null}
          {(error || hint) && <span>{error || hint}</span>}
        </p>
      )}
    </div>
  )
}

const Input = React.forwardRef(function Input({ className, prefix, suffix, ...rest }, ref) {
  if (!prefix && !suffix) return <input ref={ref} className={cx("input", className)} {...rest} />
  return (
    <span className={cx("input-group", className)}>
      {prefix && <span className="input-affix">{prefix}</span>}
      <input ref={ref} className="input" {...rest} />
      {suffix && <span className="input-affix">{suffix}</span>}
    </span>
  )
})

function PasswordInput(props) {
  const [shown, setShown] = useState(false)
  return (
    <span className="input-group input-password">
      <input {...props} className="input" type={shown ? "text" : "password"} />
      <button type="button" className="input-reveal" aria-label={shown ? T("隐藏密码") : T("显示密码")} aria-pressed={shown} onClick={() => setShown(!shown)}>
        <Icon name={shown ? "eye-off" : "eye"} />
      </button>
    </span>
  )
}

function Textarea({ className, ...rest }) {
  return <textarea className={cx("input", "textarea", className)} {...rest} />
}

// One choice from a short list. A button shows the value and opens a listbox in
// the top layer, so the list is drawn by the system on every engine and is
// never clipped by a scrolling sheet. Options are <option> children; onChange
// receives { target: { value } } like a native select.
function Select({ className, children, value, defaultValue, onChange, disabled, id, ...aria }) {
  const options = React.Children.toArray(children).map((o) => ({ value: String(o.props.value ?? o.props.children), label: o.props.children }))
  const own = useId("select")
  const listId = `${id || own}-list`
  const [inner, setInner] = useState(defaultValue ?? options[0]?.value)
  const current = String(value ?? inner)
  const chosen = Math.max(0, options.findIndex((o) => o.value === current))
  const [open, setOpen] = useState(false)
  const [active, setActive] = useState(chosen)
  const button = useRef(null)
  const list = useRef(null)
  const typed = useRef({ text: "", at: 0 })
  const show = () => { if (!disabled) { setActive(chosen); setOpen(true) } }
  const choose = (i) => {
    setOpen(false)
    if (options[i].value === current) return
    setInner(options[i].value)
    onChange && onChange({ target: { value: options[i].value } })
  }
  useLayoutEffect(() => {
    if (!open) return
    const el = list.current
    const trigger = button.current
    const r = trigger.getBoundingClientRect()
    el.showPopover && el.showPopover()
    el.style.minWidth = `${r.width}px`
    const h = el.offsetHeight
    const below = innerHeight - r.bottom
    el.style.left = `${Math.max(8, Math.min(r.left, innerWidth - el.offsetWidth - 8))}px`
    el.style.top = `${below < h + 12 && r.top > below ? Math.max(8, r.top - h - 4) : r.bottom + 4}px`
    const close = () => setOpen(false)
    const outside = (e) => { if (!el.contains(e.target) && !trigger.contains(e.target)) close() }
    const scrolled = (e) => { if (!el.contains(e.target)) close() }
    // Ahead of a sheet's own Escape: the first press closes only the list.
    const escape = (e) => { if (e.key === "Escape") { e.stopPropagation(); close() } }
    trigger.addEventListener("keydown", escape)
    addEventListener("pointerdown", outside, true)
    addEventListener("resize", close)
    addEventListener("scroll", scrolled, true)
    return () => {
      trigger.removeEventListener("keydown", escape)
      removeEventListener("pointerdown", outside, true)
      removeEventListener("resize", close)
      removeEventListener("scroll", scrolled, true)
    }
  }, [open])
  useEffect(() => {
    if (open) list.current?.querySelector(".is-active")?.scrollIntoView({ block: "nearest" })
  }, [open, active])
  const key = (e) => {
    const move = (to) => { e.preventDefault(); open ? setActive((to + options.length) % options.length) : show() }
    if (e.key === "ArrowDown") move(active + 1)
    else if (e.key === "ArrowUp") move(active - 1)
    else if (e.key === "Home" && open) move(0)
    else if (e.key === "End" && open) move(options.length - 1)
    else if ((e.key === "Enter" || e.key === " ") && open) { e.preventDefault(); choose(active) }
    else if (e.key === "Tab" && open) setOpen(false)
    else if (e.key.length === 1 && e.key !== " " && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const t = typed.current
      t.text = e.timeStamp - t.at > 600 ? e.key : t.text + e.key
      t.at = e.timeStamp
      const hit = options.findIndex((o) => String(o.label).toLowerCase().startsWith(t.text.toLowerCase()))
      if (hit >= 0) open ? setActive(hit) : choose(hit)
    }
  }
  return (
    <span className={cx("select", className)}>
      <button
        ref={button}
        type="button"
        id={id}
        className="select-button"
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={listId}
        aria-activedescendant={open ? `${listId}-${active}` : undefined}
        disabled={disabled}
        onClick={() => (open ? setOpen(false) : show())}
        onKeyDown={key}
        {...aria}
      >
        <span className="select-value">{options[chosen]?.label}</span>
        <Icon name="chevron-down" />
      </button>
      {open && (
        <ul ref={list} id={listId} className="select-list" role="listbox" popover="manual">
          {options.map((o, i) => (
            <li
              key={o.value}
              id={`${listId}-${i}`}
              role="option"
              aria-selected={i === chosen}
              className={cx("select-option", i === active && "is-active")}
              onPointerMove={() => setActive(i)}
              onClick={() => { choose(i); button.current.focus() }}
            >
              <span>{o.label}</span>
              {i === chosen && <Icon name="check" size={14} />}
            </li>
          ))}
        </ul>
      )}
    </span>
  )
}

function UnitInput({ unit, units, unitLabel, onUnit, ...rest }) {
  return (
    <span className="input-group">
      <input className="input" inputMode="decimal" {...rest} />
      <Select className="select-unit" aria-label={unitLabel} value={unit} onChange={(e) => onUnit(e.target.value)}>
        {units.map((u) => {
          const [value, shown = value] = [].concat(u)
          return <option key={value} value={value}>{shown}</option>
        })}
      </Select>
    </span>
  )
}

// A search field with its own clear button in place of the engine's.
function SearchField({ label, value, onChange, placeholder, className }) {
  const ref = useRef(null)
  return (
    <span className={cx("search-field", className)}>
      <Icon name="search" />
      <input ref={ref} type="search" aria-label={label} placeholder={placeholder} value={value} onChange={(e) => onChange(e.target.value)} />
      {value && (
        <button type="button" className="search-clear" aria-label={T("清除搜索")} onClick={() => { onChange(""); ref.current.focus() }}>
          <Icon name="x" size={14} />
        </button>
      )}
    </span>
  )
}

function Switch({ checked, onChange, label, detail, disabled, id }) {
  const own = useId("switch")
  return (
    <label className={cx("switch-row", disabled && "is-disabled")} htmlFor={id || own}>
      <button
        id={id || own}
        type="button"
        role="switch"
        aria-checked={!!checked}
        disabled={disabled}
        className="switch"
        onClick={() => onChange(!checked)}
      >
        <span className="switch-thumb"></span>
      </button>
      {(label || detail) && (
        <span className="switch-text">
          {label && <span className="switch-label">{label}</span>}
          {detail && <span className="switch-detail">{detail}</span>}
        </span>
      )}
    </label>
  )
}

function Check({ checked, onChange, children, detail, disabled, name, value, required }) {
  return (
    <label className={cx("check-row", disabled && "is-disabled")}>
      <input type="checkbox" checked={checked} onChange={(e) => onChange && onChange(e.target.checked)} disabled={disabled} name={name} value={value} required={required} />
      <span className="check-box" aria-hidden="true"><Icon name="check" size={12} /></span>
      <span className="check-text">
        <span>{children}</span>
        {detail && <span className="check-detail">{detail}</span>}
      </span>
    </label>
  )
}

// A single choice among a few, drawn as a joined row.
function Segmented({ options, value, onChange, label, size, className }) {
  const refs = useRef([])
  const index = Math.max(0, options.findIndex((o) => o.value === value))
  const move = (to) => {
    const next = (to + options.length) % options.length
    onChange(options[next].value)
    refs.current[next]?.focus()
  }
  return (
    <div
      className={cx("segmented", size && `segmented-${size}`, className)}
      role="radiogroup"
      aria-label={label}
      style={{ "--count": options.length, "--index": index }}
      onKeyDown={(e) => {
        if (e.key === "ArrowRight" || e.key === "ArrowDown") { e.preventDefault(); move(index + 1) }
        if (e.key === "ArrowLeft" || e.key === "ArrowUp") { e.preventDefault(); move(index - 1) }
      }}
    >
      <span className="segmented-thumb" aria-hidden="true"></span>
      {options.map((o, i) => (
        <button
          key={o.value}
          ref={(el) => (refs.current[i] = el)}
          type="button"
          role="radio"
          data-value={o.value}
          aria-checked={o.value === value}
          tabIndex={o.value === value ? 0 : -1}
          onClick={() => onChange(o.value)}
        >
          {o.icon && <Icon name={o.icon} />}
          {o.status && <StatusDot status={o.status} />}
          {o.label && <span>{o.label}</span>}
          {o.count !== undefined && <span className="segmented-count">{o.count}</span>}
        </button>
      ))}
    </div>
  )
}

// ARIA tabs: one stop in the tab order, arrows and Home/End move and wrap.
function Tabs({ tabs, value, onChange, label, idPrefix = "tab" }) {
  const refs = useRef({})
  return (
    <div
      className="tabs"
      role="tablist"
      aria-label={label}
      onKeyDown={(e) => {
        const at = tabs.findIndex((t) => t.value === value)
        const to =
          e.key === "ArrowRight" ? at + 1 : e.key === "ArrowLeft" ? at - 1 : e.key === "Home" ? 0 : e.key === "End" ? tabs.length - 1 : null
        if (to === null) return
        e.preventDefault()
        const next = tabs[(to + tabs.length) % tabs.length].value
        onChange(next)
        refs.current[next]?.focus()
      }}
    >
      {tabs.map((t) => (
        <button
          key={t.value}
          ref={(el) => (refs.current[t.value] = el)}
          id={`${idPrefix}-${t.value}`}
          role="tab"
          type="button"
          aria-selected={t.value === value}
          aria-controls={`${idPrefix}-panel-${t.value}`}
          tabIndex={t.value === value ? 0 : -1}
          onClick={() => onChange(t.value)}
        >
          {t.icon && <Icon name={t.icon} />}
          <span>{t.label}</span>
          {t.count !== undefined && <span className="tab-count">{t.count}</span>}
        </button>
      ))}
    </div>
  )
}

// ---- overlays --------------------------------------------------------------

const FOCUSABLE = 'a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])'

// Keeps focus inside, closes on Escape, hands focus back to what opened it, and
// locks page scroll without the scrollbar's width shifting the layout.
function useOverlay(open, onClose, panelRef, focusPanel) {
  // Escape calls whatever closing means now, not what it meant when the
  // surface opened: an inspector with edits asks before it goes.
  const close = useRef(onClose)
  close.current = onClose
  useLayoutEffect(() => {
    if (!open) return
    const opener = document.activeElement
    const root = document.documentElement
    // The page's scrollbar gutter becomes padding of the same width, so the scrim
    // covers the whole window and nothing behind it moves.
    if (!root.classList.contains("is-locked")) root.style.setProperty("--gutter-w", `${innerWidth - root.clientWidth}px`)
    root.classList.add("is-locked")
    const panel = panelRef.current
    const first = focusPanel ? panel : panel && (panel.querySelector("[data-autofocus]") || panel.querySelector(FOCUSABLE))
    requestAnimationFrame(() => (first || panel)?.focus())
    const key = (e) => {
      if (e.key === "Escape") {
        e.stopPropagation()
        close.current()
      }
      if (e.key !== "Tab" || !panel) return
      const items = [...panel.querySelectorAll(FOCUSABLE)].filter((el) => el.offsetParent !== null)
      if (!items.length) return
      const [a, b] = [items[0], items[items.length - 1]]
      if (e.shiftKey && document.activeElement === a) { e.preventDefault(); b.focus() }
      else if (!e.shiftKey && document.activeElement === b) { e.preventDefault(); a.focus() }
    }
    panel?.addEventListener("keydown", key)
    return () => {
      panel?.removeEventListener("keydown", key)
      if (!document.querySelector(".overlay")) document.documentElement.classList.remove("is-locked")
      requestAnimationFrame(() => {
        if (!document.querySelector(".overlay")) document.documentElement.classList.remove("is-locked")
        if (opener && document.contains(opener)) opener.focus()
      })
    }
  }, [open])
}

// Head, an optional bar such as tabs, and the foot stay put; only the body
// scrolls, and every row keeps the same scrollbar gutter, so the surface never
// changes size or shifts when its content grows or shrinks.
function Dialog({ title, subtitle, onClose, children, footer, size = "md", kind = "center", className, labelledBy, head, bar, focusPanel }) {
  const panel = useRef(null)
  const titleId = useId("dialog")
  useOverlay(true, onClose, panel, focusPanel)
  return ReactDOM.createPortal(
    <div className={cx("overlay", `overlay-${kind}`)} onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div
        ref={panel}
        className={cx("dialog", `dialog-${kind}`, `dialog-${size}`, className)}
        role="dialog"
        aria-modal="true"
        aria-labelledby={labelledBy || titleId}
        tabIndex={-1}
      >
        <div className="dialog-head">
          {head || (
            <div className="dialog-titles">
              <h2 id={titleId}>{title}</h2>
              {subtitle && <p className="dialog-subtitle">{subtitle}</p>}
            </div>
          )}
          <IconButton label={T("关闭")} icon="x" onClick={onClose} className="dialog-close" tip="left" />
        </div>
        {bar && <div className="dialog-bar">{bar}</div>}
        <div className="dialog-body">{children}</div>
        {footer && <div className="dialog-foot">{footer}</div>}
      </div>
    </div>,
    document.body,
  )
}

function Confirm({ title, detail, confirmLabel = T("确认"), danger = true, onConfirm, onClose, busy, children }) {
  return (
    <Dialog
      title={title}
      onClose={onClose}
      size="sm"
      footer={
        <>
          <Button onClick={onClose} data-autofocus>{T("取消")}</Button>
          <Button kind={danger ? "danger" : "primary"} busy={busy} onClick={onConfirm}>{confirmLabel}</Button>
        </>
      }
    >
      {detail && <p className="confirm-detail">{detail}</p>}
      {children}
    </Dialog>
  )
}

// What an action is doing, said where it was asked for: busy while it runs,
// done for a moment once it has, or the reason it failed until the next try.
// Nothing is announced anywhere else on the page.
const DONE_MS = 2000
function useAction() {
  const [state, setState] = useState({ phase: "idle", message: "" })
  const timer = useRef(0)
  useEffect(() => () => clearTimeout(timer.current), [])
  const settle = (phase, message = "") => {
    clearTimeout(timer.current)
    setState({ phase, message })
    if (phase === "done") timer.current = setTimeout(() => setState({ phase: "idle", message: "" }), DONE_MS)
  }
  return {
    ...state,
    busy: state.phase === "busy",
    isDone: state.phase === "done",
    failed: state.phase === "failed",
    start: () => settle("busy"),
    done: (message) => settle("done", message),
    fail: (message) => settle("failed", message),
    reset: () => settle("idle"),
  }
}

// The line beside a card's or a sheet's actions: why the last one failed, that
// it worked, what is still unsaved, or a standing note, in that order.
function ActionNote({ action, dirty, dirtyNote, note }) {
  if (action && action.failed)
    return <span className="action-note" data-tone="bad" role="alert"><Icon name="circle-alert" size={14} /><span>{action.message}</span></span>
  if (action && action.isDone)
    return <span className="action-note" data-tone="ok" role="status"><Icon name="check" size={14} /><span>{action.message || T("已保存")}</span></span>
  return <span className="action-note">{dirty ? dirtyNote || T("有未保存的修改") : note}</span>
}

// The one save row: the note, then discard and save at the bottom right. Save
// waits for a change; `children` are the other actions, placed before the pair.
function SaveRow({ dirty, action, invalid, note, dirtyNote, onDiscard, children, form }) {
  const busy = !!action && action.busy
  return (
    <div className="inspector-actions">
      <ActionNote action={action} dirty={dirty} dirtyNote={dirtyNote} note={note} />
      {children}
      <Button disabled={!dirty || busy} onClick={onDiscard}>{T("放弃")}</Button>
      <Button kind="primary" type="submit" form={form} busy={busy} done={!!action && action.isDone && !dirty} disabled={!dirty || invalid}>{T("保存")}</Button>
    </div>
  )
}

// An action that cannot be taken back is asked for twice, in the same place.
// The first press arms the button, which then says what the next press does;
// it stands down by itself after a few seconds, on Escape, or when focus moves
// on. A second press that lands at once is the tail of a double click, not an
// answer, and is ignored. No dialog opens and nothing is announced afterwards:
// what was removed going away is the answer.
const ARMED_MS = 4000
const ARMED_GUARD_MS = 350
function ArmedButton({ children, armedLabel = T("确认删除"), busyLabel, icon = "trash-2", size, kind = "danger-ghost", onConfirm, onArmed, className, ...rest }) {
  const [armed, setArmed] = useState(false)
  const [busy, setBusy] = useState(false)
  const at = useRef(0)
  const alive = useRef(true)
  useEffect(() => () => { alive.current = false }, [])
  const set = (value) => { setArmed(value); onArmed && onArmed(value) }
  useEffect(() => {
    if (!armed || busy) return
    const t = setTimeout(() => set(false), ARMED_MS)
    return () => clearTimeout(t)
  }, [armed, busy])
  const press = () => {
    if (!armed) {
      at.current = performance.now()
      return set(true)
    }
    if (performance.now() - at.current < ARMED_GUARD_MS) return
    const pending = onConfirm()
    if (!pending || typeof pending.then !== "function") return set(false)
    setBusy(true)
    pending.then(() => {}, () => {}).then(() => { if (alive.current) { setBusy(false); set(false) } })
  }
  return (
    <Button
      kind={armed ? "danger" : kind}
      size={size}
      icon={icon}
      busy={busy}
      className={cx("btn-armed", armed && !busy && "is-armed", className)}
      onClick={press}
      onBlur={() => armed && !busy && set(false)}
      onKeyDown={(e) => { if (e.key === "Escape" && armed && !busy) { e.stopPropagation(); set(false) } }}
      {...rest}
    >
      {busy ? busyLabel || armedLabel : armed ? armedLabel : children}
    </Button>
  )
}

// A destructive action with what it costs said beside it. Armed, the line
// names exactly what the next press removes.
function DangerZone({ title, detail, armedDetail, error, children, ...button }) {
  const [armed, setArmed] = useState(false)
  return (
    <div className="danger-zone" data-armed={armed || undefined}>
      <div>
        <p className="danger-title">{title}</p>
        {error
          ? <p className="danger-detail is-error" role="alert">{error}</p>
          : <p className="danger-detail" role={armed ? "status" : undefined}>{armed ? armedDetail || detail : detail}</p>}
      </div>
      <ArmedButton onArmed={setArmed} {...button}>{children}</ArmedButton>
    </div>
  )
}

// Copies, and says whether it could. Where the clipboard is out of reach the
// caller selects the text instead, so the keyboard shortcut still works.
async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch (_) {
    return false
  }
}
function selectText(el) {
  if (!el) return
  const range = document.createRange()
  range.selectNodeContents(el)
  const selection = getSelection()
  selection.removeAllRanges()
  selection.addRange(range)
}
// "copied" or "failed" for a moment after a copy, then nothing.
function useCopied(ms = 1600) {
  const [state, setState] = useState("")
  const timer = useRef(0)
  useEffect(() => () => clearTimeout(timer.current), [])
  const copy = async (text, el) => {
    const ok = await copyText(text)
    if (!ok) selectText(el)
    clearTimeout(timer.current)
    setState(ok ? "copied" : "failed")
    timer.current = setTimeout(() => setState(""), ok ? ms : 4000)
    return ok
  }
  return [state, copy]
}

// A value with its copy control beside it; the control shows on hover and focus,
// and stays faintly visible on touch screens.
function CopyValue({ value, label, empty = T("未上报"), mono = true, className }) {
  const [state, copy] = useCopied(1400)
  const text = useRef(null)
  if (!value) return <span className={cx("copy-value is-empty", className)}>{empty}</span>
  return (
    <span className={cx("copy-value", mono && "mono", className)} data-copy={state || undefined}>
      <span className="copy-text" ref={text}>{value}</span>
      <button
        type="button"
        className="copy-button"
        aria-label={T("复制{label}", { label })}
        onClick={(e) => { e.stopPropagation(); copy(value, text.current) }}
      >
        <Icon name={state === "copied" ? "check" : state === "failed" ? "circle-alert" : "copy"} size={14} />
      </button>
      <span className="sr-only" role="status">{state === "copied" ? T("已复制") : state === "failed" ? T("无法访问剪贴板，已选中文本，请手动复制") : ""}</span>
    </span>
  )
}

// A block of command text with its own copy action.
function CodeBlock({ code, label, disabled, empty }) {
  const [state, copy] = useCopied()
  const pre = useRef(null)
  return (
    <div className={cx("code-block", disabled && "is-disabled")}>
      <pre ref={pre}>{disabled ? empty : code}</pre>
      {!disabled && <CopyButton size="sm" state={state} label={label} onClick={() => copy(code, pre.current)} />}
    </div>
  )
}
// The copy action as a labelled button: the label says what happened.
function CopyButton({ state, label, ...rest }) {
  return (
    <Button icon={state === "copied" ? "check" : state === "failed" ? "circle-alert" : "copy"} {...rest}>
      <span role="status">{state === "copied" ? T("已复制") : state === "failed" ? T("已选中，请手动复制") : label}</span>
    </Button>
  )
}

// ---- status ----------------------------------------------------------------

function StatusDot({ status, beat, size }) {
  return (
    <span className="status-dot" data-status={status} style={size ? { "--dot": `${size}px` } : null} aria-hidden="true">
      {status === "online" && beat !== undefined && <i className="status-ripple" key={beat}></i>}
    </span>
  )
}
// `since` adds how long a node has been away, where no other line says it.
function StatusBadge({ node, beat, compact, since }) {
  const status = fmt.connection(node)
  const gap = since && (status === "offline" || status === "reconnecting") ? awayFor(node) : ""
  return (
    <span className={cx("status", compact && "status-compact")} data-status={status}>
      <StatusDot status={status} beat={beat} />
      <span>{fmt.CONNECTION[status]}{gap && <span className="status-since num"> · {gap}</span>}</span>
    </span>
  )
}
// How long ago a node that is not reporting was last heard from.
function awayFor(node) {
  const gap = Math.max(0, Date.now() / 1000 - node.last_seen)
  return gap < 3600 ? T("{m} 分钟", { m: Math.max(1, Math.round(gap / 60)) }) : fmt.uptime(gap)
}

// Download or upload: a coloured arrow, and the word for screen readers.
function DirMark({ dir }) {
  return (
    <span className="dir" data-dir={dir}>
      <Icon name={dir === "down" ? "arrow-down" : "arrow-up"} size={12} />
      <span className="sr-only">{dir === "down" ? T("下载") : T("上传")}</span>
    </span>
  )
}

// A figure with its direction; animated when it is a number.
function DirValue({ dir, value, unit, digits = 1 }) {
  return (
    <span className="dir-value" data-dir={dir}>
      <DirMark dir={dir} />
      <span className="num">
        {value == null ? "—" : typeof value === "number" ? <AnimatedNumber key={unit} value={value} format={(v) => v.toFixed(digits)} /> : value}
        {value != null && unit && <span className="unit">{unit}</span>}
      </span>
    </span>
  )
}

function Region({ code, full }) {
  if (!code) return null
  const name = window.romiGeo.countryName(code)
  return (
    <span className="region" data-tip-text={name}>
      <span className="region-code">{code}</span>
      {full && <span className="region-name">{name}</span>}
    </span>
  )
}

// A bar whose fill carries the level; the number beside it says it in words.
function Meter({ value, tone, thin, marker, label }) {
  const t = tone || fmt.tone(value)
  const width = value == null ? 0 : Math.max(0, Math.min(100, value))
  return (
    <span className={cx("meter", thin && "meter-thin")} data-tone={t} aria-hidden={label ? undefined : "true"} role={label ? "meter" : undefined} aria-label={label} aria-valuenow={label && value != null ? Math.round(value) : undefined} aria-valuemin={label ? 0 : undefined} aria-valuemax={label ? 100 : undefined}>
      <span className="meter-fill" style={{ width: `${width}%` }}></span>
      {marker != null && <span className="meter-marker" style={{ left: `${Math.max(0, Math.min(100, marker))}%` }}></span>}
    </span>
  )
}

// A level in a table cell: the figure over its thin bar. `inline` sets label,
// bar and figure on one line. A percentage takes its level's colour; a figure
// given as `text` does not.
function MeterCell({ label, value, text, tone, inline }) {
  const level = fmt.tone(value)
  const figure = <b className="num">{text ?? (value == null ? "—" : `${Math.round(value)}%`)}</b>
  const bar = <Meter value={value} thin tone={tone || level} />
  return (
    <span className={cx("meter-cell", inline && "meter-cell-inline")} data-tone={text == null ? level : undefined}>
      {inline && <span className="meter-cell-label">{label}</span>}
      {inline ? <>{bar}{figure}</> : <>{figure}{bar}</>}
    </span>
  )
}

// An action that returns a promise keeps its button busy until it settles, so
// a retry that takes a moment is seen to be under way.
function Empty({ icon = "server", title, detail, action, onAction, error, secondary, onSecondary, compact }) {
  const [busy, setBusy] = useState(false)
  const alive = useRef(true)
  useEffect(() => () => { alive.current = false }, [])
  const act = () => {
    const pending = onAction?.()
    if (!pending || typeof pending.then !== "function") return
    setBusy(true)
    pending.then(() => {}, () => {}).then(() => alive.current && setBusy(false))
  }
  return (
    <div className={cx("empty", error && "is-error", compact && "empty-compact")} role={error ? "alert" : undefined}>
      <span className="empty-icon"><Icon name={error ? "triangle-alert" : icon} size={20} /></span>
      <p className="empty-title">{title}</p>
      {detail && <p className="empty-detail">{detail}</p>}
      {(action || secondary) && (
        <div className="empty-actions">
          {secondary && <Button onClick={onSecondary}>{secondary}</Button>}
          {action && <Button kind={error ? "secondary" : "primary"} icon={error ? "refresh-cw" : undefined} busy={busy} onClick={act}>{action}</Button>}
        </div>
      )}
    </div>
  )
}

function Notice({ tone = "info", icon, children, action }) {
  return (
    <div className="notice" data-tone={tone} role={tone === "bad" ? "alert" : undefined}>
      <Icon name={icon || (tone === "bad" ? "triangle-alert" : tone === "warn" ? "circle-alert" : "info")} />
      <div className="notice-text">{children}</div>
      {action}
    </div>
  )
}

// ---- live data -------------------------------------------------------------

// The node list as the hub last pushed it, re-rendered on every push.
function useFleet() {
  const [, setVersion] = useState(0)
  useEffect(() => window.romiSim.subscribe(() => setVersion((v) => v + 1)), [])
  const nodes = window.romiSim.nodes().map((n) => ({ ...n }))
  return { nodes, tick: window.romiSim.tick(), connected: window.romiSim.connected(), updated: window.romiSim.updated() }
}

// State that outlives the component: a list keeps its search and filter while
// a node's page is open over it. Gone on reload, like the rest of the page.
const keptState = new Map()
function useKept(key, initial) {
  const [value, setValue] = useState(() => (keptState.has(key) ? keptState.get(key) : initial))
  return [value, (next) => { keptState.set(key, next); setValue(next) }]
}

function useNow(ms = 1000) {
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms)
    return () => clearInterval(t)
  }, [ms])
  return now
}

// Says when the page is not current, and nothing while it is: pushes arriving
// on time are the normal case and need no label. It reads how long a push is
// overdue after ten seconds without one, that the page has fallen back to
// polling, or where the data stopped once the connection is gone.
// `clock={false}` leaves the time out where the line is short.
const PUSH_OVERDUE = 10
function LiveBadge({ connected, updated, clock = true }) {
  const now = useNow(1000)
  const late = Math.floor((now - updated) / 1000)
  const lagging = connected && late > PUSH_OVERDUE
  // The live stream is down but the list is still being fetched: slower, not
  // stopped, and said as such.
  const polling = !connected && window.romiSim.polling()
  if (connected && !lagging) return null
  return (
    <span className="live" data-live={polling ? "poll" : !connected ? "false" : lagging ? "lag" : "true"}>
      <span className="live-dot"></span>
      {polling ? (
        <>
          <span>{T("每 5 秒刷新")}</span>
          {clock && updated > 0 && <span className="live-clock num">· {fmt.clock(updated)}</span>}
        </>
      ) : !connected ? (
        <span className="num">{clock && updated > 0 ? T("已断开 · {time}", { time: fmt.clock(updated) }) : T("已断开")}</span>
      ) : (
        <span className="num">{T("数据延迟 {n} 秒", { n: late })}</span>
      )}
    </span>
  )
}

// Moves from the previous value to the new one; the digits are tabular so the
// width holds still while they change.
function AnimatedNumber({ value, format = (v) => String(Math.round(v)), duration = 700, className }) {
  const [shown, setShown] = useState(value)
  const from = useRef(value)
  const frame = useRef(0)
  useEffect(() => {
    if (value == null || !Number.isFinite(value) || reduceMotion()) {
      setShown(value)
      from.current = value
      return
    }
    const start = performance.now()
    const a = Number.isFinite(from.current) ? from.current : value
    cancelAnimationFrame(frame.current)
    const step = (t) => {
      const p = Math.min(1, (t - start) / duration)
      const e = 1 - Math.pow(1 - p, 3)
      const v = a + (value - a) * e
      setShown(v)
      from.current = v
      if (p < 1) frame.current = requestAnimationFrame(step)
    }
    frame.current = requestAnimationFrame(step)
    return () => cancelAnimationFrame(frame.current)
  }, [value])
  return <span className={cx("num", className)}>{shown == null || !Number.isFinite(shown) ? "—" : format(shown)}</span>
}

// A value and its unit set as one: the unit smaller and quieter, same line.
function Quantity({ value, unit, className, animate = true, parts }) {
  return (
    <span className={cx("qty", className)}>
      {animate && typeof value === "number" ? <AnimatedNumber value={value} format={parts} /> : <span className="num">{value}</span>}
      {unit && <span className="unit">{unit}</span>}
    </span>
  )
}

// Theme: stored per browser; a toggle draws the new theme outward from the
// button that asked for it where the browser can.
function useTheme() {
  const params = new URLSearchParams(location.search)
  const [theme, setTheme] = useState(
    () => params.get("theme") || localStorage.getItem("romi-prototype-theme") || (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light"),
  )
  useLayoutEffect(() => {
    document.documentElement.dataset.theme = theme
    localStorage.setItem("romi-prototype-theme", theme)
  }, [theme])
  const toggle = (event) => {
    const next = theme === "dark" ? "light" : "dark"
    if (!document.startViewTransition || reduceMotion()) return setTheme(next)
    const r = event?.currentTarget?.getBoundingClientRect()
    const x = r ? r.left + r.width / 2 : innerWidth - 40
    const y = r ? r.top + r.height / 2 : 28
    const radius = Math.hypot(Math.max(x, innerWidth - x), Math.max(y, innerHeight - y))
    document.documentElement.classList.add("theme-transition")
    const vt = document.startViewTransition(() => ReactDOM.flushSync(() => setTheme(next)))
    vt.ready.then(() => {
      document.documentElement.animate(
        { clipPath: [`circle(0px at ${x}px ${y}px)`, `circle(${radius}px at ${x}px ${y}px)`] },
        { duration: 620, easing: "cubic-bezier(.2,.7,.2,1)", pseudoElement: "::view-transition-new(root)" },
      )
    })
    vt.finished.finally(() => document.documentElement.classList.remove("theme-transition"))
  }
  return [theme, toggle]
}
// The page language, re-rendering its caller when it changes.
function useLocale() {
  const [locale, setLocale] = useState(window.romiI18n.locale)
  useEffect(() => window.romiI18n.subscribe(setLocale), [])
  return locale
}
// Names the other language in that language, the way language menus do.
function LangButton() {
  const locale = useLocale()
  const next = locale === "en" ? { code: "zh-CN", name: "中文", mark: "中" } : { code: "en", name: "English", mark: "EN" }
  return (
    <button type="button" className="btn btn-ghost btn-icon lang-button" lang={next.code} aria-label={next.name} data-tip="bottom" onClick={() => window.romiI18n.setLocale(next.code)}>
      <span className="lang-mark" aria-hidden="true">{next.mark}</span>
      <span className="tip" aria-hidden="true">{next.name}</span>
    </button>
  )
}
function ThemeButton({ theme, onToggle }) {
  return <IconButton label={theme === "dark" ? T("切换浅色主题") : T("切换深色主题")} icon={theme === "dark" ? "sun" : "moon"} onClick={onToggle} />
}

// Page transitions share elements by name where the browser can.
function transition(update) {
  if (!document.startViewTransition || reduceMotion()) return update()
  document.startViewTransition(() => ReactDOM.flushSync(update))
}

// Hash routes: "#/node/3" → ["node", "3"].
function useRoute(fallback) {
  const read = () => (location.hash.replace(/^#\/?/, "") || fallback).split("/")
  const [route, setRoute] = useState(read)
  useEffect(() => {
    const sync = () => setRoute(read())
    addEventListener("hashchange", sync)
    return () => removeEventListener("hashchange", sync)
  }, [])
  const go = (path, { animate = true } = {}) => {
    const apply = () => {
      if (location.hash !== `#/${path}`) history.pushState(null, "", `#/${path}`)
      setRoute(path.split("/"))
      scrollTo({ top: 0 })
    }
    animate ? transition(apply) : apply()
  }
  return [route, go]
}

// The fleet's overall tone, for the brand mark and the tab icon. With no list
// yet, or none arriving, the fleet's health is not known.
function fleetTone(nodes, connected = true) {
  if (!nodes || !connected) return "idle"
  const statuses = nodes.map((n) => fmt.connection(n))
  if (statuses.includes("offline")) return "bad"
  const hot = nodes.some((n) => n.online && n.metrics && (n.metrics.cpu >= 85 || fmt.percent(n.metrics.mem_used, n.metrics.mem_total) >= 85 || fmt.percent(n.metrics.disk_used, n.metrics.disk_total) >= 85))
  if (statuses.includes("reconnecting") || hot) return "warn"
  return "ok"
}
// Draws the favicon: the mark in white on a violet tile, the probe in the
// fleet's tone once something needs attention: on a white disc so it holds at
// 16px, and an open ring while the tone is not known.
function useFavicon(tone) {
  useEffect(() => {
    const probe = { warn: "#f5b83d", bad: "#ff6369" }
    const c = document.createElement("canvas")
    c.width = c.height = 64
    const g = c.getContext("2d")
    g.fillStyle = "#5a44ee"
    g.beginPath(); g.roundRect(0, 0, 64, 64, 16); g.fill()
    // The 24-unit mark, drawn at 2.1× about the tile's centre.
    g.setTransform(2.1, 0, 0, 2.1, 32 - 12 * 2.1, 32 - 12 * 2.1)
    g.strokeStyle = "#ffffff"
    g.lineWidth = 3.4
    g.lineCap = "round"
    g.beginPath(); g.moveTo(5.5, 20); g.lineTo(5.5, 12); g.arc(12.5, 12, 7, Math.PI, Math.PI * 1.5); g.stroke()
    g.fillStyle = "#ffffff"
    if (tone === "idle") {
      g.lineWidth = 1.4
      g.beginPath(); g.arc(18.3, 5, 2.8, 0, Math.PI * 2); g.stroke()
    } else if (probe[tone]) {
      g.beginPath(); g.arc(18.3, 5, 3.6, 0, Math.PI * 2); g.fill()
      g.fillStyle = probe[tone]
      g.beginPath(); g.arc(18.3, 5, 2.6, 0, Math.PI * 2); g.fill()
    } else {
      g.beginPath(); g.arc(18.3, 5, 2.8, 0, Math.PI * 2); g.fill()
    }
    let link = document.querySelector("link[rel=icon]")
    if (!link) {
      link = document.createElement("link")
      link.rel = "icon"
      document.head.appendChild(link)
    }
    link.href = c.toDataURL()
  }, [tone])
}

function useHotkey(match, handler, deps = []) {
  useEffect(() => {
    const on = (e) => {
      const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName) || e.target.isContentEditable
      if (match(e, typing)) {
        e.preventDefault()
        handler(e)
      }
    }
    addEventListener("keydown", on)
    return () => removeEventListener("keydown", on)
  }, deps)
}

// Review scenarios selected with ?state=…; not a product setting.
const scenario = new URLSearchParams(location.search).get("state") || "ready"

Object.assign(window, {
  cx, reduceMotion, Icon, Mark, Brand, Button, IconButton, Kbd, Field, Input, PasswordInput, Textarea, Select, UnitInput, SearchField, Switch, Check,
  Segmented, Tabs, Dialog, Confirm, useAction, ActionNote, SaveRow, ArmedButton, DangerZone, copyText, useCopied, CopyButton, CopyValue, CodeBlock, StatusDot, StatusBadge, awayFor,
  DirMark, DirValue, Region, Powered,
  Meter, MeterCell, LiveBadge, Empty, Notice, useFleet, useNow, AnimatedNumber, Quantity, useTheme, ThemeButton, useLocale, LangButton, transition, useRoute,
  fleetTone, useFavicon, useHotkey, useId, scenario, useOverlay,
})
