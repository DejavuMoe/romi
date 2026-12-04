import { useRef, useState, type ReactNode } from "react"

import { T } from "../../../../shared/i18n.ts"
import { numericError, validWebhookUrl } from "../../../../shared/validate.ts"
import { api, type Node } from "@/lib/api"
import { Mark } from "../../../../web/src/components/ui/brand"
import { Button, Field, Input, PasswordInput, Switch } from "../../../../web/src/components/ui/controls"
import { Notice, toast } from "../../../../web/src/components/ui/feedback"
import { Icon } from "../../../../web/src/components/ui/icon"
import { Confirm } from "../../../../web/src/components/ui/overlay"
import { StatusBadge } from "../../../../web/src/components/ui/status"
import { dateTime } from "../../../../web/src/lib/format"
import { cx } from "../../../../web/src/lib/hooks"

import { PageLoad, SaveRow, SectionCard, useSettings, type Settings } from "./common"

const PLACEHOLDERS = ["title", "message", "node", "event", "site", "time"] as const

// The sample alert: last seen at 20:13 local time, sent three minutes later.
const SAMPLE_SEEN = new Date(2026, 8, 15, 20, 13).getTime()

function sampleNote() {
  const node = T("香港 · 甲商家")
  return {
    event: "offline",
    node,
    title: T("🔴 {node} 离线", { node }),
    message: T("最后上报 {time}", { time: dateTime(SAMPLE_SEEN) }),
    time: dateTime(SAMPLE_SEEN + 180000),
  }
}

function fillTemplate(template: string, site: string, json: boolean) {
  const values = { ...sampleNote(), site }
  return template.replace(/\{\{(event|node|title|message|site|time)\}\}/g, (_, key: keyof typeof values) =>
    json ? JSON.stringify(values[key]).slice(1, -1) : values[key],
  )
}

