import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode } from "react"

import { T } from "../../../../shared/i18n.ts"
import { numericError, validGeoLiteUrl } from "../../../../shared/validate.ts"
import { api } from "@/lib/api"
import { bytes } from "@/lib/format"
import { Button, Field, Input, Switch } from "../../../../web/src/components/ui/controls"
import { Notice } from "../../../../web/src/components/ui/feedback"

import { PageLoad, SaveRow, SectionCard, useSettings, type Settings } from "./common"

type GeoStatus = { state: string; received: number; error: string; configured: boolean }
type View = "cards" | "list"

function ViewChoice({ value, onChange }: { value: View; onChange: (next: View) => void }) {
  const refs = useRef<Record<View, HTMLButtonElement | null>>({ cards: null, list: null })
  const options: [View, ReactNode][] = [["cards", T("卡片")], ["list", T("列表")]]
  const move = (event: KeyboardEvent<HTMLDivElement>) => {
    const at = options.findIndex(([option]) => option === value)
    const step = event.key === "ArrowRight" || event.key === "ArrowDown" ? 1
      : event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1
        : 0
    if (!step) return
    event.preventDefault()
    const next = options[(at + step + options.length) % options.length][0]
    onChange(next)
    refs.current[next]?.focus()
  }
  return (
    <div className="view-choice" role="radiogroup" aria-label={T("公开页默认视图")} onKeyDown={move}>
      {options.map(([option, label]) => (
        <button
          key={option}
          ref={element => { refs.current[option] = element }}
          type="button"
          role="radio"
          aria-checked={value === option}
          tabIndex={value === option ? 0 : -1}
          className="view-option"
          onClick={() => onChange(option)}
        >
          <span className={`view-art view-art-${option}`} aria-hidden="true">
            {Array.from({ length: option === "cards" ? 6 : 4 }, (_, index) => <i key={index}></i>)}
          </span>
          <span className="view-label"><span className="view-radio" aria-hidden="true"></span>{label}</span>
        </button>
      ))}
    </div>
  )
}

