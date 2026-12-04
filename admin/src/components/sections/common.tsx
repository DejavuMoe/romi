import { useEffect, useId, useState, type ReactNode } from "react"

import { api, ApiError, saveSettings } from "@/lib/api"
import { intl, T } from "../../../../shared/i18n.ts"
import { Button } from "../../../../web/src/components/ui/controls"
import { Empty, Skeleton, toast } from "../../../../web/src/components/ui/feedback"
import { Icon, type IconName } from "../../../../web/src/components/ui/icon"
import { cx } from "../../../../web/src/lib/hooks"

export function SectionCard({ id, title, icon, aside, className, children }: {
  id?: string
  title?: ReactNode
  icon?: IconName
  aside?: ReactNode
  className?: string
  children: ReactNode
}) {
  const own = useId()
  const titleId = id ?? own
  return (
    <section className={cx("card", className)} aria-labelledby={title ? titleId : undefined}>
      {(title || aside) && (
        <div className="card-head">
          {title && <h2 id={titleId} className="card-title">{icon && <Icon name={icon} size={16} />}{title}</h2>}
          {aside}
        </div>
      )}
      {children}
    </section>
  )
}

// What each section says while it loads and when it cannot, named as the
// navigation names it, and the cards its layout will hold: a height, or a
// negative one for a card that spans the row.
const SECTIONS = {
  probes: { loading: () => T("正在加载监测"), failed: () => T("暂时无法加载监测"), layout: "probe-grid", cards: [156, 156, 156, 156] },
  notify: { loading: () => T("正在加载通知"), failed: () => T("暂时无法加载通知"), layout: "notify-layout", cards: [560, 560, 420, 420] },
  data: { loading: () => T("正在加载数据"), failed: () => T("暂时无法加载数据"), layout: "data-layout", cards: [260, 260, 300, 300] },
  security: { loading: () => T("正在加载安全"), failed: () => T("暂时无法加载安全"), layout: "security-layout", cards: [400, 400] },
  settings: { loading: () => T("正在加载设置"), failed: () => T("暂时无法加载设置"), layout: "settings-layout", cards: [-260, 320, 320] },
}

/** The loading and error frame of a section page. */
export function PageLoad({ state, section, onRetry, detail, children }: {
  state: "loading" | "error" | "ready"
  section: keyof typeof SECTIONS
  onRetry: () => void
  detail?: ReactNode
  children: ReactNode
}) {
  const s = SECTIONS[section]
  if (state === "loading") return (
    <div className={s.layout} role="status" aria-label={s.loading()}>
      {s.cards.map((height, index) => (
        <Skeleton key={index} className={height < 0 ? "card-wide" : undefined} style={{ height: Math.abs(height) }} />
      ))}
    </div>
  )
  if (state === "error") return (
    <Empty error title={s.failed()} detail={detail || T("请求失败，未改变任何数据。")} action={T("重试")} onAction={onRetry} />
  )
  return children
}

/**
 * The one save row: what is pending, then discard and save at the card's
 * bottom right. Save waits for a change; `children` are the card's other
 * actions, placed before the pair.
 */
export function SaveRow({ dirty, busy, invalid, note, dirtyNote, onDiscard, children }: {
  dirty: boolean
  busy?: boolean
  invalid?: boolean
  note?: ReactNode
  dirtyNote?: ReactNode
  onDiscard: () => void
  children?: ReactNode
}) {
  return (
    <div className="inspector-actions">
      <span className="dirty-note">{dirty ? dirtyNote || T("有未保存的修改") : note}</span>
      {children}
      <Button disabled={!dirty || busy} onClick={onDiscard}>{T("放弃")}</Button>
      <Button kind="primary" type="submit" busy={busy} disabled={!dirty || invalid}>{T("保存")}</Button>
    </div>
  )
}

/** A whole number grouped the way the page's language groups it. */
export const groupedNumber = (n: number) => new Intl.NumberFormat(intl()).format(n)

export type Settings = Record<string, string | boolean>
export function useSettings() {
  const [saved, setSaved] = useState<Settings>({})
  const [s, setS] = useState<Settings | null>(null)
  const [error, setError] = useState("")
  const [reload, setReload] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    api<Settings>("/settings", { signal: controller.signal })
      .then((next) => { if (!controller.signal.aborted) { setS(next); setSaved(next) } })
      .catch((e: Error) => { if (!controller.signal.aborted) setError(e.message || "网络错误") })
    return () => controller.abort()
  }, [reload])
  return {
    s,
    dirty: (keys: string[]) => keys.some(k => (s?.[k] ?? "") !== (saved[k] ?? "")),
    error,
    retry: () => { setError(""); setReload((n) => n + 1) },
    set: (k: string, v: string) => setS((old) => ({ ...(old ?? {}), [k]: v })),
    // Puts these keys back to what the hub last sent; every other key, another
    // card's unsaved input included, stays as typed.
    discard: (keys: string[]) => setS((old) => {
      const next = { ...(old ?? {}) }
      for (const key of keys) {
        if (key in saved) next[key] = saved[key]
        else delete next[key]
      }
      return next
    }),
    // `null` when the save landed, otherwise the refusal. The errors are
    // reported here, so callers need not, but a caller that discards what it
    // just sent -- the password fields -- has to tell a rejection from a
    // success, and one that attributes a refusal to a particular field needs
    // its status.
    save: async (patch: Record<string, string>, options: { success?: string; quietStatus?: number } = {}): Promise<Error | null> => {
      setError("")
      try {
        const { fresh, stale } = await saveSettings<Settings>(patch, () => toast(options.success ?? T("已保存")))
        if (!fresh) {
          // The save landed and only the read after it failed. What was sent is
          // what is saved, so the form is no longer pending; the failed read is
          // a load error, not a refusal of the save.
          setSaved((old) => ({ ...old, ...patch }))
          setError(stale?.message || "网络错误")
          return null
        }
        // Only the saved keys and the `*_set` flags are taken from the hub: a
        // credential comes back as a flag, so the typed value must not linger,
        // while another card's unsaved edits on the same page must survive.
        setSaved(fresh)
        setS((old) => {
          const next = { ...old }
          for (const key of Object.keys(patch)) next[key] = fresh[key]
          for (const [key, value] of Object.entries(fresh)) if (key.endsWith("_set")) next[key] = value
          return next
        })
        return null
      } catch (e) {
        const error = e as Error
        // A refusal that belongs on one field (the current password) must not
        // also become a page-level error or a toast: S-2 says that field is the
        // only place it appears.
        const quiet = options.quietStatus !== undefined && e instanceof ApiError && e.status === options.quietStatus
        if (!quiet) {
          setError(error.message)
          toast(T(error.message), "bad")
        }
        return error
      }
    },
  }
}
