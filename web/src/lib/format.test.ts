import assert from "node:assert/strict"
// Every figure on the page passes through this file, making it the one place
// worth a check. Run it with `npm test`: Node strips the types itself, so this
// requires no runner, framework or dependency.
//
// Nothing imports it, so the bundle never includes it.
import { axisBytes, bandwidth, bucket, bytes, date, dateTime, daysUntil, expiry, expiryLine, MODES, niceMax, nextReset, osName, pair, periodStart, price, probeStep, projection, quotaPair, timeTicks, uptime } from "./format.ts"

let failed = 0
function eq(got: unknown, want: unknown, what: string) {
  const [a, b] = [JSON.stringify(got), JSON.stringify(want)]
  if (a !== b) {
    failed++
    console.error(`✗ ${what}\n    得到 ${a}\n    期望 ${b}`)
  }
}

// bytes: the significant-digit ladder, and the sub-byte case that would
// otherwise print "512 undefined".
eq(bytes(0), "0 B", "bytes(0)")
eq(bytes(0.5), "0 B", "bytes(0.5) 不能落到 UNITS[-1]")
eq(bytes(-1), "0 B", "bytes(负数)")
eq(bytes(1023), "1023 B", "bytes 在 B 档不带小数")
eq(bytes(1024), "1.00 KiB", "bytes(1 KiB)")
eq(bytes(10 * 1024), "10.0 KiB", "两位数留一位小数")
eq(bytes(100 * 1024), "100 KiB", "三位数不留小数")
eq(bytes(1024, 1), "1.0 KiB", "digits 覆盖默认档位")
// Rounding never leaves 1024 of a unit, nor a fourth significant digit.
eq(bytes(1023.6), "1.00 KiB", "进位到 1024 B 时写成下一档")
eq(bytes(1048575), "1.00 MiB", "进位到 1024 KiB 时写成下一档")
eq(bytes(1024 ** 3 - 1), "1.00 GiB", "进位到 1024 MiB 时写成下一档")
eq(bytes(1024 ** 2 - 1, 1), "1.0 MiB", "指定小数位时同样进位")
eq(bytes(104805172), "100 MiB", "进位到三位数后不留小数")
eq(bytes(9.996 * 1024), "10.0 KiB", "进位到两位数后只留一位小数")
eq(bytes(2048 * 1024 ** 5), "2048 PiB", "最大一档没有下一档可进")

// pair: one unit when both sides share it, two when they do not.
eq(pair(300 * 1024 ** 2, 900 * 1024 ** 2), "300.00 / 900.00 MiB", "同单位只写一次")
eq(pair(300 * 1024 ** 2, 3 * 1024 ** 3), "300 MiB / 3.00 GiB", "跨单位各写各的")
eq(pair(500 * 1024 ** 2, 1023.999 * 1024 ** 2), "0.49 / 1.00 GiB", "一侧进位到 1024 时两侧一起换到下一档")
eq(pair(1000, 1023.6), "0.98 / 1.00 KiB", "B 档进位到 1024 时同样换档")

// quotaPair: both sides in the unit the quota was set in, three significant
// digits used, the limit without padding; a dash for a node that never reported.
eq(quotaPair(326.04 * 1024 ** 3, 1000 * 1024 ** 3, "GB"), "326 / 1000 GiB", "额度按设定单位写，上限不带小数")
eq(quotaPair(690 * 1024 ** 3, 2 * 1024 ** 4, "TB"), "0.674 / 2 TiB", "跨单位时用量折算到额度单位")
eq(quotaPair(12.345 * 1024 ** 3, 1.5 * 1024 ** 4, "TB"), "0.012 / 1.5 TiB", "不足 1 留三位小数，上限保留有效小数")
eq(quotaPair(45.67 * 1024 ** 3, 500 * 1024 ** 3), "45.7 / 500 GiB", "未给单位按 GiB，两位数留一位")
eq(quotaPair(1.234 * 1024 ** 3, 500 * 1024 ** 3, "GB"), "1.23 / 500 GiB", "一位数留两位")
eq(quotaPair(99.96 * 1024 ** 3, 500 * 1024 ** 3, "GB"), "100 / 500 GiB", "进位到三位数后不留小数")
eq(quotaPair(9.996 * 1024 ** 3, 500 * 1024 ** 3, "GB"), "10.0 / 500 GiB", "进位到两位数后只留一位小数")
eq(quotaPair(0.9996 * 1024 ** 3, 500 * 1024 ** 3, "GB"), "1.00 / 500 GiB", "进位到 1 后只留两位小数")
eq(quotaPair(0, 500 * 1024 ** 3, "GB"), "0 / 500 GiB", "没有用量写 0")
eq(quotaPair(null, 500 * 1024 ** 3, "GB"), "— / 500 GiB", "从未上报写破折号")

