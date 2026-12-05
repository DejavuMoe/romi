import {
  Children, cloneElement, forwardRef, isValidElement, useEffect, useId, useLayoutEffect, useRef, useState,
  type AriaAttributes, type ButtonHTMLAttributes, type CSSProperties, type InputHTMLAttributes, type KeyboardEvent,
  type ReactElement, type ReactNode,
} from "react"

import { T } from "../../../../shared/i18n.ts"
import type { Connection } from "../../../../shared/nodes.ts"
import { cx } from "../../lib/hooks"
import { Icon, type IconName } from "./icon"
import { StatusDot } from "./status"

type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  kind?: "primary" | "secondary" | "ghost" | "danger" | "danger-ghost"
  size?: "sm"
  icon?: IconName
  iconAfter?: IconName
  busy?: boolean
}

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { kind = "secondary", size, icon, iconAfter, busy, className, children, type = "button", disabled, ...rest },
  ref,
) {
  return (
    <button
      ref={ref}
      type={type}
      className={cx("btn", `btn-${kind}`, size && `btn-${size}`, busy && "is-busy", className)}
      aria-busy={busy || undefined}
      {...rest}
      disabled={disabled || busy}
    >
      {busy ? <Icon name="loader-circle" className="spin" /> : icon && <Icon name={icon} />}
      {children && <span className="btn-label">{children}</span>}
      {iconAfter && <Icon name={iconAfter} />}
    </button>
  )
})

type IconButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  label: string
  icon: IconName
  kind?: "ghost" | "secondary" | "primary" | "danger-ghost"
  tip?: "bottom" | "left" | "top"
}

/** An icon-only control. Its accessible name is also the tooltip it shows. */
export const IconButton = forwardRef<HTMLButtonElement, IconButtonProps>(function IconButton(
  { label, icon, kind = "ghost", className, tip = "bottom", ...rest },
  ref,
) {
  return (
    <button ref={ref} type="button" className={cx("btn", `btn-${kind}`, "btn-icon", className)} aria-label={label} data-tip={tip} {...rest}>
      <Icon name={icon} />
      <span className="tip" aria-hidden="true">{label}</span>
    </button>
  )
})

export function Kbd({ children }: { children: ReactNode }) {
  return <kbd className="kbd">{children}</kbd>
}

/**
 * Label above, one message line below that holds the hint or, in its place, the
 * error, so a refusal never moves the controls around it. A field that can
 * report an error -- one given an `error` prop, even an empty one -- keeps that
 * line while it has nothing to say, so a message that appears never pushes the
 * controls below.
 */
