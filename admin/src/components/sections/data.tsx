import { type FormEvent, useEffect, useId, useRef, useState } from "react"

import { T } from "../../../../shared/i18n.ts"
import { api, ApiError, restoreBackup } from "@/lib/api"
import { bytes } from "@/lib/format"
import { Button, Check, Field, PasswordInput, Select } from "../../../../web/src/components/ui/controls"
import { Notice, toast } from "../../../../web/src/components/ui/feedback"
import { Icon } from "../../../../web/src/components/ui/icon"
import { Confirm, Dialog } from "../../../../web/src/components/ui/overlay"
import { Fact, Meter } from "../../../../web/src/components/ui/status"
import { bytesParts, date } from "../../../../web/src/lib/format"
import { cx } from "../../../../web/src/lib/hooks"

import { groupedNumber, PageLoad, SaveRow, SectionCard, useSettings } from "./common"

type DbInfo = {
  path: string
  size: number
  wal: number
  free: number
  oldest: number | null
  retention: number
  rows: Record<string, number>
  engine: string
  schema: number | null
  queue: {
    queued_ops_current: number
    queue_capacity: number
    accepted_ops_total: number
    committed_ops_total: number
    refused_ops_total: number
    failed_ops_total: number
    batch_transactions_total: number
    batch_ops_total: number
    max_batch_size: number
    average_batch_size: number
    queue_wait_us_avg: number
    transaction_us_avg: number
  }
}

type RestorePhase = "confirm" | "authorize" | "upload" | "verify"

function RestoreDialog({ file, onClose, onDone }: { file: File; onClose: () => void; onDone: () => void }) {
  const [phase, setPhase] = useState<RestorePhase>("confirm")
  const [sent, setSent] = useState(0)
  const [kept, setKept] = useState(false)
  // Held in this dialog's state only and sent in a JSON body, never a URL; it is
  // cleared when the restore completes or the dialog closes.
  const [password, setPassword] = useState("")
  const [passwordError, setPasswordError] = useState("")
  const [refused, setRefused] = useState("")
  const abort = useRef<AbortController | null>(null)
  const formId = useId()
  const passwordId = `${formId}-password`
  // After a refusal the field is focused again, once it is enabled again.
  const refocus = useRef(false)
  useEffect(() => () => abort.current?.abort(), [])
  useEffect(() => {
    if (phase !== "confirm" || !refocus.current) return
    refocus.current = false
    document.getElementById(passwordId)?.focus()
  }, [phase, passwordId])

  async function start(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!kept || !password || phase !== "confirm") return
    setPhase("authorize")
    setPasswordError("")
    setRefused("")
    setSent(0)
    let authorized = false
    abort.current = new AbortController()
    try {
      await restoreBackup(file, password, setSent, abort.current.signal, () => setPhase("verify"), () => {
        authorized = true
        setPhase("upload")
      })
      setPassword("")
      toast(T("已恢复，正在重新加载"))
      onDone()
    } catch (e) {
      const status = e instanceof ApiError ? e.status : 0
      if ((e as Error).name === "AbortError") {
        // Before the Hub accepted the password nothing was sent to replace.
        if (authorized) toast(T("已取消，数据库没有改动"), "info")
      } else if (!authorized && status === 403) {
        setPasswordError(T("当前密码不正确"))
        refocus.current = true
      } else if (!authorized && status === 429) {
        // The password may well be right; the Hub is refusing to check it now.
        setRefused(T("尝试次数过多，请 15 分钟后再试"))
        refocus.current = true
      } else {
        toast(T((e as Error).message), "bad")
      }
      setPhase("confirm")
    } finally {
      abort.current = null
    }
  }

  function close() {
    if (phase === "verify") return
    abort.current?.abort()
    setPassword("")
    onClose()
  }

  const pct = file.size ? (sent / file.size) * 100 : 0
  const label = {
    confirm: T("确认恢复"),
    authorize: T("正在验证密码…"),
    upload: T("已上传 {sent} / {size}", { sent: bytes(sent), size: bytes(file.size) }),
    verify: T("正在校验并切换"),
  }[phase]
  return (
    <Dialog
      title={T("用备份覆盖当前数据？")}
      onClose={close}
      size="sm"
      footer={(
        <>
          <Button onClick={close} disabled={phase === "verify"}>{T("取消")}</Button>
          <Button kind="danger" type="submit" form={formId} busy={phase !== "confirm"} disabled={!kept || !password}>
            {label}
          </Button>
        </>
      )}
    >
      <p className="confirm-detail">
        {T("将用")} <b className="mono">{file.name}</b>
        {T("（{size}）整体替换当前数据库。当前的节点、设置和历史全部丢失，且无法撤销。恢复后所有登录会话结束。", { size: bytes(file.size) })}
      </p>
      <form id={formId} className="inspector-form" onSubmit={event => void start(event)} noValidate>
        <Field label={T("当前密码")} hint={T("恢复后账号和密码也会换成备份里的，因此需要先验证当前密码。")} error={passwordError}>
          <PasswordInput
            id={passwordId}
            data-autofocus
            autoComplete="current-password"
            value={password}
            disabled={phase !== "confirm"}
            onChange={event => { setPassword(event.target.value); setPasswordError("") }}
          />
        </Field>
        <Check checked={kept} onChange={setKept} disabled={phase !== "confirm"}>{T("我已保留当前数据的备份")}</Check>
      </form>
      {refused && <Notice tone="bad">{refused}</Notice>}
      {(phase === "upload" || phase === "verify") && (
        <div className="progress-block" role="status">
          <span className="progress">
            <i style={{ width: `${phase === "verify" ? 100 : pct}%` }} data-verify={phase === "verify" ? true : undefined}></i>
          </span>
          <span className="muted small num">
            {phase === "upload" ? T("上传中 {pct}%", { pct: pct.toFixed(0) }) : T("校验归档与关系，完成后替换数据库")}
          </span>
        </div>
      )}
    </Dialog>
  )
}