// axisBytes: ticks under three digits keep one decimal, or a narrow axis repeats
// a label; a trailing .0 adds nothing.
eq(axisBytes(3.2 * 1024 ** 3), "3.2 GiB", "窄轴刻度保留一位")
eq(axisBytes(2 * 1024 ** 3), "2 GiB", "整数刻度不写 .0")
eq(axisBytes(0), "0 B", "零刻度")

// timeTicks: round clock values, phased on local midnight rather than the epoch,
// and never more than requested.
{
  const day = 86_400_000
  const to = Date.now()
  const ticks = timeTicks(to - day, to)
  eq(ticks.length <= 8, true, `24 小时窗最多 8 个刻度（得到 ${ticks.length}）`)
  eq(
    ticks.every((t) => new Date(t).getMinutes() === 0 && new Date(t).getSeconds() === 0),
    true,
    "刻度落在整点上",
  )
  eq(
    ticks.every((t, i) => i === 0 || t - ticks[i - 1] === ticks[1] - ticks[0]),
    true,
    "刻度间距均匀",
  )
  eq(timeTicks(to, to - day), [], "反向区间不产出刻度")
}

// daysUntil: whole days, negative once past, null when there is no date.
{
  const at = (days: number) => {
    const d = new Date()
    d.setDate(d.getDate() + days)
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`
  }
  eq(daysUntil(at(10)), 10, "十天后")
  eq(daysUntil(at(-3)), -3, "已过期为负")
  eq(daysUntil(null), null, "无到期日")
  eq(daysUntil("不是日期"), null, "无法解析的日期")
}

eq(uptime(0), "—", "没上报过就不写时长")
eq(uptime(90), "1 分钟", "不足一小时，单独的分钟写全")
eq(uptime(3 * 3600 + 25 * 60), "3 小时 25 分", "不足一天")
eq(uptime(2 * 86400 + 5 * 3600), "2 天 5 小时", "超过一天不再写分钟")

eq(osName("Debian GNU/Linux 12 (bookworm)"), "Debian 12", "发行版名去掉代号")

// price: the period in its short form, not the name of the billing cycle.
{
  const node = { price: 5, currency: "USD", billing_cycle: "monthly" }
  eq(price(node), "$5.00 / 月", "月付写成每月")
  eq(["quarterly", "semiannual", "yearly", "biennial", "triennial"].map((billing_cycle) => price({ ...node, billing_cycle })),
    ["$5.00 / 季", "$5.00 / 半年", "$5.00 / 年", "$5.00 / 两年", "$5.00 / 三年"], "各周期的短写")
  eq(price({ ...node, billing_cycle: "once" }), "$5.00 / 一次性", "没有短写的周期用其名称")
  eq(price({ ...node, price: 0 }), "免费", "零价格")
  eq(price({ price: 36, currency: "CHF", billing_cycle: "yearly" }), "36.00 CHF / 年", "没有符号的货币写代码")
}

eq(MODES, { sum: "下载 + 上传", max: "取较大值", up: "仅上传", down: "仅下载" }, "流量计算方式的叫法")
eq([bucket(60), bucket(300), bucket(3600), bucket(21600), bucket(86400)], ["1 分钟", "5 分钟", "1 小时", "6 小时", "1 天"], "历史分桶的长度")

// date and dateTime: one format in local time; a stored calendar day is shown
// as it is, and a missing or unreadable value is a dash.
{
  const at = new Date(2026, 11, 3, 20, 33, 59)
  eq(date(at), "2026-12-03", "日期")
  eq(dateTime(at), "2026-12-03 20:33", "日期时间")
  eq(dateTime(at.getTime()), "2026-12-03 20:33", "毫秒时间戳")
  eq(dateTime(new Date(2026, 0, 5, 0, 7)), "2026-01-05 00:07", "午夜写 00 而不是 24")
  eq(date("2027-01-01"), "2027-01-01", "已存的日历日不经时区换算")
  eq([date(null), date(""), date("不是日期"), dateTime(undefined), dateTime(NaN)], ["—", "—", "—", "—", "—"], "没有或无法解析的时间")
}

// The billing period: a reset day past the end of a short month falls on its
// last day, and the reset day itself already belongs to the next period.
{
  const day = (d: Date) => `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`
  eq(day(nextReset(31, new Date(2026, 1, 10))), "2026-2-28", "31 日重置在二月落到月末")
  eq(day(nextReset(1, new Date(2026, 8, 1, 12))), "2026-10-1", "重置当天已属下一期")
  eq(day(nextReset(15, new Date(2026, 11, 20))), "2027-1-15", "跨年")
  eq(day(periodStart(31, new Date(2026, 2, 10))), "2026-2-28", "本期从上个月的重置日开始")
  const node = { traffic_reset_day: 1, traffic_mode: "sum", month_rx: 30 * 1024 ** 3, month_tx: 0 }
  eq(projection(node, new Date(2026, 8, 2)), null, "开头几天不外推")
  eq(projection({ ...node, month_rx: 0 }, new Date(2026, 8, 20)), null, "没有用量不外推")
  eq(Math.round(projection(node, new Date(2026, 8, 16))!.value / 1024 ** 3), 60, "过半时按当前速度翻倍")
}

eq(expiry({ expires_at: null }).tone, "muted", "无到期日不提醒")
{
  const at = (days: number) => {
    const d = new Date()
    d.setDate(d.getDate() + days)
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`
  }
  eq([expiry({ expires_at: at(30) }).tone, expiry({ expires_at: at(5) }).tone, expiry({ expires_at: at(0) }).tone, expiry({ expires_at: at(-2) }).tone], ["muted", "warn", "warn", "bad"], "到期提醒随剩余天数加重")
}
{
  const at = (days: number) => {
    const d = new Date()
    d.setDate(d.getDate() + days)
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`
  }
  eq(expiryLine({ expires_at: null }), "永不到期", "无到期日只写永不到期")
  eq(expiryLine({ expires_at: at(30) }), `${at(30)} · 30 天后`, "日期与剩余天数")
  eq(expiryLine({ expires_at: at(0) }), `${at(0)} · 今日到期`, "当天到期")
  eq(expiryLine({ expires_at: at(-2) }), `${at(-2)} · 已过期 2 天`, "已过期")
}
eq([bandwidth(0), bandwidth(500), bandwidth(2500)], ["未设置", "500 Mbps", "2.5 Gbps"], "带宽按十进制写")
eq([niceMax(0), niceMax(73), niceMax(3 * 1024 ** 2, "bytes")], [1, 80, 4 * 1024 ** 2], "坐标轴顶取整")

// probeStep: the chart breaks a line where results are further apart than 1.6
// steps, so each of these is the widest spacing that must not exceed it.
eq(probeStep(60), 60, "probeStep without an interval is the bucket")
eq(probeStep(60, 60), 60, "probeStep at the bucket width")
eq(probeStep(60, 30), 60, "probeStep faster than the bucket")
eq(probeStep(60, 61), 120, "probeStep just over a bucket skips one now and then")
eq(probeStep(60, 90), 120, "probeStep at a bucket and a half")
eq(probeStep(60, 300), 300, "probeStep at a multiple")
eq(probeStep(900, 60), 900, "probeStep under a coarse bucket")

if (failed) {
  console.error(`\n${failed} 项不通过`)
  throw new Error("format 校验未通过")
}
console.log("format 校验通过")

const {withHistoryGaps}=await import("./format.ts")
assert.deepEqual(withHistoryGaps([{ts:0,step:60,cpu:0},{ts:180,step:60,cpu:20}]),[{ts:0,step:60,cpu:0},{ts:60},{ts:180,step:60,cpu:20}])
