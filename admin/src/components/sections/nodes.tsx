import { useRef, type CSSProperties } from "react"
import { T } from "../../../../shared/i18n.ts"
import { CONNECTION, nodeMatches, statusCounts, STATUS_ORDER, type Connection } from "../../../../shared/nodes.ts"
import { nodeFacts, openNode, outage } from "../../../../web/src/components/Fleet"
import { clock, expiry, monthUsage } from "../../../../web/src/lib/format"
import { cx, useKept, useWidth } from "../../../../web/src/lib/hooks"
import { usePolling } from "../../../../web/src/lib/api"
import { Button, SearchField, Segmented } from "../../../../web/src/components/ui/controls"
import { CopyValue, Empty, Notice } from "../../../../web/src/components/ui/feedback"
import { Icon, type IconName } from "../../../../web/src/components/ui/icon"
import { FlowValue, LiveBadge, MeterCell, Region, StatusBadge } from "../../../../web/src/components/ui/status"
import { type Node } from "@/lib/api"
import { type Settings } from "./common"

function attention(nodes: Node[], settings: Settings | null) {
  const out: { node: Node; reasons: { tone: "bad" | "warn" | "info"; icon: IconName; text: string }[]; rank: number; order: number }[] = []
  nodes.forEach((node, order) => {
    const f = nodeFacts(node)
    const reasons: (typeof out)[number]["reasons"] = []
    const down = outage(node)
    if (down) reasons.push({ tone: down.tone, icon: down.tone === "bad" ? "wifi-off" : "loader-circle", text: down.text })
    if (f.status === "never") reasons.push({ tone: "info", icon: "clock", text: T("等待首次上报") })
    for (const [label, icon, value] of [["CPU", "cpu", f.cpu], [T("内存"), "memory-stick", f.mem], [T("磁盘"), "hard-drive", f.disk]] as const) {
      if (value != null && value >= 85) reasons.push({ tone: "bad", icon, text: label + " " + value.toFixed(0) + "%" })
    }
    const exp = expiry(node)
    const expireAt = Number(settings?.notify_expiry) || 0
    if (exp.days != null && exp.days < 0) reasons.push({ tone: "bad", icon: "calendar", text: exp.text })
    else if (exp.days != null && expireAt && exp.days <= expireAt) reasons.push({ tone: "warn", icon: "calendar", text: exp.text })
    const trafficAt = Number(settings?.notify_traffic) || 0
    const pct = node.traffic_limit > 0 ? monthUsage(node) / node.traffic_limit * 100 : 0
    if (trafficAt && pct >= 100) reasons.push({ tone: "bad", icon: "arrow-down-up", text: T("本期流量已用尽") })
    else if (trafficAt && pct >= trafficAt) reasons.push({ tone: "warn", icon: "arrow-down-up", text: T("本期流量 {pct}%", { pct: pct.toFixed(0) }) })
    if (reasons.length) out.push({ node, reasons, order, rank: reasons.some(r => r.tone === "bad") ? 0 : reasons.some(r => r.tone === "warn") ? 1 : 2 })
  })
  return out.sort((a, b) => a.rank - b.rank || a.order - b.order)
}

function AttentionBand({ items, onInspect }: { items: ReturnType<typeof attention>; onInspect: (node: Node) => void }) {
  const list = useRef<HTMLDivElement>(null)
  const width = useWidth(list)
  if (!items.length) return <div className="attention attention-clear"><Icon name="circle-check" size={16} /><span>{T("所有节点运行正常")}</span></div>
  const fit = Math.max(1, Math.floor((width + 10) / 210))
  const cols = Math.ceil(items.length / Math.ceil(items.length / fit))
  return <section className="attention" aria-labelledby="attention-title">
    <div className="attention-head"><h2 id="attention-title">{T("需要关注")}</h2><span className="count-badge num">{items.length}</span></div>
    <div ref={list} className="attention-list" style={{ "--cols": cols } as CSSProperties}>
      {items.map(({ node, reasons }) => <button type="button" key={node.id} className="attention-card" data-tone={reasons[0].tone} onClick={() => onInspect(node)}>
        <span className="attention-name"><Region code={node.country} /><span>{node.name}</span></span>
        <span className="attention-reasons"><StatusBadge node={node} compact />{reasons.map((reason, i) => <span className="tag" key={i} data-tone={reason.tone === "info" ? undefined : reason.tone}><Icon name={reason.icon} size={12} />{reason.text}</span>)}</span>
      </button>)}
    </div>
  </section>
}