function TemplateEditor({ value, onChange, json, site, label, hint }: {
  value: string
  onChange: (next: string) => void
  json: boolean
  site: string
  label: string
  hint: string
}) {
  const ref = useRef<HTMLTextAreaElement>(null)
  let preview = ""
  let invalid = false
  if (value.trim()) {
    preview = fillTemplate(value, site, json)
    if (json) {
      try {
        preview = JSON.stringify(JSON.parse(preview), null, 2)
      } catch {
        invalid = true
      }
    }
  }
  const insert = (key: string) => {
    const element = ref.current
    const token = `{{${key}}}`
    const start = element ? element.selectionStart : value.length
    const end = element ? element.selectionEnd : value.length
    onChange(value.slice(0, start) + token + value.slice(end))
    requestAnimationFrame(() => {
      element?.focus()
      element?.setSelectionRange(start + token.length, start + token.length)
    })
  }
  return (
    <div className="template">
      <Field
        label={label}
        hint={hint}
        error={invalid ? T('代入后不是合法 JSON，保存会被拒绝。占位符要写在引号里，例如 "text": "{{title}}"') : ""}
      >
        <textarea
          ref={ref}
          className="input textarea"
          rows={json ? 5 : 3}
          value={value}
          onChange={event => onChange(event.target.value)}
        />
      </Field>
      <div className="placeholder-row" aria-label={T("插入占位符")} role="group">
        {PLACEHOLDERS.map(key => (
          <button key={key} type="button" className="placeholder" onClick={() => insert(key)}>
            {`{{${key}}}`}
          </button>
        ))}
      </div>
      <div className="template-preview">
        <p className="field-label">{T("预览（以一条离线通知为例）")}</p>
        {!value.trim() ? (
          <p className="muted small">{T("留空保存即恢复默认模板")}</p>
        ) : json ? (
          <pre className={cx("json-preview", invalid && "is-invalid")}>
            {invalid ? fillTemplate(value, site, true) : preview}
          </pre>
        ) : (
          <div className="tg-preview">
            <span className="tg-avatar" aria-hidden="true"><Mark size={18} /></span>
            <div className="tg-bubble">
              <p className="tg-sender">{site}</p>
              <p className="tg-text">{preview}</p>
              <span className="tg-time num">20:16</span>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

function ChannelCard({ name, icon, configured, dirty, invalid, saving, testing, testReason, onSave, onDiscard, onTest, children }: {
  name: string
  icon: "send" | "webhook"
  configured: boolean
  dirty: boolean
  invalid: boolean
  saving: boolean
  testing: boolean
  testReason: string
  onSave: () => void
  onDiscard: () => void
  onTest: () => void
  children: ReactNode
}) {
  return (
    <SectionCard
      id={`ch-${name}`}
      title={name}
      icon={icon}
      className="channel"
      aside={(
        <span className="tag" data-tone={configured ? "ok" : undefined}>
          {configured ? <><Icon name="check" size={12} />{T("已配置")}</> : T("未配置")}
        </span>
      )}
    >
      <form className="inspector-form" onSubmit={event => { event.preventDefault(); onSave() }} noValidate>
        {children}
        <SaveRow dirty={dirty} busy={saving} invalid={invalid} note={testReason} onDiscard={onDiscard}>
          <Button icon="send" disabled={!configured || dirty || testing || saving} busy={testing} onClick={onTest}>
            {testing ? T("发送中…") : T("测试")}
          </Button>
        </SaveRow>
      </form>
    </SectionCard>
  )
}

function OfflineNodes({ nodes, refresh }: { nodes: Node[]; refresh: () => void }) {
  // A switch answers the press: it shows what was asked for while the request
  // is out, and goes back if the hub refuses. An entry is dropped once the
  // node list agrees with it, so the switch never flickers to the old value
  // between the answer and the list that carries it.
  const [asked, setAsked] = useState<Record<number, boolean>>({})
  const [sending, setSending] = useState<Record<number, boolean>>({})
  const on = (node: Node) => asked[node.id] ?? !!node.notify
  // Adjusted while rendering the list that settles them, not in an effect
  // after it: the switch never paints one frame from an entry already answered.
  const [listed, setListed] = useState(nodes)
  if (listed !== nodes) {
    setListed(nodes)
    const kept = Object.entries(asked).filter(([id, value]) => nodes.some(node => node.id === Number(id) && !!node.notify !== value))
    if (kept.length !== Object.keys(asked).length) setAsked(Object.fromEntries(kept))
  }
  const busy = Object.keys(sending).length > 0
  const enabled = nodes.filter(on).length

  async function apply(targets: Node[], next: boolean, toastName?: string) {
    const changed = targets.filter(node => on(node) !== next && !sending[node.id])
    if (!changed.length) return
    const mark = Object.fromEntries(changed.map(node => [node.id, next]))
    const without = (old: Record<number, boolean>, ids: number[]) => Object.fromEntries(Object.entries(old).filter(([id]) => !ids.includes(Number(id))))
    setAsked(old => ({ ...old, ...mark }))
    setSending(old => ({ ...old, ...mark }))
    const results = await Promise.allSettled(
      changed.map(node => api(`/nodes/${node.id}`, { method: "PUT", body: JSON.stringify({ notify: next }) })),
    )
    const refused = changed.filter((_, i) => results[i].status === "rejected")
    const failure = results.find((r): r is PromiseRejectedResult => r.status === "rejected")
    // Only the ones the hub refused go back; the rest were changed.
    setAsked(old => without(old, refused.map(node => node.id)))
    setSending(old => without(old, changed.map(node => node.id)))
    if (failure) toast(T((failure.reason as Error).message), "bad")
    else if (toastName) {
      toast(next
        ? T("已开启「{name}」离线通知", { name: toastName })
        : T("已关闭「{name}」离线通知", { name: toastName }))
    }
    refresh()
  }

  return (
    <SectionCard
      id="offline-alerts"
      title={T("离线通知")}
      icon="wifi-off"
      aside={(
        <div className="offline-actions">
          <span className="muted small num">{enabled} / {nodes.length}</span>
          <Button size="sm" disabled={busy || nodes.every(on)} onClick={() => void apply(nodes, true)}>{T("全部打开")}</Button>
          <Button size="sm" disabled={busy || !nodes.some(on)} onClick={() => void apply(nodes, false)}>{T("全部关闭")}</Button>
        </div>
      )}
    >
      <div className="switch-list">
        {nodes.map(node => (
          <Switch
            key={node.id}
            checked={on(node)}
            onChange={next => void apply([node], next, node.name)}
            label={node.name}
            detail={<StatusBadge node={node} compact />}
            disabled={node.id in sending}
          />
        ))}
      </div>
    </SectionCard>
  )
}

function NotifyContent({ settings, set, discard, save, dirty, error, nodes, refresh }: {
  settings: Settings
  set: (key: string, value: string) => void
  discard: (keys: string[]) => void
  save: (patch: Record<string, string>, options?: { success?: string }) => Promise<Error | null>
  dirty: (keys: string[]) => boolean
  error: string
  nodes: Node[]
  refresh: () => void
}) {
  const [busy, setBusy] = useState<Set<string>>(() => new Set())
  const isBusy = (key: string) => busy.has(key)
  const markBusy = (key: string, active: boolean) => {
    setBusy(old => {
      const next = new Set(old)
      if (active) next.add(key)
      else next.delete(key)
      return next
    })
  }
  const text = (key: string) => String(settings[key] ?? "")
  const site = text("site_name") || "romi"
  const tgSet = !!settings.notify_telegram_token_set
  const [clearing, setClearing] = useState(false)
  const tgConfigured = tgSet && text("notify_telegram_chat") !== ""
  const whConfigured = !!settings.notify_webhook_url_set
  const token = text("notify_telegram_token")
  const chat = text("notify_telegram_chat")
  const url = text("notify_webhook_url")
  const tokenError = token && !/^\d+:[A-Za-z0-9_-]+$/.test(token) ? T("Bot Token 格式应为 123456:ABC-DEF") : ""
  const chatError = chat && !/^(-?\d+|@[A-Za-z0-9_]+)$/.test(chat) ? T("请填写数字 ID 或 @频道名") : ""
  const urlError = url && !validWebhookUrl(url) ? T("URL 须以 http:// 或 https:// 开头") : ""
  const ruleErrors = {
    grace: numericError(text("notify_grace"), { min: 1, max: 30, required: true }),
    traffic: numericError(text("notify_traffic"), { min: 0, max: 100, required: true }),
    expiry: numericError(text("notify_expiry"), { min: 0, max: 365, required: true }),
  }
  const tgKeys = ["notify_telegram_token", "notify_telegram_chat", "notify_telegram_text"]
  const whKeys = ["notify_webhook_url", "notify_webhook_headers", "notify_webhook_body"]
  const ruleKeys = ["notify_grace", "notify_traffic", "notify_expiry", "notify_login"]
  const rulesInvalid = Object.values(ruleErrors).some(Boolean)

  async function saveChannel(key: string, patch: Record<string, string>, success: string) {
    markBusy(key, true)
    try {
      await save(patch, { success })
    } finally {
      markBusy(key, false)
    }
  }

  async function test(channel: "telegram" | "webhook") {
    markBusy(`test-${channel}`, true)
    try {
      const { sent } = await api<{ sent: string[] }>(`/notify/test?channel=${channel}`, { method: "POST" })
      toast(T("测试通知已发送：{label}", { label: sent.join("、") }))
    } catch (e) {
      toast(T((e as Error).message), "bad")
    } finally {
      markBusy(`test-${channel}`, false)
    }
  }

  const saveTelegram = () => {
    if (tokenError || chatError) return
    void saveChannel("tg", {
      notify_telegram_chat: chat,
      notify_telegram_text: text("notify_telegram_text"),
      ...(token ? { notify_telegram_token: token } : {}),
    }, T("Telegram 已保存"))
  }
  const saveWebhook = () => {
    if (urlError) return
    void saveChannel("wh", {
      notify_webhook_body: text("notify_webhook_body"),
      ...(url ? { notify_webhook_url: url } : {}),
      ...(text("notify_webhook_headers") ? { notify_webhook_headers: text("notify_webhook_headers") } : {}),
    }, T("Webhook 已保存"))
  }

  return (
    <div className="notify-layout">
      {error && <Notice tone="bad">{T(error)}</Notice>}
      <ChannelCard
        name="Telegram"
        icon="send"
        configured={tgConfigured}
        dirty={dirty(tgKeys)}
        invalid={!!(tokenError || chatError)}
        onDiscard={() => discard(tgKeys)}
        saving={isBusy("tg")}
        testing={isBusy("test-telegram")}
        testReason={tgConfigured ? T("使用已保存的配置测试") : T("先保存渠道配置")}
        onSave={saveTelegram}
        onTest={() => void test("telegram")}
      >
        <div className="form-grid">
          <Field label="Bot Token" hint={tgSet ? T("已设置，留空不变") : T("从 @BotFather 获取")} error={tokenError}>
            <PasswordInput
              autoComplete="off"
              value={token}
              placeholder={tgSet ? "••••••••" : "123456:ABC-DEF…"}
              onChange={event => set("notify_telegram_token", event.target.value)}
            />
          </Field>
          <Field label="Chat ID" hint={T("数字 ID，群组是负数；公开频道可填 @频道名")} error={chatError}>
            <Input className="mono" value={chat} placeholder="-1001234567890" onChange={event => set("notify_telegram_chat", event.target.value)} />
          </Field>
        </div>
        {tgSet && (
          <button type="button" className="link-button danger-link" onClick={() => setClearing(true)}>
            <Icon name="x" size={14} />{T("清除已保存的 Bot Token")}
          </button>
        )}
        {clearing && (
          <Confirm
            title={T("清除已保存的 Bot Token？")}
            detail={T("清除后 Telegram 通知立即停止，重新填写 Token 才能恢复。")}
            confirmLabel={T("清除")}
            onClose={() => setClearing(false)}
            onConfirm={() => { setClearing(false); void saveChannel("tg", { notify_telegram_token: "" }, T("已清除 Bot Token")) }}
          />
        )}
        <TemplateEditor label={T("消息模板")} hint={T("纯文本，可插入下方占位符")} value={text("notify_telegram_text")} onChange={value => set("notify_telegram_text", value)} site={site} json={false} />
      </ChannelCard>

      <ChannelCard
        name="Webhook"
        icon="webhook"
        configured={whConfigured}
        dirty={dirty(whKeys)}
        invalid={!!urlError}
        onDiscard={() => discard(whKeys)}
        saving={isBusy("wh")}
        testing={isBusy("test-webhook")}
        testReason={whConfigured ? T("使用已保存的配置测试") : T("先保存渠道配置")}
        onSave={saveWebhook}
        onTest={() => void test("webhook")}
      >
        <Field label="URL" hint={whConfigured ? T("已设置，留空不变") : T("以 POST 发送，Content-Type 为 application/json")} error={urlError}>
          <Input className="mono" value={url} placeholder={whConfigured ? "••••••••" : "https://…"} onChange={event => set("notify_webhook_url", event.target.value)} />
        </Field>
        <Field label={T("请求头")} hint={settings.notify_webhook_headers_set ? T("已设置，留空不变") : T("可选，一行一个")} optional>
          <textarea
            className="input textarea"
            rows={2}
            value={text("notify_webhook_headers")}
            placeholder={settings.notify_webhook_headers_set ? "••••••••" : "Authorization: Bearer xxx"}
            onChange={event => set("notify_webhook_headers", event.target.value)}
          />
        </Field>
        <TemplateEditor label={T("请求体")} hint={T("JSON，占位符须写在引号内")} value={text("notify_webhook_body")} onChange={value => set("notify_webhook_body", value)} site={site} json />
        {settings.notify_webhook_headers_set && (
          <button type="button" className="link-button danger-link" onClick={() => void saveChannel("wh", { notify_webhook_headers: "" }, T("已保存"))}>
            {T("清除请求头")}
          </button>
        )}
        {whConfigured && (
          <button type="button" className="link-button danger-link" onClick={() => void saveChannel("wh", { notify_webhook_url: "", notify_webhook_headers: "" }, T("已保存"))}>
            {T("清除 Webhook")}
          </button>
        )}
      </ChannelCard>

      <SectionCard id="rules" title={T("提醒规则")} icon="bell">
        <form
          className="inspector-form"
          noValidate
          onSubmit={event => {
            event.preventDefault()
            if (rulesInvalid) return
            void saveChannel("rules", {
              notify_grace: text("notify_grace"),
              notify_traffic: text("notify_traffic"),
              notify_expiry: text("notify_expiry"),
              notify_login: settings.notify_login === "off" ? "off" : "on",
            }, T("已保存"))
          }}
        >
          <Field label={T("离线宽限期（分钟）")} hint={T("断开超过这么久才算离线，1–30")} error={ruleErrors.grace}>
            <Input inputMode="numeric" value={text("notify_grace")} onChange={event => set("notify_grace", event.target.value)} />
          </Field>
          <Field label={T("流量提醒（%）")} hint={T("本期用量达到该比例和 100% 时各提醒一次，0 关闭")} error={ruleErrors.traffic}>
            <Input inputMode="numeric" value={text("notify_traffic")} onChange={event => set("notify_traffic", event.target.value)} />
          </Field>
          <Field label={T("到期提醒（天）")} hint={T("每天 9 点汇总这么多天内到期的节点，自动续期时也提醒，0 关闭")} error={ruleErrors.expiry}>
            <Input inputMode="numeric" value={text("notify_expiry")} onChange={event => set("notify_expiry", event.target.value)} />
          </Field>
          <Switch checked={settings.notify_login !== "off"} onChange={next => set("notify_login", next ? "on" : "off")} label={T("登录后台时提醒")} />
          <SaveRow dirty={dirty(ruleKeys)} busy={isBusy("rules")} invalid={rulesInvalid} onDiscard={() => discard(ruleKeys)} />
        </form>
      </SectionCard>

      <OfflineNodes nodes={nodes} refresh={refresh} />
    </div>
  )
}

export function Notify({ nodes, refresh }: { nodes: Node[]; refresh: () => void }) {
  const { s, set, discard, save, dirty, error, retry } = useSettings()
  const state = !s ? (error ? "error" : "loading") : "ready"
  return (
    <PageLoad state={state} section="notify" onRetry={retry} detail={T(error)}>
      {s && <NotifyContent settings={s} set={set} discard={discard} save={save} dirty={dirty} error={error} nodes={nodes} refresh={refresh} />}
    </PageLoad>
  )
}