function GeoCard({ initialUrl, onUrlSaved }: { initialUrl: string; onUrlSaved: (url: string) => void }) {
  const [url, setUrl] = useState(initialUrl)
  const [status, setStatus] = useState<GeoStatus | null>(null)
  const [readError, setReadError] = useState("")
  const [updateError, setUpdateError] = useState("")
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    const load = async () => {
      try {
        const next = await api<GeoStatus>("/geolite", { signal: controller.signal })
        if (controller.signal.aborted) return
        setStatus(next)
        setReadError("")
        timer = setTimeout(load, next.state === "downloading" ? 500 : 3000)
      } catch (e) {
        if (controller.signal.aborted) return
        setReadError((e as Error).message)
        timer = setTimeout(load, 3000)
      }
    }
    void load()
    return () => {
      controller.abort()
      clearTimeout(timer)
    }
  }, [])

  async function update() {
    setBusy(true)
    setUpdateError("")
    try {
      await api("/settings", { method: "PUT", body: JSON.stringify({ geolite_url: url }) })
      onUrlSaved(url)
      await api("/geolite", { method: "POST" })
      setStatus(old => ({ ...(old ?? { state: "idle", received: 0, error: "", configured: false }), state: "downloading", received: 0, error: "" }))
    } catch (e) {
      setUpdateError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  async function cancel() {
    setBusy(true)
    try {
      await api("/geolite", { method: "DELETE" })
      setStatus(old => old ? { ...old, state: "cancelled" } : old)
      setUpdateError("")
    } catch (e) {
      setUpdateError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const downloading = status?.state === "downloading"
  const failed = status?.state === "error" || !!updateError
  const urlError = url && !validGeoLiteUrl(url) ? T("请填写不含账号信息的 HTTPS 地址") : ""
  const fieldError = updateError ? T(updateError) : urlError || (status?.state === "error" ? T(status.error) : "")
  return (
    <SectionCard
      id="geo"
      title="GeoLite2 Country"
      icon="globe"
      aside={<span className="tag" data-tone={status?.configured ? "ok" : undefined}>{status?.configured ? T("已配置本地数据库") : T("未配置")}</span>}
    >
      <p className="muted">{T("使用本地数据库查询节点国家/地区。")}</p>
      {readError && <Notice tone="bad">{T(readError)}</Notice>}
      <Field label={T("HTTPS 数据库直链")} error={fieldError}>
        <Input
          className="mono"
          value={url}
          placeholder="https://example.com/GeoLite2-Country.mmdb"
          onChange={event => { setUrl(event.target.value); setUpdateError("") }}
        />
      </Field>
      {downloading && (
        <div className="progress-block" role="status">
          <span className="progress"><i data-indeterminate></i></span>
          <span className="muted small num">{T("已下载 {size}", { size: bytes(status?.received ?? 0) })}</span>
        </div>
      )}
      <div className="inspector-actions">
        <span className="dirty-note">{status?.state === "complete" ? T("更新完成") : status?.state === "cancelled" ? T("已取消") : ""}</span>
        {downloading && <Button onClick={() => void cancel()} busy={busy}>{T("取消")}</Button>}
        <Button icon={failed ? "refresh-cw" : "download"} disabled={downloading || busy || !url.trim() || !!urlError} onClick={() => void update()}>
          {failed ? T("重试") : T("下载并更新")}
        </Button>
      </div>
    </SectionCard>
  )
}

type SiteValues = { site_name: string; public_page: boolean; public_default_view: View }
type HistoryValues = { retention_days: string; online_grace_minutes: string }
type Save = (patch: Record<string, string>, options?: { success?: string }) => Promise<Error | null>

/** One card's form: what was last saved, what is typed, and the way back. */
function useForm<V extends Record<string, unknown>>(initial: () => V) {
  const [baseline, setBaseline] = useState(initial)
  const [values, setValues] = useState(baseline)
  return {
    values,
    dirty: (Object.keys(baseline) as (keyof V)[]).some(key => baseline[key] !== values[key]),
    set: <K extends keyof V>(key: K, value: V[K]) => setValues(old => ({ ...old, [key]: value })),
    reset: () => setValues(baseline),
    commit: (sent: V) => setBaseline(sent),
  }
}

// Two forms, one per card: each saves its own keys and leaves the other's
// input as typed.
function SettingsContent({ settings, save, set, error }: {
  settings: Settings
  save: Save
  set: (key: string, value: string) => void
  error: string
}) {
  const site = useForm<SiteValues>(() => ({
    site_name: String(settings.site_name || "Monitor"),
    public_page: String(settings.public_page ?? "") === "on",
    public_default_view: String(settings.public_default_view ?? "cards") === "list" ? "list" : "cards",
  }))
  const history = useForm<HistoryValues>(() => ({
    retention_days: String(settings.retention_days ?? "30"),
    online_grace_minutes: String(settings.online_grace_minutes ?? "5"),
  }))
  const [savingSite, setSavingSite] = useState(false)
  const [savingHistory, setSavingHistory] = useState(false)
  const siteError = site.values.site_name.trim() ? "" : T("请填写站点名称")
  const historyErrors = {
    retention_days: numericError(history.values.retention_days, { min: 1, max: 3650, required: true }),
    online_grace_minutes: numericError(history.values.online_grace_minutes, { min: 1, max: 60, required: true }),
  }
  const historyInvalid = Object.values(historyErrors).some(Boolean)

  async function saveSite(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (siteError || !site.dirty) return
    const sent = site.values
    setSavingSite(true)
    const failure = await save({
      site_name: sent.site_name,
      public_page: sent.public_page ? "on" : "off",
      public_default_view: sent.public_default_view,
    }, { success: T("站点设置已保存") })
    setSavingSite(false)
    if (!failure) site.commit(sent)
  }

  async function saveHistory(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (historyInvalid || !history.dirty) return
    const sent = history.values
    setSavingHistory(true)
    const failure = await save(sent, { success: T("已保存") })
    setSavingHistory(false)
    if (!failure) history.commit(sent)
  }

  return (
    <div className="settings-layout">
      {error && <Notice tone="bad">{T(error)}</Notice>}
      <SectionCard id="site" title={T("站点")} icon="globe" className="card-wide">
        <form className="inspector-form" noValidate onSubmit={event => void saveSite(event)}>
          <div className="site-grid">
            <div className="inspector-form">
              <Field label={T("站点名称")} error={site.dirty ? siteError : ""}>
                <Input value={site.values.site_name} maxLength={64} onChange={event => site.set("site_name", event.target.value)} />
              </Field>
              <Switch
                checked={site.values.public_page}
                onChange={next => site.set("public_page", next)}
                label={T("开放公开状态页")}
                detail={T("关闭后所有页面需登录")}
              />
            </div>
            <div className="field">
              <span className="field-label">{T("公开页默认视图")}</span>
              <ViewChoice value={site.values.public_default_view} onChange={next => site.set("public_default_view", next)} />
              <p className="field-message"><span>{T("访客可临时切换，不影响这里的设置。")}</span></p>
            </div>
          </div>
          <SaveRow dirty={site.dirty} busy={savingSite} invalid={!!siteError} onDiscard={site.reset} />
        </form>
      </SectionCard>
      <SectionCard id="history" title={T("历史与在线")} icon="history">
        <form className="inspector-form" noValidate onSubmit={event => void saveHistory(event)}>
          <Field label={T("分钟历史保留天数")} hint={T("1–3650；小时历史保留一年")} error={history.dirty ? historyErrors.retention_days : ""}>
            <Input inputMode="numeric" value={history.values.retention_days} onChange={event => history.set("retention_days", event.target.value)} />
          </Field>
          <Field label={T("连续在线重置阈值（分钟）")} hint={T("1–60；中断超过此时长后重新计时")} error={history.dirty ? historyErrors.online_grace_minutes : ""}>
            <Input inputMode="numeric" value={history.values.online_grace_minutes} onChange={event => history.set("online_grace_minutes", event.target.value)} />
          </Field>
          <SaveRow dirty={history.dirty} busy={savingHistory} invalid={historyInvalid} onDiscard={history.reset} />
        </form>
      </SectionCard>
      <GeoCard initialUrl={String(settings.geolite_url ?? "")} onUrlSaved={url => set("geolite_url", url)} />
    </div>
  )
}

export function SettingsTab() {
  const { s, set, save, error, retry } = useSettings()
  const state = !s ? (error ? "error" : "loading") : "ready"
  return (
    <PageLoad state={state} section="settings" onRetry={retry} detail={T(error)}>
      {s && <SettingsContent settings={s} save={save} set={set} error={error} />}
    </PageLoad>
  )
}