function LoadCell({ node }: { node: Node }) {
  const f = nodeFacts(node)
  return <span className="load-cell">
    {([["CPU", f.cpu], [T("内存"), f.mem], [T("磁盘"), f.disk]] as const).map(([label, value]) => <MeterCell key={label} inline label={label} value={value} />)}
  </span>
}

function NodesTable({ nodes, beat, onInspect, onOpen, stale }: { nodes: Node[]; beat: number; onInspect: (node: Node) => void; onOpen: (node: Node) => void; stale: boolean }) {
  return <div className={cx("table-card", stale && "is-stale")}><table className="admin-table" aria-label={T("节点列表")}>
    <thead><tr>{[T("节点"), T("地址"), T("负载"), T("网络"), T("Agent 版本"), T("接入标识")].map(label => <th scope="col" key={label}>{label}</th>)}
      <th scope="col" className="num-col">{T("优先级")}</th><th scope="col"><span className="sr-only">{T("操作")}</span></th></tr></thead>
    <tbody>{nodes.map(node => {
      const f = nodeFacts(node)
      const href = "/admin/node/" + node.id
      return <tr key={node.id} data-status={f.status} onClick={e => { if (!(e.target as Element).closest("a,button")) onInspect(node) }}>
        <th scope="row" className="at-node"><span className="at-name"><Region code={node.country} />
          <a href={href} onClick={e => openNode(e, node, onOpen)}>{node.name}</a></span>
          <span className="at-tags"><StatusBadge node={node} beat={beat} compact />
            {!node.public && <span className="tag"><Icon name="lock" size={12} />{T("私有")}</span>}
            {!node.notify && <span className="tag"><Icon name="bell" size={12} />{T("通知关闭")}</span>}</span>
          {node.remark && <span className="at-remark">{node.remark}</span>}</th>
        <td className="at-addr">{(["ipv4", "ipv6"] as const).map((key, i) => <span className="addr-line" key={key}><span className="addr-kind">{i ? "IPv6" : "IPv4"}</span><CopyValue value={node[key] || (node.ip?.includes(":") === !!i ? node.ip : "")} label={node.name + (i ? " IPv6" : " IPv4")} /></span>)}</td>
        <td><LoadCell node={node} /></td>
        <td className="at-net num"><span className="at-net-rates"><FlowValue dir="down" value={f.m?.net_rx} /><FlowValue dir="up" value={f.m?.net_tx} /></span></td>
        <td className="at-version mono"><span className="at-label">{T("Agent 版本")}</span>{node.agent_version || <span className="muted">{T("未上报")}</span>}</td>
        <td className="at-id"><span className="at-label">{T("接入标识")}</span><CopyValue value={"node-" + node.id} label={T("{name} 接入标识", { name: node.name })} /></td>
        <td className="at-priority num num-col"><span className="at-label">{T("优先级")}</span>{node.priority ?? 0}</td>
        <td className="at-actions"><span className="at-actions-row">
          <a className="btn btn-secondary btn-sm" href={href} aria-label={T("{name} 详情", { name: node.name })} onClick={e => openNode(e, node, onOpen)}><span className="btn-label">{T("详情")}</span></a>
          <button type="button" className="btn btn-secondary btn-sm at-manage" data-tip="left" aria-label={T("管理 {name}", { name: node.name })} onClick={() => onInspect(node)}>
            <Icon name="sliders-horizontal" /><span className="btn-label">{T("管理")}</span><span className="tip" aria-hidden="true">{T("管理")}</span>
          </button>
        </span></td>
      </tr>
    })}</tbody>
  </table></div>
}

// The page before its first list arrives: the attention cards, the toolbar and
// the table's rows, where each will be.
export function NodesSkeleton() {
  return <div className="stack-page" role="status" aria-label={T("正在加载节点")}>
    <div className="nodes-skeleton-cards">{Array.from({ length: 4 }, (_, i) => <div key={i} className="skeleton" />)}</div>
    <div className="toolbar nodes-skeleton-bar"><div className="skeleton search-wide" /><div className="skeleton" /><div className="toolbar-end"><div className="skeleton" /></div></div>
    <div className="table-card nodes-skeleton-rows">{Array.from({ length: 6 }, (_, i) => <div key={i} className="skeleton" />)}</div>
  </div>
}

