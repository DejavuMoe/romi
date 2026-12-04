// The panel's other sections: probes, notifications, data, security, settings.

const later = (fn, ms = 600) => setTimeout(fn, ms)

function Card({ title, icon, aside, children, className, id }) {
  return (
    <section className={cx("card", className)} aria-labelledby={id}>
      {(title || aside) && (
        <div className="card-head">
          {title && <h2 id={id} className="card-title">{icon && <Icon name={icon} size={16} />}{title}</h2>}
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
  probes: { loading: "正在加载监测", failed: "暂时无法加载监测", layout: "probe-grid", cards: [156, 156, 156, 156] },
  notify: { loading: "正在加载通知", failed: "暂时无法加载通知", layout: "notify-layout", cards: [560, 560, 420, 420] },
  data: { loading: "正在加载数据", failed: "暂时无法加载数据", layout: "data-layout", cards: [260, 260, 300, 300] },
  security: { loading: "正在加载安全", failed: "暂时无法加载安全", layout: "security-layout", cards: [400, 400] },
  settings: { loading: "正在加载设置", failed: "暂时无法加载设置", layout: "settings-layout", cards: [-260, 320, 320] },
}

function PageLoad({ state, onRetry, section, children }) {
  const s = SECTIONS[section]
  if (state === "loading")
    return (
      <div className={s.layout} role="status" aria-label={T(s.loading)}>
        {s.cards.map((h, i) => <div key={i} className={cx("skeleton", h < 0 && "card-wide")} style={{ height: Math.abs(h) }}></div>)}
      </div>
    )
  if (state === "error") return <Empty error title={T(s.failed)} detail={T("请求失败，未改变任何数据。")} action={T("重试")} onAction={onRetry} />
  return children
}

// The one save row: what is pending, then discard and save at the card's
// bottom right. Save waits for a change; `children` are the card's other
// actions, placed before the pair.
function SaveRow({ dirty, busy, invalid, note, dirtyNote, onDiscard, children }) {
  return (
    <div className="inspector-actions">
      <span className="dirty-note">{dirty ? dirtyNote || T("有未保存的修改") : note}</span>
      {children}
      <Button disabled={!dirty || busy} onClick={onDiscard}>{T("放弃")}</Button>
      <Button kind="primary" type="submit" busy={busy} disabled={!dirty || invalid}>{T("保存")}</Button>
    </div>
  )
}

// A whole number grouped the way the page's language groups it.
const groupedNumber = (n) => new Intl.NumberFormat(window.romiI18n.intl).format(n)

// ---- probes ----------------------------------------------------------------

function NodeChips({ ids, nodes, max = 4 }) {
  const list = ids.map((id) => nodes.find((n) => n.id === id)).filter(Boolean)
  return (
    <span className="node-chips">
      {list.slice(0, max).map((n) => (
        <span key={n.id} className="node-chip">
          <StatusDot status={fmt.connection(n)} />
          <span>{n.name}</span>
        </span>
      ))}
      {list.length > max && <span className="node-chip node-chip-more">+{list.length - max}</span>}
    </span>
  )
}

function ProbeDialog({ probe, nodes, onClose, onSave }) {
  const [v, setV] = useState({ name: probe?.name || "", target: probe?.target || "", interval: String(probe?.interval || 60), nodes: probe?.nodes || nodes.filter((n) => n.online).map((n) => n.id) })
  const [tried, setTried] = useState(false)
  const [busy, setBusy] = useState(false)
  const [q, setQ] = useState("")
  const set = (k, x) => setV({ ...v, [k]: x })
  const targetOk = /^(\[[0-9a-fA-F:]+\]|[^\s:\[\]]+):(\d{1,5})$/.test(v.target) && Number(v.target.split(":").pop()) <= 65535
  const errors = {
    name: v.name.trim() ? "" : T("请填写名称"),
    target: !v.target.trim() ? T("请填写目标地址") : targetOk ? "" : T("请输入 host:port，例如 1.1.1.1:443"),
    interval: fmt.numericError(v.interval, { min: 5, max: 3600, required: true }),
  }
  const invalid = Object.values(errors).some(Boolean)
  const shown = nodes.filter((n) => n.name.toLowerCase().includes(q.toLowerCase()))
  const toggle = (id) => set("nodes", v.nodes.includes(id) ? v.nodes.filter((x) => x !== id) : [...v.nodes, id])
  // With a filter typed, the bulk actions reach only the nodes it shows and
  // leave every choice outside it as it was; their names say so.
  const narrowed = !!q.trim()
  const inScope = new Set(shown.map((n) => n.id))
  const outside = v.nodes.filter((id) => !inScope.has(id))
  const pick = (list) => set("nodes", [...outside, ...list.map((n) => n.id)])
  return (
    <Dialog
      title={probe ? T("编辑监测") : T("添加监测")}
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>{T("取消")}</Button>
          <Button kind="primary" type="submit" form="probe-form" busy={busy}>{T("保存")}</Button>
        </>
      }
    >
      <form
        id="probe-form"
        className="inspector-form"
        noValidate
        onSubmit={(e) => {
          e.preventDefault()
          setTried(true)
          if (invalid) return
          setBusy(true)
          later(() => onSave({ ...probe, name: v.name.trim(), target: v.target.trim(), interval: Number(v.interval), nodes: v.nodes }))
        }}
      >
        <div className="form-grid">
          <Field label={T("名称")} error={tried && errors.name}><Input data-autofocus value={v.name} placeholder="Cloudflare" onChange={(e) => set("name", e.target.value)} /></Field>
          <Field label={T("间隔（秒）")} hint="5–3600" error={errors.interval}><Input inputMode="numeric" value={v.interval} onChange={(e) => set("interval", e.target.value)} /></Field>
        </div>
        <Field label={T("目标地址")} hint="host:port" error={tried && errors.target}><Input className="mono" value={v.target} placeholder="1.1.1.1:443" onChange={(e) => set("target", e.target.value)} /></Field>
        <fieldset className="form-set">
          <legend>{T("执行节点")} <span className="muted num">{v.nodes.length} / {nodes.length}</span></legend>
          <div className="picker-tools">
            <SearchField label={T("筛选节点")} placeholder={T("筛选节点")} value={q} onChange={setQ} />
            <button type="button" className="link-button" onClick={() => pick(shown)}>{narrowed ? T("全选筛选结果") : T("全选")}</button>
            <button type="button" className="link-button" onClick={() => pick(shown.filter((n) => n.online))}>{T("仅在线")}</button>
            <button type="button" className="link-button" onClick={() => pick([])}>{narrowed ? T("清空筛选结果") : T("清空")}</button>
          </div>
          <div className="picker-list">
            {shown.map((n) => (
              <Check key={n.id} checked={v.nodes.includes(n.id)} onChange={() => toggle(n.id)} detail={<>{window.romiGeo.countryName(n.country) && <span>{window.romiGeo.countryName(n.country)}</span>}<StatusBadge node={n} compact /></>}>
                {n.name}
              </Check>
            ))}
          </div>
        </fieldset>
      </form>
    </Dialog>
  )
}

function ProbesPage({ probes, setProbes, nodes, state, onRetry }) {
  const [editing, setEditing] = useState(null)
  const [deleting, setDeleting] = useState(null)
  const [busy, setBusy] = useState(false)
  return (
    <PageLoad state={state} onRetry={onRetry} section="probes">
      <div className="probe-page">
        <div className="toolbar">
          <h2 className="panel-title">{T("监测任务")}<span className="count-badge num">{probes.length}</span></h2>
          <div className="toolbar-end">
            <Button kind="primary" icon="plus" onClick={() => setEditing({})}>{T("添加监测")}</Button>
          </div>
        </div>
        {!probes.length ? (
          <Empty icon="radar" title={T("还没有监测任务")} detail={T("添加目标地址并选择节点。")} action={T("添加监测")} onAction={() => setEditing({})} />
        ) : (
          <div className="probe-grid">
            {probes.map((p, i) => (
              <article key={p.id} className="card probe-card" style={{ "--i": i }} aria-labelledby={`probe-${p.id}`}>
                <div className="card-head">
                  <h3 id={`probe-${p.id}`} className="card-title"><Icon name="radar" size={16} />{p.name}</h3>
                  <div className="probe-actions">
                    <Button size="sm" icon="pencil" onClick={() => setEditing(p)} aria-label={T("编辑 {name}", { name: p.name })}>{T("编辑")}</Button>
                    <Button size="sm" icon="trash-2" onClick={() => setDeleting(p)} aria-label={T("删除 {name}", { name: p.name })}>{T("删除")}</Button>
                  </div>
                </div>
                <dl className="facts facts-2">
                  <Fact label={T("目标地址")} mono wide>{p.target}</Fact>
                  <Fact label={T("间隔")}><span className="num">{T("{n} 秒", { n: p.interval })}</span></Fact>
                  <Fact label={T("执行节点")}><span className="num">{T("{n} 个", { n: p.nodes.length })}</span></Fact>
                </dl>
                <NodeChips ids={p.nodes} nodes={nodes} />
              </article>
            ))}
          </div>
        )}
        {editing && (
          <ProbeDialog
            probe={editing.id ? editing : null}
            nodes={nodes}
            onClose={() => setEditing(null)}
            onSave={(p) => {
              setProbes(p.id ? probes.map((x) => (x.id === p.id ? p : x)) : [...probes, { ...p, id: Math.max(0, ...probes.map((x) => x.id)) + 1 }])
              setEditing(null)
              toast(T("已保存，正在下发"))
            }}
          />
        )}
        {deleting && (
          <Confirm
            title={T("删除监测「{name}」？", { name: deleting.name })}
            detail={T("该监测及其历史延迟记录一并删除，不可恢复。")}
            confirmLabel={T("删除监测")}
            busy={busy}
            onClose={() => setDeleting(null)}
            onConfirm={() => {
              setBusy(true)
              later(() => {
                setProbes(probes.filter((x) => x.id !== deleting.id))
                setDeleting(null)
                setBusy(false)
                toast(T("监测已删除"))
              })
            }}
          />
        )}
      </div>
    </PageLoad>
  )
}

// ---- notifications ------------------------------------------------------------

// The sample alert: last seen at 20:13 local time, sent three minutes later.
const SAMPLE_SEEN = new Date(2026, 8, 15, 20, 13).getTime()
const sampleNote = () => {
  const node = T("香港 · 甲商家")
  return { event: "offline", node, title: T("🔴 {node} 离线", { node }), message: T("最后上报 {time}", { time: fmt.dateTime(SAMPLE_SEEN) }), time: fmt.dateTime(SAMPLE_SEEN + 180000) }
}
const PLACEHOLDERS = ["title", "message", "node", "event", "site", "time"]
function fillTemplate(template, site, json) {
  const values = { ...sampleNote(), site }
  return template.replace(/\{\{(event|node|title|message|site|time)\}\}/g, (_, k) => (json ? JSON.stringify(values[k]).slice(1, -1) : values[k]))
}

function TemplateEditor({ value, onChange, json, site, label, hint }) {
  const ref = useRef(null)
  const insert = (key) => {
    const el = ref.current
    const token = `{{${key}}}`
    const at = el ? el.selectionStart : value.length
    const end = el ? el.selectionEnd : value.length
    onChange(value.slice(0, at) + token + value.slice(end))
    requestAnimationFrame(() => { el?.focus(); el?.setSelectionRange(at + token.length, at + token.length) })
  }
  let preview = null, invalid = false
  if (value.trim()) {
    preview = fillTemplate(value, site, json)
    if (json) {
      try { preview = JSON.stringify(JSON.parse(preview), null, 2) } catch (_) { invalid = true }
    }
  }
  return (
    <div className="template">
      <Field label={label} hint={hint} error={invalid ? T("代入后不是合法 JSON，保存会被拒绝。占位符要写在引号里，例如 \"text\": \"{{title}}\"") : ""}>
        <textarea ref={ref} className="input textarea" rows={json ? 5 : 3} value={value} onChange={(e) => onChange(e.target.value)}></textarea>
      </Field>
      <div className="placeholder-row" aria-label={T("插入占位符")} role="group">
        {PLACEHOLDERS.map((k) => (
          <button key={k} type="button" className="placeholder" onClick={() => insert(k)}>{`{{${k}}}`}</button>
        ))}
      </div>
      <div className="template-preview">
        <p className="field-label">{T("预览（以一条离线通知为例）")}</p>
        {!value.trim() ? (
          <p className="muted small">{T("留空保存即恢复默认模板")}</p>
        ) : json ? (
          <pre className={cx("json-preview", invalid && "is-invalid")}>{invalid ? fillTemplate(value, site, true) : preview}</pre>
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

function ChannelCard({ name, icon, configured, children, dirty, invalid, onSave, onDiscard, onTest, testing, saving, testReason }) {
  return (
    <Card
      id={`ch-${name}`}
      title={name}
      icon={icon}
      className="channel"
      aside={<span className="tag" data-tone={configured ? "ok" : undefined}>{configured ? <><Icon name="check" size={12} />{T("已配置")}</> : T("未配置")}</span>}
    >
      <form className="inspector-form" onSubmit={(e) => { e.preventDefault(); onSave() }} noValidate>
        {children}
        <SaveRow dirty={dirty} busy={saving} invalid={invalid} note={testReason} onDiscard={onDiscard}>
          <Button icon="send" disabled={!configured || dirty || testing} busy={testing} onClick={onTest}>{testing ? T("发送中…") : T("测试")}</Button>
        </SaveRow>
      </form>
    </Card>
  )
}

function NotifyPage({ settings, setSettings, nodes, state, onRetry }) {
  const site = settings.site_name || "Monitor"
  const tgInit = { token: "", chat: settings.notify_telegram_chat, text: settings.notify_telegram_text }
  const whInit = { url: "", headers: "", body: settings.notify_webhook_body }
  const ruleInit = { grace: settings.notify_grace, traffic: settings.notify_traffic, expiry: settings.notify_expiry, login: settings.notify_login === "on" }
  const tg = useForm(tgInit), wh = useForm(whInit), rules = useForm(ruleInit)
  const [busy, setBusy] = useState("")
  const [cleared, setCleared] = useState(false)
  const [clearing, setClearing] = useState(false)
  const tgSet = settings.notify_telegram_token_set && !cleared
  const tgConfigured = tgSet && !!settings.notify_telegram_chat
  const whConfigured = settings.notify_webhook_url_set
  const tokenError = tg.values.token && !/^\d+:[A-Za-z0-9_-]+$/.test(tg.values.token) ? T("Bot Token 格式应为 123456:ABC-DEF") : ""
  const chatError = tg.values.chat && !/^(-?\d+|@[A-Za-z0-9_]+)$/.test(tg.values.chat) ? T("请填写数字 ID 或 @频道名") : ""
  const urlError = wh.values.url && !/^https?:\/\/\S+$/.test(wh.values.url) ? T("URL 须以 http:// 或 https:// 开头") : ""
  const ruleErrors = {
    grace: fmt.numericError(rules.values.grace, { min: 1, max: 30, required: true }),
    traffic: fmt.numericError(rules.values.traffic, { min: 0, max: 100, required: true }),
    expiry: fmt.numericError(rules.values.expiry, { min: 0, max: 365, required: true }),
  }
  // Each card saves only its own keys, and clears only its own secrets:
  // whatever is typed in another card stays as it is.
  const save = (key, form, patch, text) => {
    setBusy(key)
    later(() => {
      setSettings((s) => ({ ...s, ...patch }))
      if (key === "tg") form.set("token", "")
      if (key === "wh") { form.set("url", ""); form.set("headers", "") }
      setBusy("")
      toast(text)
    })
  }
  const test = (key, label) => {
    setBusy(`test-${key}`)
    later(() => { setBusy(""); toast(T("测试通知已发送：{label}", { label })) }, 900)
  }
  return (
    <PageLoad state={state} onRetry={onRetry} section="notify">
      <div className="notify-layout">
        <ChannelCard
          name="Telegram"
          icon="send"
          configured={tgConfigured}
          dirty={tg.dirty}
          invalid={!!(tokenError || chatError)}
          onDiscard={tg.reset}
          saving={busy === "tg"}
          testing={busy === "test-tg"}
          testReason={tgConfigured ? T("使用已保存的配置测试") : T("先保存渠道配置")}
          onTest={() => test("tg", "Telegram")}
          onSave={() => !tokenError && !chatError && save("tg", tg, { notify_telegram_token_set: tgSet || !!tg.values.token, notify_telegram_chat: tg.values.chat, notify_telegram_text: tg.values.text }, T("Telegram 已保存"))}
        >
          <div className="form-grid">
            <Field label="Bot Token" hint={tgSet ? T("已设置，留空不变") : T("从 @BotFather 获取")} error={tokenError}>
              <PasswordInput autoComplete="off" value={tg.values.token} placeholder={tgSet ? "••••••••" : "123456:ABC-DEF…"} onChange={(e) => tg.set("token", e.target.value)} />
            </Field>
            <Field label="Chat ID" hint={T("数字 ID，群组是负数；公开频道可填 @频道名")} error={chatError}>
              <Input className="mono" value={tg.values.chat} placeholder="-1001234567890" onChange={(e) => tg.set("chat", e.target.value)} />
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
              onConfirm={() => { setClearing(false); setCleared(true); setSettings((s) => ({ ...s, notify_telegram_token_set: false })); toast(T("已清除 Bot Token")) }}
              onClose={() => setClearing(false)}
            />
          )}
          <TemplateEditor label={T("消息模板")} hint={T("纯文本，可插入下方占位符")} value={tg.values.text} onChange={(x) => tg.set("text", x)} site={site} />
        </ChannelCard>
        <ChannelCard
          name="Webhook"
          icon="webhook"
          configured={whConfigured}
          dirty={wh.dirty}
          invalid={!!urlError}
          onDiscard={wh.reset}
          saving={busy === "wh"}
          testing={busy === "test-wh"}
          testReason={whConfigured ? T("使用已保存的配置测试") : T("先保存渠道配置")}
          onTest={() => test("wh", "Webhook")}
          onSave={() => !urlError && save("wh", wh, { notify_webhook_url_set: whConfigured || !!wh.values.url, notify_webhook_body: wh.values.body }, T("Webhook 已保存"))}
        >
          <Field label="URL" hint={whConfigured ? T("已设置，留空不变") : T("以 POST 发送，Content-Type 为 application/json")} error={urlError}>
            <Input className="mono" value={wh.values.url} placeholder={whConfigured ? "••••••••" : "https://…"} onChange={(e) => wh.set("url", e.target.value)} />
          </Field>
          <Field label={T("请求头")} hint={T("可选，一行一个")} optional>
            <Textarea rows={2} value={wh.values.headers} placeholder="Authorization: Bearer xxx" onChange={(e) => wh.set("headers", e.target.value)} />
          </Field>
          <TemplateEditor label={T("请求体")} hint={T("JSON，占位符须写在引号内")} value={wh.values.body} onChange={(x) => wh.set("body", x)} site={site} json />
        </ChannelCard>
        <Card id="rules" title={T("提醒规则")} icon="bell">
          <form
            className="inspector-form"
            noValidate
            onSubmit={(e) => {
              e.preventDefault()
              if (Object.values(ruleErrors).some(Boolean)) return
              save("rules", rules, { notify_grace: rules.values.grace, notify_traffic: rules.values.traffic, notify_expiry: rules.values.expiry, notify_login: rules.values.login ? "on" : "off" }, T("已保存"))
            }}
          >
            <Field label={T("离线宽限期（分钟）")} hint={T("断开超过这么久才算离线，1–30")} error={ruleErrors.grace}>
              <Input inputMode="numeric" value={rules.values.grace} onChange={(e) => rules.set("grace", e.target.value)} />
            </Field>
            <Field label={T("流量提醒（%）")} hint={T("本期用量达到该比例和 100% 时各提醒一次，0 关闭")} error={ruleErrors.traffic}>
              <Input inputMode="numeric" value={rules.values.traffic} onChange={(e) => rules.set("traffic", e.target.value)} />
            </Field>
            <Field label={T("到期提醒（天）")} hint={T("每天 9 点汇总这么多天内到期的节点，自动续期时也提醒，0 关闭")} error={ruleErrors.expiry}>
              <Input inputMode="numeric" value={rules.values.expiry} onChange={(e) => rules.set("expiry", e.target.value)} />
            </Field>
            <Switch checked={rules.values.login} onChange={(x) => rules.set("login", x)} label={T("登录后台时提醒")} />
            <SaveRow dirty={rules.dirty} busy={busy === "rules"} invalid={Object.values(ruleErrors).some(Boolean)} onDiscard={rules.reset} />
          </form>
        </Card>
        <Card id="offline-alerts" title={T("离线通知")} icon="wifi-off" aside={<span className="muted small num">{nodes.filter((n) => n.notify).length} / {nodes.length}</span>}>
          <div className="switch-list">
            {nodes.map((n) => (
              <Switch
                key={n.id}
                checked={!!n.notify}
                onChange={(x) => { window.romiSim.update(n.id, { notify: x }); toast(x ? T("已开启「{name}」离线通知", { name: n.name }) : T("已关闭「{name}」离线通知", { name: n.name })) }}
                label={n.name}
                detail={<StatusBadge node={n} compact />}
              />
            ))}
          </div>
        </Card>
      </div>
    </PageLoad>
  )
}

// ---- data ---------------------------------------------------------------------

// Wrong current passwords this page has sent. Like the sign-in form, the
// prototype refuses after four; the Hub counts them toward the same lockout as
// sign-in failures and answers 429 while it holds.
let restoreFailures = 0

function RestoreDialog({ file, onClose, onDone }) {
  const [phase, setPhase] = useState("confirm")
  const [sent, setSent] = useState(0)
  const [kept, setKept] = useState(false)
  const [password, setPassword] = useState("")
  const [passwordError, setPasswordError] = useState("")
  const [refused, setRefused] = useState("")
  const timer = useRef(null)
  const check = useRef(null)
  const formId = useId("restore")
  useEffect(() => () => { clearInterval(timer.current); clearTimeout(check.current) }, [])
  // The password is confirmed first; nothing is uploaded until it is.
  const authorize = (e) => {
    e.preventDefault()
    if (phase !== "confirm" || !kept || !password) return
    setPhase("authorize")
    setPasswordError("")
    setRefused("")
    check.current = setTimeout(() => {
      if (restoreFailures >= 4 || password !== "romi-prototype") {
        if (restoreFailures >= 4) setRefused(T("尝试次数过多，请 15 分钟后再试"))
        else {
          restoreFailures++
          setPasswordError(T("当前密码不正确"))
        }
        setPhase("confirm")
        requestAnimationFrame(() => document.getElementById(`${formId}-password`)?.focus())
        return
      }
      restoreFailures = 0
      upload()
    }, 700)
  }
  const upload = () => {
    setPhase("upload")
    timer.current = setInterval(() => {
      setSent((s) => {
        const next = Math.min(file.size, s + 4 * 1024 * 1024)
        if (next >= file.size) {
          clearInterval(timer.current)
          setPhase("verify")
          later(() => onDone(), 1200)
        }
        return next
      })
    }, 260)
  }
  const cancel = () => {
    clearInterval(timer.current)
    clearTimeout(check.current)
    onClose(phase === "upload" ? T("已取消恢复") : "")
  }
  const pct = (sent / file.size) * 100
  const label = {
    confirm: T("确认恢复"),
    authorize: T("正在验证密码…"),
    upload: T("已上传 {sent} / {size}", { sent: fmt.bytes(sent), size: fmt.bytes(file.size) }),
    verify: T("正在校验并切换"),
  }[phase]
  return (
    <Dialog
      title={T("用备份覆盖当前数据？")}
      onClose={cancel}
      size="sm"
      footer={
        <>
          <Button onClick={cancel} disabled={phase === "verify"}>{T("取消")}</Button>
          <Button kind="danger" type="submit" form={formId} busy={phase !== "confirm"} disabled={!kept || !password}>{label}</Button>
        </>
      }
    >
      <p className="confirm-detail">{T("将用")} <b className="mono">{file.name}</b>{T("（{size}）整体替换当前数据库。当前的节点、设置和历史全部丢失，且无法撤销。恢复后所有登录会话结束。", { size: fmt.bytes(file.size) })}</p>
      <form id={formId} className="inspector-form" onSubmit={authorize} noValidate>
        <Field label={T("当前密码")} hint={T("恢复后账号和密码也会换成备份里的，因此需要先验证当前密码。")} error={passwordError}>
          <PasswordInput
            id={`${formId}-password`}
            data-autofocus
            autoComplete="current-password"
            value={password}
            disabled={phase !== "confirm"}
            onChange={(e) => { setPassword(e.target.value); setPasswordError("") }}
          />
        </Field>
        <Check checked={kept} onChange={setKept} disabled={phase !== "confirm"}>{T("我已保留当前数据的备份")}</Check>
      </form>
      {refused && <Notice tone="bad">{refused}</Notice>}
      {(phase === "upload" || phase === "verify") && (
        <div className="progress-block" role="status">
          <span className="progress"><i style={{ width: `${phase === "verify" ? 100 : pct}%` }} data-verify={phase === "verify" || undefined}></i></span>
          <span className="muted small num">{phase === "upload" ? T("上传中 {pct}%", { pct: pct.toFixed(0) }) : T("校验归档与关系，完成后替换数据库")}</span>
        </div>
      )}
    </Dialog>
  )
}

function DataPage({ settings, setSettings, state, onRetry, onRestored }) {
  const db = window.romiFixtures.db
  const [maint, setMaint] = useState(settings.maintenance_days)
  const [confirm, setConfirm] = useState(false)
  const [busy, setBusy] = useState("")
  const [file, setFile] = useState(null)
  const [drag, setDrag] = useState(false)
  const picker = useRef(null)
  const choose = (f) => {
    if (!f) return
    if (!/\.(tar\.gz|tgz|gz)$/i.test(f.name)) return toast(T("请选择 .tar.gz 备份文件"), "bad")
    setFile({ name: f.name, size: f.size || 38 * 1024 * 1024 })
  }
  const used = db.size - db.free
  const q = db.queue
  return (
    <PageLoad state={state} onRetry={onRetry} section="data">
      <div className="data-layout">
        <Card id="db" title={T("数据库")} icon="database" className="db-card" aside={<span className="muted small">{db.engine} · schema {db.schema}</span>}>
          <div className="db-hero">
            <div>
              <p className="vital-value num">{fmt.bytesParts(db.size).value}<span className="unit">{fmt.bytesParts(db.size).unit}</span></p>
              <p className="muted small mono">{db.path}</p>
            </div>
            <div className="db-bar" aria-hidden="true">
              <i style={{ flex: used }} className="db-used"></i>
              <i style={{ flex: db.free }} className="db-free"></i>
              <i style={{ flex: db.wal }} className="db-wal"></i>
            </div>
            <div className="db-legend">
              <span><i className="db-used"></i>{T("已用 {size}", { size: fmt.bytes(used) })}</span>
              <span><i className="db-free"></i>{T("可复用空间 {size}", { size: fmt.bytes(db.free) })}</span>
              <span><i className="db-wal"></i>{T("预写日志 {size}", { size: fmt.bytes(db.wal) })}</span>
            </div>
          </div>
          <dl className="facts facts-4 facts-strong num">
            <Fact label={T("历史明细")}>{groupedNumber(db.rows.metric)}</Fact>
            <Fact label={T("延迟记录")}>{groupedNumber(db.rows.ping_record)}</Fact>
            <Fact label={T("最早记录")}>{fmt.date(db.oldest * 1000)}</Fact>
            <Fact label={T("分钟历史保留")}>{T("{n} 天", { n: settings.retention_days })}</Fact>
          </dl>
        </Card>
        <Card id="backup" title={T("备份与恢复")} icon="file-archive">
          <div className="backup-row">
            <p className="muted">{T("备份包含凭据摘要，请勿公开。仅导入此处导出的备份文件。")}</p>
            <Button icon="download" busy={busy === "backup"} onClick={() => { setBusy("backup"); later(() => { setBusy(""); toast(T("备份已开始下载")) }, 900) }}>
              {busy === "backup" ? T("正在准备…") : T("下载备份")}
            </Button>
          </div>
          <button
            type="button"
            className={cx("dropzone", drag && "is-over")}
            onClick={() => picker.current.click()}
            onDragOver={(e) => { e.preventDefault(); setDrag(true) }}
            onDragLeave={() => setDrag(false)}
            onDrop={(e) => { e.preventDefault(); setDrag(false); choose(e.dataTransfer.files[0]) }}
          >
            <Icon name="upload" size={24} />
            <span className="dropzone-title">{T("拖入备份文件，或点击选择")}</span>
            <span className="muted small">{T(".tar.gz · 验证通过前不会替换当前数据库")}</span>
          </button>
          <input ref={picker} type="file" accept=".gz,.tgz" hidden onChange={(e) => { choose(e.target.files[0]); e.target.value = "" }} />
        </Card>
        <Card id="queue" title={T("写入队列")} icon="activity">
          <div className="queue">
            <div className="queue-gauge">
              <span className="muted small">{T("当前排队")}</span>
              <b className="num">{q.queued_ops_current} / {q.queue_capacity}</b>
              <Meter value={(q.queued_ops_current / q.queue_capacity) * 100} thin />
            </div>
            <dl className="facts facts-4 num">
              <Fact label={T("已接收")}>{groupedNumber(q.accepted_ops_total)}</Fact>
              <Fact label={T("已提交")}>{groupedNumber(q.committed_ops_total)}</Fact>
              <Fact label={T("已拒绝")}>{groupedNumber(q.refused_ops_total)}</Fact>
              <Fact label={T("失败")}>{groupedNumber(q.failed_ops_total)}</Fact>
              <Fact label={T("平均批量")}>{q.average_batch_size}</Fact>
              <Fact label={T("平均等待")}>{(q.queue_wait_us_avg / 1000).toFixed(2)} ms</Fact>
              <Fact label={T("平均事务")}>{(q.transaction_us_avg / 1000).toFixed(2)} ms</Fact>
              <Fact label={T("最大批量")}>{q.max_batch_size}</Fact>
            </dl>
          </div>
        </Card>
        <Card id="maintenance" title={T("维护")} icon="wrench">
          <div className="maint-block">
            <p className="muted">{T("清理过期历史明细，累计流量保持不变。请预留至少与数据库等量的空闲磁盘。")}</p>
            <div className="maint-row">
              <div>
                <p className="danger-title">{T("立即维护")}</p>
                <p className="muted small">{T("维护期间写入可能短暂等待。")}</p>
              </div>
              <Button icon="wrench" busy={busy === "maint"} onClick={() => setConfirm(true)}>{T("运行维护")}</Button>
            </div>
          </div>
          <div className="divider"></div>
          <form
            className="inspector-form"
            noValidate
            onSubmit={(e) => {
              e.preventDefault()
              setBusy("maint-save")
              later(() => { setSettings((s) => ({ ...s, maintenance_days: maint })); setBusy(""); toast(T("已保存")) })
            }}
          >
            <Field
              label={T("自动维护周期")}
              hint={settings.maintenance_days === "0" ? T("自动维护已关闭") : T("已启用 · 每 {maintenance_days} 天，每小时检查一次是否到期", { maintenance_days: settings.maintenance_days })}
            >
              <Select value={maint} onChange={(e) => setMaint(e.target.value)}>
                <option value="0">{T("关闭#off")}</option>
                {["7", "30", "90", "180"].map((d) => <option key={d} value={d}>{T("每 {n} 天", { n: d })}</option>)}
              </Select>
            </Field>
            <SaveRow dirty={maint !== settings.maintenance_days} busy={busy === "maint-save"} onDiscard={() => setMaint(settings.maintenance_days)} />
          </form>
        </Card>
        {confirm && (
          <Confirm
            title={T("运行数据库维护？")}
            detail={T("将删除超出保留期的历史明细。累计流量不受影响，维护期间写入可能短暂等待。")}
            confirmLabel={T("运行维护")}
            danger={false}
            busy={busy === "maint"}
            onClose={() => setConfirm(false)}
            onConfirm={() => { setBusy("maint"); later(() => { setBusy(""); setConfirm(false); toast(T("已清理 1,284 行，可复用 18.4 MiB 未达重写阈值，本次未重写文件")) }, 1400) }}
          />
        )}
        {file && (
          <RestoreDialog
            file={file}
            onClose={(msg) => { setFile(null); if (msg) toast(msg, "info") }}
            onDone={() => { setFile(null); onRestored() }}
          />
        )}
      </div>
    </PageLoad>
  )
}

// ---- security -------------------------------------------------------------------

function SecurityPage({ settings, setSettings, state, onRetry }) {
  const [account, setAccount] = useState(settings.admin_username)
  const [current, setCurrent] = useState("")
  const [next, setNext] = useState("")
  const [tried, setTried] = useState(false)
  const [currentError, setCurrentError] = useState("")
  const [busy, setBusy] = useState("")
  const [sessions, setSessions] = useState(window.romiFixtures.sessions)
  const [sessionsFailed, setSessionsFailed] = useState(scenario === "sessions-error")
  const [revoking, setRevoking] = useState(null)
  const accountError = !/^[A-Za-z0-9_.-]{1,64}$/.test(account) ? T("1–64 位字母、数字、点、下划线或连字符") : ""
  const nextError = next.length < 12 ? T("至少 12 位") : ""
  const submit = (e) => {
    e.preventDefault()
    setTried(true)
    if (!current) return setCurrentError(T("请填写当前密码"))
    if (accountError || nextError) return
    setBusy("save")
    later(() => {
      setBusy("")
      if (current !== "romi-prototype") {
        setCurrentError(T("当前密码不正确"))
        document.getElementById("current-password")?.focus()
        return
      }
      // The hub keeps this session and drops every other one.
      setSettings((s) => ({ ...s, admin_username: account }))
      setSessions(sessions.filter((x) => x.current))
      setCurrent("")
      setNext("")
      setTried(false)
      toast(T("账号与密码已修改"))
    }, 700)
  }
  const dirty = account !== settings.admin_username || !!current || !!next
  const discard = () => {
    setAccount(settings.admin_username)
    setCurrent("")
    setNext("")
    setTried(false)
    setCurrentError("")
  }
  return (
    <PageLoad state={state} onRetry={onRetry} section="security">
      <div className="security-layout">
        <Card id="account" title={T("账号与密码")} icon="key-round">
          <form className="inspector-form" onSubmit={submit} noValidate>
            <Field label={T("账号")} error={tried && accountError}>
              <Input autoComplete="username" value={account} onChange={(e) => setAccount(e.target.value)} />
            </Field>
            <Field label={T("当前密码")} hint={T("修改账号或密码都需要先验证当前密码。")} error={currentError}>
              <PasswordInput id="current-password" autoComplete="current-password" value={current} onChange={(e) => { setCurrent(e.target.value); setCurrentError("") }} />
            </Field>
            <Field label={T("新密码")} hint={T("至少 12 位 · 已输入 {n} 位", { n: next.length })} error={tried && nextError}>
              <PasswordInput autoComplete="new-password" value={next} onChange={(e) => setNext(e.target.value)} />
            </Field>
            <SaveRow dirty={dirty} busy={busy === "save"} note={T("修改后，其他设备的登录会话失效")} dirtyNote={T("修改后，其他设备的登录会话失效")} onDiscard={discard} />
          </form>
        </Card>
        <Card id="sessions" title={T("登录会话")} icon="monitor" aside={!sessionsFailed && <span className="muted small num">{T("{n} 个", { n: sessions.length })}</span>}>
          {sessionsFailed ? (
            <Empty error compact title={T("暂时无法加载登录会话")} detail={T("暂时无法确认其他设备的登录状态。")} action={T("重试")} onAction={() => { setSessionsFailed(false); toast(T("会话列表已更新")) }} />
          ) : (
            <ul className="session-list">
              {sessions.map((s) => {
                const left = Math.ceil((s.created_at + 14 * 86400 - Date.now() / 1000) / 86400)
                return (
                  <li key={s.id}>
                    <Icon name={s.current ? "laptop" : "monitor"} size={16} />
                    <span className="session-text">
                      <span className="num">{T("登录于 {time}", { time: fmt.dateTime(s.created_at * 1000) })}</span>
                      <span className="muted small">{T("{n} 天后过期", { n: left })}</span>
                    </span>
                    {s.current ? <span className="tag" data-tone="accent">{T("当前设备")}</span> : <Button size="sm" icon="trash-2" onClick={() => setRevoking(s)} aria-label={T("删除会话")}>{T("删除")}</Button>}
                  </li>
                )
              })}
            </ul>
          )}
          <p className="card-foot muted small">{T("每次登录一条，14 天后过期。删除后该设备下一次请求就被登出。")}</p>
        </Card>
        {revoking && (
          <Confirm
            title={T("删除会话？")}
            detail={T("登录于 {time} 的设备下一次请求就会被登出。", { time: fmt.dateTime(revoking.created_at * 1000) })}
            confirmLabel={T("删除会话")}
            busy={busy === "revoke"}
            onClose={() => setRevoking(null)}
            onConfirm={() => { setBusy("revoke"); later(() => { setSessions(sessions.filter((x) => x.id !== revoking.id)); setRevoking(null); setBusy(""); toast(T("已删除会话")) }) }}
          />
        )}
      </div>
    </PageLoad>
  )
}

// ---- settings --------------------------------------------------------------------

function ViewChoice({ value, onChange }) {
  return (
    <div className="view-choice" role="radiogroup" aria-label={T("公开页默认视图")}>
      {[["cards", T("卡片")], ["list", T("列表")]].map(([v, label]) => (
        <button key={v} type="button" role="radio" aria-checked={value === v} className="view-option" onClick={() => onChange(v)}>
          <span className={`view-art view-art-${v}`} aria-hidden="true">
            {v === "cards" ? Array.from({ length: 6 }, (_, i) => <i key={i}></i>) : Array.from({ length: 4 }, (_, i) => <i key={i}></i>)}
          </span>
          <span className="view-label"><span className="view-radio"></span>{label}</span>
        </button>
      ))}
    </div>
  )
}

function GeoCard({ settings, setSettings }) {
  const [url, setUrl] = useState(settings.geolite_url)
  const [status, setStatus] = useState(window.romiFixtures.geolite)
  const timer = useRef(null)
  useEffect(() => () => clearInterval(timer.current), [])
  const valid = /^https:\/\/[^\s/@]+\/\S*$/.test(url)
  const start = () => {
    setSettings((s) => ({ ...s, geolite_url: url }))
    setStatus({ ...status, state: "downloading", received: 0, error: "" })
    const total = 9.3 * 1024 * 1024
    timer.current = setInterval(() => {
      setStatus((s) => {
        const received = Math.min(total, s.received + 0.9 * 1024 * 1024)
        if (url.includes(".invalid/fail")) {
          clearInterval(timer.current)
          return { ...s, state: "error", error: T("下载失败：服务器返回 404") }
        }
        if (received >= total) {
          clearInterval(timer.current)
          toast(T("GeoLite2 Country 已更新"))
          return { state: "complete", received, error: "", configured: true }
        }
        return { ...s, received }
      })
    }, 220)
  }
  const downloading = status.state === "downloading"
  return (
    <Card id="geo" title="GeoLite2 Country" icon="globe" aside={<span className="tag" data-tone={status.configured ? "ok" : undefined}>{status.configured ? T("已配置本地数据库") : T("未配置")}</span>}>
      <p className="muted">{T("使用本地数据库查询节点国家/地区。")}</p>
      <Field label={T("HTTPS 数据库直链")} error={url && !valid ? T("请填写不含账号信息的 HTTPS 地址") : status.state === "error" ? status.error : ""}>
        <Input className="mono" value={url} placeholder="https://example.com/GeoLite2-Country.mmdb" onChange={(e) => setUrl(e.target.value)} />
      </Field>
      {downloading && (
        <div className="progress-block" role="status">
          <span className="progress"><i style={{ width: `${(status.received / (9.3 * 1024 * 1024)) * 100}%` }}></i></span>
          <span className="muted small num">{T("已下载 {size}", { size: fmt.bytes(status.received) })}</span>
        </div>
      )}
      <div className="inspector-actions">
        <span className="dirty-note">{status.state === "complete" ? T("更新完成") : status.state === "cancelled" ? T("已取消") : ""}</span>
        {downloading && <Button onClick={() => { clearInterval(timer.current); setStatus({ ...status, state: "cancelled" }) }}>{T("取消")}</Button>}
        <Button icon={status.state === "error" ? "refresh-cw" : "download"} disabled={downloading || !valid} onClick={start}>{status.state === "error" ? T("重试") : T("下载并更新")}</Button>
      </div>
    </Card>
  )
}

function SettingsPage({ settings, setSettings, state, onRetry }) {
  // Two forms, one per card: each saves its own keys and leaves the other's
  // input as typed.
  const site = useForm({ site_name: settings.site_name, public_page: settings.public_page === "on", public_default_view: settings.public_default_view })
  const retention = useForm({ retention_days: settings.retention_days, online_grace_minutes: settings.online_grace_minutes })
  const [busy, setBusy] = useState("")
  const siteError = site.values.site_name.trim() ? "" : T("请填写站点名称")
  const historyErrors = {
    retention_days: fmt.numericError(retention.values.retention_days, { min: 1, max: 3650, required: true }),
    online_grace_minutes: fmt.numericError(retention.values.online_grace_minutes, { min: 1, max: 60, required: true }),
  }
  const historyInvalid = Object.values(historyErrors).some(Boolean)
  const save = (key, patch, text) => (e) => {
    e.preventDefault()
    setBusy(key)
    later(() => {
      setSettings((s) => ({ ...s, ...patch }))
      setBusy("")
      toast(text)
    })
  }
  return (
    <PageLoad state={state} onRetry={onRetry} section="settings">
      <div className="settings-layout">
        <Card id="site" title={T("站点")} icon="globe" className="card-wide">
          <form
            className="inspector-form"
            noValidate
            onSubmit={siteError ? (e) => e.preventDefault() : save("site", { ...site.values, public_page: site.values.public_page ? "on" : "off" }, T("站点设置已保存"))}
          >
            <div className="site-grid">
              <div className="inspector-form">
                <Field label={T("站点名称")} error={siteError}><Input value={site.values.site_name} maxLength={64} onChange={(e) => site.set("site_name", e.target.value)} /></Field>
                <Switch checked={site.values.public_page} onChange={(x) => site.set("public_page", x)} label={T("开放公开状态页")} detail={T("关闭后所有页面需登录")} />
              </div>
              <div className="field">
                <span className="field-label">{T("公开页默认视图")}</span>
                <ViewChoice value={site.values.public_default_view} onChange={(x) => site.set("public_default_view", x)} />
                <p className="field-message"><span>{T("访客可临时切换，不影响这里的设置。")}</span></p>
              </div>
            </div>
            <SaveRow dirty={site.dirty} busy={busy === "site"} invalid={!!siteError} onDiscard={site.reset} />
          </form>
        </Card>
        <Card id="history" title={T("历史与在线")} icon="history">
          <form
            className="inspector-form"
            noValidate
            onSubmit={historyInvalid ? (e) => e.preventDefault() : save("history", retention.values, T("已保存"))}
          >
            <Field label={T("分钟历史保留天数")} hint={T("1–3650；小时历史保留一年")} error={historyErrors.retention_days}><Input inputMode="numeric" value={retention.values.retention_days} onChange={(e) => retention.set("retention_days", e.target.value)} /></Field>
            <Field label={T("连续在线重置阈值（分钟）")} hint={T("1–60；中断超过此时长后重新计时")} error={historyErrors.online_grace_minutes}><Input inputMode="numeric" value={retention.values.online_grace_minutes} onChange={(e) => retention.set("online_grace_minutes", e.target.value)} /></Field>
            <SaveRow dirty={retention.dirty} busy={busy === "history"} invalid={historyInvalid} onDiscard={retention.reset} />
          </form>
        </Card>
        <GeoCard settings={settings} setSettings={setSettings} />
      </div>
    </PageLoad>
  )
}

Object.assign(window, { Card, ProbesPage, NotifyPage, DataPage, SecurityPage, SettingsPage })