export function Data() {
  const maintenance = useSettings()
  const [info, setInfo] = useState<DbInfo | null>(null)
  const [dbError, setDbError] = useState("")
  const [reload, setReload] = useState(0)
  // Two operations, two states: a schedule save finishing must not hand the
  // maintenance button back while a run is still in flight.
  const [running, setRunning] = useState(false)
  const inFlight = useRef(false)
  const [saving, setSaving] = useState(false)
  const [confirm, setConfirm] = useState(false)
  const [file, setFile] = useState<File | null>(null)
  const [drag, setDrag] = useState(false)
  const picker = useRef<HTMLInputElement>(null)

  useEffect(() => {
    const controller = new AbortController()
    api<DbInfo>("/db", { signal: controller.signal })
      .then(next => { if (!controller.signal.aborted) { setInfo(next); setDbError("") } })
      .catch((e: Error) => { if (!controller.signal.aborted) setDbError(e.message || "网络错误") })
    return () => controller.abort()
  }, [reload])

  const settings = maintenance.s
  const [maint, setMaint] = useState("")
  const savedMaintenance = String(settings?.maintenance_days ?? "0")
  const maintenanceValue = maint === "" ? savedMaintenance : maint
  const pageError = dbError || maintenance.error
  const retry = () => { setDbError(""); setReload(value => value + 1); maintenance.retry() }

  function choose(next?: File | null) {
    if (!next) return
    if (!/\.(tar\.gz|tgz|gz)$/i.test(next.name)) {
      toast(T("请选择 .tar.gz 备份文件"), "bad")
      return
    }
    setFile(next)
  }

  async function runMaintenance() {
    if (inFlight.current) return
    inFlight.current = true
    setRunning(true)
    try {
      const { pruned, freed, compacted, reusable } = await api<{
        pruned: number
        freed: number
        compacted: boolean
        reusable: number
      }>("/db/maintenance", { method: "POST" })
      toast(compacted
        ? T("已清理 {n} 行，重写文件后实际回收 {size}", { n: groupedNumber(pruned), size: bytes(freed) })
        : T("已清理 {n} 行，可复用 {size} 未达重写阈值，本次未重写文件", { n: groupedNumber(pruned), size: bytes(reusable) }))
      setReload(value => value + 1)
    } catch (e) {
      toast(T((e as Error).message), "bad")
    } finally {
      inFlight.current = false
      setRunning(false)
      setConfirm(false)
    }
  }

  async function saveSchedule(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (maintenanceValue === savedMaintenance) return
    setSaving(true)
    const failure = await maintenance.save({ maintenance_days: maintenanceValue }, { success: T("已保存") })
    setSaving(false)
    if (!failure) setMaint("")
  }

  if (!info || !settings) {
    return <PageLoad state={pageError ? "error" : "loading"} section="data" onRetry={retry} detail={T(pageError)}>{null}</PageLoad>
  }

  const db = info
  const q = db.queue
  const stored = bytesParts(db.size)
  const used = Math.max(0, db.size - db.free)
  return (
    <>
      {dbError && (
        <Notice tone="bad" action={<Button size="sm" onClick={retry}>{T("重试")}</Button>}>
          {T(dbError)}
        </Notice>
      )}
      {maintenance.error && <Notice tone="bad">{T(maintenance.error)}</Notice>}
      <div className="data-layout">
        <SectionCard
          id="db"
          title={T("数据库")}
          icon="database"
          className="db-card"
          aside={<span className="muted small">{db.engine} · schema {db.schema ?? "—"}</span>}
        >
          <div className="db-hero">
            <div>
              <p className="vital-value num">{stored.value}<span className="unit">{stored.unit}</span></p>
              <p className="muted small mono">{db.path}</p>
            </div>
            <div className="db-bar" aria-hidden="true">
              <i style={{ flex: used }} className="db-used"></i>
              <i style={{ flex: db.free }} className="db-free"></i>
              <i style={{ flex: db.wal }} className="db-wal"></i>
            </div>
            <div className="db-legend">
              <span><i className="db-used"></i>{T("已用 {size}", { size: bytes(used) })}</span>
              <span><i className="db-free"></i>{T("可复用空间 {size}", { size: bytes(db.free) })}</span>
              <span><i className="db-wal"></i>{T("预写日志 {size}", { size: bytes(db.wal) })}</span>
            </div>
          </div>
          <dl className="facts facts-4 facts-strong num">
            <Fact label={T("历史明细")}>{groupedNumber(db.rows.metric ?? 0)}</Fact>
            <Fact label={T("延迟记录")}>{groupedNumber(db.rows.ping_record ?? 0)}</Fact>
            <Fact label={T("最早记录")}>{db.oldest ? date(db.oldest * 1000) : "—"}</Fact>
            <Fact label={T("分钟历史保留")}>{T("{n} 天", { n: db.retention })}</Fact>
          </dl>
        </SectionCard>

        <SectionCard id="backup" title={T("备份与恢复")} icon="file-archive">
          <div className="backup-row">
            <p className="muted">{T("备份包含凭据摘要，请勿公开。仅导入此处导出的备份文件。")}</p>
            <a className="btn btn-secondary" href="/api/db/backup" download>
              <Icon name="download" />
              <span className="btn-label">{T("下载备份")}</span>
            </a>
          </div>
          <button
            type="button"
            className={cx("dropzone", drag && "is-over")}
            onClick={() => picker.current?.click()}
            onDragOver={event => { event.preventDefault(); setDrag(true) }}
            onDragLeave={() => setDrag(false)}
            onDrop={event => { event.preventDefault(); setDrag(false); choose(event.dataTransfer.files[0]) }}
          >
            <Icon name="upload" size={24} />
            <span className="dropzone-title">{T("拖入备份文件，或点击选择")}</span>
            <span className="muted small">{T(".tar.gz · 验证通过前不会替换当前数据库")}</span>
          </button>
          <input
            ref={picker}
            type="file"
            accept=".gz,.tgz,.tar.gz,application/gzip"
            hidden
            onChange={event => { choose(event.target.files?.[0]); event.target.value = "" }}
          />
        </SectionCard>

        <SectionCard id="queue" title={T("写入队列")} icon="activity">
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
        </SectionCard>

        <SectionCard id="maintenance" title={T("维护")} icon="wrench">
          <div className="maint-block">
            <p className="muted">{T("清理过期历史明细，累计流量保持不变。请预留至少与数据库等量的空闲磁盘。")}</p>
            <div className="maint-row">
              <div>
                <p className="danger-title">{T("立即维护")}</p>
                <p className="muted small">{T("维护期间写入可能短暂等待。")}</p>
              </div>
              <Button icon="wrench" busy={running} onClick={() => setConfirm(true)}>{T("运行维护")}</Button>
            </div>
          </div>
          <div className="divider"></div>
          <form className="inspector-form" noValidate onSubmit={event => void saveSchedule(event)}>
            <Field
              label={T("自动维护周期")}
              hint={savedMaintenance === "0"
                ? T("自动维护已关闭")
                : T("已启用 · 每 {maintenance_days} 天，每小时检查一次是否到期", { maintenance_days: savedMaintenance })}
            >
              <Select value={maintenanceValue} onChange={event => setMaint(event.target.value)}>
                <option value="0">{T("关闭#off")}</option>
                {["7", "30", "90", "180"].map(days => (
                  <option key={days} value={days}>{T("每 {n} 天", { n: days })}</option>
                ))}
              </Select>
            </Field>
            <SaveRow dirty={maintenanceValue !== savedMaintenance} busy={saving} onDiscard={() => setMaint("")} />
          </form>
        </SectionCard>
      </div>
      {confirm && (
        <ConfirmMaintenance
          busy={running}
          onClose={() => setConfirm(false)}
          onConfirm={() => void runMaintenance()}
        />
      )}
      {file && (
        <RestoreDialog
          file={file}
          onClose={() => setFile(null)}
          onDone={() => {
            setFile(null)
            // The restore replaced the accounts and ended every session; if the
            // reload lands on the sign-in card, this is what explains it.
            try {
              sessionStorage.setItem("romi.notice", "restored")
            } catch {
              // Storage is unavailable: the page still starts over.
            }
            setTimeout(() => location.reload(), 800)
          }}
        />
      )}
    </>
  )
}

function ConfirmMaintenance({ busy, onClose, onConfirm }: { busy: boolean; onClose: () => void; onConfirm: () => void }) {
  return (
    <Confirm
      title={T("运行数据库维护？")}
      detail={T("将删除超出保留期的历史明细。累计流量不受影响，维护期间写入可能短暂等待。")}
      confirmLabel={T("运行维护")}
      danger={false}
      busy={busy}
      onClose={onClose}
      onConfirm={onConfirm}
    />
  )
}