export function Field(props: {
  label: ReactNode
  hint?: ReactNode
  error?: ReactNode
  children: ReactElement<{ id?: string; "aria-describedby"?: string; "aria-invalid"?: boolean }>
  className?: string
  optional?: boolean
  inline?: boolean
}) {
  const { label, hint, error, children, className, optional, inline } = props
  const reserve = hint || error || "error" in props
  const id = useId()
  const child = Children.only(children)
  const control = child.props.id || `${id}-control`
  const messageId = `${id}-message`
  const enhanced = isValidElement(child)
    ? cloneElement(child, { id: control, "aria-describedby": hint || error ? messageId : undefined, "aria-invalid": error ? true : undefined })
    : child
  return (
    <div className={cx("field", error && "has-error", inline && "field-inline", className)}>
      <label className="field-label" htmlFor={control}>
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

type InputProps = Omit<InputHTMLAttributes<HTMLInputElement>, "prefix"> & { prefix?: ReactNode; suffix?: ReactNode }

export const Input = forwardRef<HTMLInputElement, InputProps>(function Input({ className, prefix, suffix, ...rest }, ref) {
  if (!prefix && !suffix) return <input ref={ref} className={cx("input", className)} {...rest} />
  return (
    <span className={cx("input-group", className)}>
      {prefix && <span className="input-affix">{prefix}</span>}
      <input ref={ref} className="input" {...rest} />
      {suffix && <span className="input-affix">{suffix}</span>}
    </span>
  )
})

export function PasswordInput(props: InputHTMLAttributes<HTMLInputElement>) {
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

type SelectOption = { value: string; label: ReactNode }

export type SelectProps = AriaAttributes & {
  className?: string
  /** `<option>` elements; one without a `value` takes its text. */
  children: ReactNode
  value?: string | number
  defaultValue?: string | number
  /** Shaped like a native select's event, so a handler reads `event.target.value`. */
  onChange?: (event: { target: { value: string } }) => void
  disabled?: boolean
  id?: string
}

/**
 * One choice from a short list. A button shows the value and opens a listbox in
 * the top layer, so the list is drawn by the interface on every engine and is
 * never clipped by a scrolling sheet.
 */
export function Select({ className, children, value, defaultValue, onChange, disabled, id, ...aria }: SelectProps) {
  const options: SelectOption[] = Children.toArray(children).flatMap((o) =>
    isValidElement<{ value?: string | number; children?: ReactNode }>(o)
      ? [{ value: String(o.props.value ?? o.props.children), label: o.props.children }]
      : [])
  const own = useId()
  const listId = `${id || own}-list`
  const [inner, setInner] = useState(defaultValue ?? options[0]?.value)
  const current = String(value ?? inner)
  const chosen = Math.max(0, options.findIndex((o) => o.value === current))
  const [open, setOpen] = useState(false)
  const [active, setActive] = useState(chosen)
  const button = useRef<HTMLButtonElement>(null)
  const list = useRef<HTMLUListElement>(null)
  const typed = useRef({ text: "", at: 0 })
  const show = () => {
    if (disabled) return
    setActive(chosen)
    setOpen(true)
  }
  const choose = (i: number) => {
    setOpen(false)
    if (!options[i] || options[i].value === current) return
    setInner(options[i].value)
    onChange?.({ target: { value: options[i].value } })
  }
  useLayoutEffect(() => {
    const el = list.current
    const trigger = button.current
    if (!open || !el || !trigger) return
    // The list stays beside its button while the page or a sheet scrolls under it.
    const place = () => {
      const r = trigger.getBoundingClientRect()
      el.style.minWidth = `${r.width}px`
      const h = el.offsetHeight
      const below = innerHeight - r.bottom
      el.style.left = `${Math.max(8, Math.min(r.left, innerWidth - el.offsetWidth - 8))}px`
      el.style.top = `${below < h + 12 && r.top > below ? Math.max(8, r.top - h - 4) : r.bottom + 4}px`
    }
    el.showPopover?.()
    place()
    const close = () => setOpen(false)
    const outside = (e: Event) => {
      if (!el.contains(e.target as Node) && !trigger.contains(e.target as Node)) close()
    }
    const scrolled = (e: Event) => {
      if (!el.contains(e.target as Node)) place()
    }
    // Ahead of a dialog's own Escape, which listens on the document as the
    // event is captured: the first press closes only the list.
    const escape = (e: globalThis.KeyboardEvent) => {
      if (e.key !== "Escape") return
      e.stopPropagation()
      close()
    }
    addEventListener("keydown", escape, true)
    addEventListener("pointerdown", outside, true)
    addEventListener("resize", place)
    addEventListener("scroll", scrolled, true)
    return () => {
      removeEventListener("keydown", escape, true)
      removeEventListener("pointerdown", outside, true)
      removeEventListener("resize", place)
      removeEventListener("scroll", scrolled, true)
    }
  }, [open])
  useEffect(() => {
    // Within the list only: scrollIntoView would move the page as well.
    const el = list.current
    const item = open ? el?.querySelector<HTMLElement>(".is-active") : null
    if (!el || !item) return
    if (item.offsetTop < el.scrollTop) el.scrollTop = item.offsetTop
    else if (item.offsetTop + item.offsetHeight > el.scrollTop + el.clientHeight) el.scrollTop = item.offsetTop + item.offsetHeight - el.clientHeight
  }, [open, active])
  const key = (e: KeyboardEvent<HTMLButtonElement>) => {
    const move = (to: number) => {
      e.preventDefault()
      if (open) setActive((to + options.length) % options.length)
      else show()
    }
    if (e.key === "ArrowDown") move(active + 1)
    else if (e.key === "ArrowUp") move(active - 1)
    else if (e.key === "Home" && open) move(0)
    else if (e.key === "End" && open) move(options.length - 1)
    else if ((e.key === "Enter" || e.key === " ") && open) {
      e.preventDefault()
      choose(active)
    } else if (e.key === "Tab" && open) setOpen(false)
    else if (e.key.length === 1 && e.key !== " " && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const t = typed.current
      t.text = e.timeStamp - t.at > 600 ? e.key : t.text + e.key
      t.at = e.timeStamp
      const hit = options.findIndex((o) => String(o.label).toLowerCase().startsWith(t.text.toLowerCase()))
      if (hit < 0) return
      if (open) setActive(hit)
      else choose(hit)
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
        // The button keeps the focus while the list is open: a press on an option
        // must not move it out of a dialog's focus scope.
        <ul ref={list} id={listId} className="select-list" role="listbox" popover="manual" onMouseDown={(e) => e.preventDefault()}>
          {options.map((o, i) => (
            <li
              key={o.value}
              id={`${listId}-${i}`}
              role="option"
              aria-selected={i === chosen}
              className={cx("select-option", i === active && "is-active")}
              onPointerMove={() => setActive(i)}
              onClick={() => {
                choose(i)
                button.current?.focus()
              }}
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

type UnitInputProps = Omit<InputHTMLAttributes<HTMLInputElement>, "className"> & {
  unit: string
  /** Each a value, or a value and the text shown for it. */
  units: (string | [value: string, shown: ReactNode])[]
  unitLabel: string
  onUnit: (unit: string) => void
}

/** A figure with the unit it is counted in, chosen in the same frame. */
export function UnitInput({ unit, units, unitLabel, onUnit, ...rest }: UnitInputProps) {
  return (
    <span className="input-group">
      <input className="input" inputMode="decimal" {...rest} />
      <Select className="select-unit" aria-label={unitLabel} value={unit} onChange={(e) => onUnit(e.target.value)}>
        {units.map((u) => {
          const [value, shown = value] = typeof u === "string" ? [u] : u
          return <option key={value} value={value}>{shown}</option>
        })}
      </Select>
    </span>
  )
}

/** A search field with its own clear button in place of the engine's. */
export function SearchField({ label, value, onChange, placeholder, className }: {
  label: string
  value: string
  onChange: (next: string) => void
  placeholder?: string
  className?: string
}) {
  const ref = useRef<HTMLInputElement>(null)
  return (
    <span className={cx("search-field", className)}>
      <Icon name="search" />
      <input ref={ref} type="search" aria-label={label} placeholder={placeholder} value={value} onChange={(e) => onChange(e.target.value)} />
      {value && (
        <button
          type="button"
          className="search-clear"
          aria-label={T("清除搜索")}
          onClick={() => {
            onChange("")
            ref.current?.focus()
          }}
        >
          <Icon name="x" size={14} />
        </button>
      )}
    </span>
  )
}

export function Switch({ checked, onChange, label, detail, disabled, id }: {
  checked: boolean
  onChange: (next: boolean) => void
  label?: ReactNode
  detail?: ReactNode
  disabled?: boolean
  id?: string
}) {
  const own = useId()
  return (
    <label className={cx("switch-row", disabled && "is-disabled")} htmlFor={id || own}>
      <button id={id || own} type="button" role="switch" aria-checked={!!checked} disabled={disabled} className="switch" onClick={() => onChange(!checked)}>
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

export function Check({ checked, onChange, children, detail, disabled, name, value, required }: {
  checked: boolean
  onChange?: (next: boolean) => void
  children: ReactNode
  detail?: ReactNode
  disabled?: boolean
  name?: string
  value?: string
  required?: boolean
}) {
  return (
    <label className={cx("check-row", disabled && "is-disabled")}>
      <input type="checkbox" checked={checked} onChange={(e) => onChange?.(e.target.checked)} disabled={disabled} name={name} value={value} required={required} />
      <span className="check-box" aria-hidden="true"><Icon name="check" size={12} /></span>
      <span className="check-text">
        <span>{children}</span>
        {detail && <span className="check-detail">{detail}</span>}
      </span>
    </label>
  )
}

export type Option<V extends string> = { value: V; label?: ReactNode; icon?: IconName; status?: Connection; count?: number }

/**
 * A single choice among a few, drawn as a joined row. `scroll` is for more
 * choices than the row may hold: each keeps the width of its words, the row
 * scrolls sideways with the chosen one brought into view, and the chosen one
 * carries its own plate instead of the shared sliding thumb, which assumes
 * equal columns that fit.
 */
export function Segmented<V extends string>({ options, value, onChange, label, size, className, scroll }: {
  options: Option<V>[]
  value: V
  onChange: (next: V) => void
  label: string
  size?: "sm"
  className?: string
  scroll?: boolean
}) {
  const refs = useRef<(HTMLButtonElement | null)[]>([])
  const row = useRef<HTMLDivElement>(null)
  const index = Math.max(0, options.findIndex((o) => o.value === value))
  // Only the row itself scrolls: scrollIntoView would move the page as well.
  useLayoutEffect(() => {
    const box = row.current, button = refs.current[index]
    if (!scroll || !box || !button || box.scrollWidth <= box.clientWidth) return
    const left = button.offsetLeft, right = left + button.offsetWidth
    if (left < box.scrollLeft) box.scrollLeft = left - 4
    else if (right > box.scrollLeft + box.clientWidth) box.scrollLeft = right - box.clientWidth + 4
  }, [scroll, index])
  const move = (to: number) => {
    const next = (to + options.length) % options.length
    onChange(options[next].value)
    refs.current[next]?.focus()
  }
  return (
    <div
      ref={row}
      className={cx("segmented", size && `segmented-${size}`, scroll && "segmented-scroll", className)}
      role="radiogroup"
      aria-label={label}
      style={{ "--count": options.length, "--index": index } as CSSProperties}
      onKeyDown={(e) => {
        if (e.key === "ArrowRight" || e.key === "ArrowDown") { e.preventDefault(); move(index + 1) }
        if (e.key === "ArrowLeft" || e.key === "ArrowUp") { e.preventDefault(); move(index - 1) }
      }}
    >
      {!scroll && <span className="segmented-thumb" aria-hidden="true"></span>}
      {options.map((o, i) => (
        <button
          key={o.value}
          ref={(el) => { refs.current[i] = el }}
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

export type Tab<V extends string> = { value: V; label: ReactNode; icon?: IconName; count?: number }

/**
 * ARIA tabs: one stop in the tab order; arrows and Home/End move and wrap. The
 * caller renders the selected panel as `${idPrefix}-panel-${value}`.
 */
export function Tabs<V extends string>({ tabs, value, onChange, label, idPrefix = "tab" }: {
  tabs: Tab<V>[]
  value: V
  onChange: (next: V) => void
  label: string
  idPrefix?: string
}) {
  const refs = useRef<Partial<Record<V, HTMLButtonElement | null>>>({})
  return (
    <div
      className="tabs"
      role="tablist"
      aria-label={label}
      onKeyDown={(e) => {
        const at = tabs.findIndex((t) => t.value === value)
        const to = e.key === "ArrowRight" ? at + 1 : e.key === "ArrowLeft" ? at - 1 : e.key === "Home" ? 0 : e.key === "End" ? tabs.length - 1 : null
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
          ref={(el) => { refs.current[t.value] = el }}
          id={`${idPrefix}-${t.value}`}
          role="tab"
          type="button"
          aria-selected={t.value === value}
          // Callers render only the selected panel; an inactive tab must not
          // point at one that is not in the document.
          aria-controls={t.value === value ? `${idPrefix}-panel-${t.value}` : undefined}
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