export function Nodes({ nodes, beat, updated, connected, settings, settingsError, onRetrySettings, onInspect, onOpen, onAdd, onRegister, canProvision, distributionAvailable }: {
  nodes: Node[]; beat: number; updated: number; connected: boolean; settings: Settings | null; settingsError: string
  onRetrySettings: () => void; onInspect: (node: Node) => void; onOpen: (node: Node) => void
  onAdd: () => void; onRegister: () => void; site: string; canProvision: boolean; distributionAvailable: boolean
}) {
  const [query, setQuery] = useKept("admin-nodes-query", "")
  const [filter, setFilter] = useKept<"all" | Connection>("admin-nodes-filter", "all")
  const polling = usePolling()
  const needle = query.trim().toLowerCase()
  const status = filter === "all" ? null : filter
  const visible = nodes.filter(node => nodeMatches(node, status, needle, [node.id, "node-" + node.id, node.ipv4, node.ipv6, node.remark]))
  const counts = statusCounts(nodes)
  const clear = () => { setQuery(""); setFilter("all") }
  const add = <Button kind="primary" icon="plus" disabled={!canProvision} onClick={onAdd}>{T("添加节点")}</Button>
  const register = <Button icon="ticket" disabled={!canProvision || !distributionAvailable} onClick={onRegister}>{T("批量注册")}</Button>
  return <div className="stack-page">
    {settingsError && <Notice tone="warn" action={<Button size="sm" onClick={onRetrySettings}>{T("重试")}</Button>}>{T(settingsError)}</Notice>}
    {/* Without the settings the expiry and traffic thresholds are unknown, so
        what was found is shown but "all normal" is not yet a thing to say. */}
    {!!nodes.length && (settings || attention(nodes, settings).length > 0) && <AttentionBand items={attention(nodes, settings)} onInspect={onInspect} />}
    {!!nodes.length && <div className="toolbar">
      <SearchField className="search-wide" label={T("搜索节点")} placeholder={T("搜索名称、地区、系统、IP 或接入标识")} value={query} onChange={setQuery} />
      <Segmented className="status-filter" label={T("按状态筛选")} value={filter} onChange={setFilter} options={[
        { value: "all", label: T("全部"), count: nodes.length },
        ...STATUS_ORDER.map(key => ({ value: key, status: key, label: T(CONNECTION[key]), count: counts[key] })),
      ]} />
      {(status || needle) && <span className="toolbar-result">
        <span className="count-badge num"><span aria-hidden="true">{visible.length}</span><span className="sr-only" role="status">{T("{n} 个匹配", { n: visible.length })}</span></span>
        <button type="button" className="link-button" onClick={clear}>{T("清除筛选")}</button>
      </span>}
      <div className="toolbar-end"><LiveBadge connected={connected} updated={updated} />{register}{add}</div>
    </div>}
    {!canProvision && <Notice tone="warn" icon="lock">{T("请通过 HTTPS 域名访问面板后添加或安装节点。")}</Notice>}
    {canProvision && !distributionAvailable && <Notice tone="warn">{T("Hub 尚未配置经过验证的 Agent 本地分发；请先用原生安装器安装当前 romi 发行版，再复制安装命令。")}</Notice>}
    {!connected && (polling ? <Notice tone="info" icon="refresh-cw">{T("实时连接不可用，页面改为每 5 秒刷新一次，并继续尝试恢复实时连接。")}</Notice> :
      <Notice tone="warn" icon="wifi-off">{T("实时连接已断开，数据停在 {time}，正在重连。", { time: clock(updated) })}</Notice>)}
    {!nodes.length ? <><Empty icon="server" title={T("还没有节点")} detail={T("添加一个节点并在主机上安装 Agent，或开启注册窗口批量接入。")} /><div className="quick-actions">{add}{register}</div></> :
      <div className="hold-view">
        {!visible.length ? <Empty icon="search" compact title={T("没有匹配的节点")} action={T("清除筛选")} onAction={clear} /> :
          <NodesTable nodes={visible} beat={beat} onInspect={onInspect} onOpen={onOpen} stale={!connected} />}
      </div>}
  </div>
}
