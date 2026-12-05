# 界面约束

以下约束在任何界面改动中保持不变。当前行为见[界面能力](../ui/capabilities.md)，范围见[功能范围](../requirements.md)。

| 约束 | 检查 |
| --- | --- |
| 匿名页面不展示 IP、备注、凭据或未公开节点；权限由 Hub 的会话与可见性检查决定，隐藏按钮不能代替服务端检查。 | `e2e/public.spec.mjs`、`e2e/hardening.spec.mjs`，Hub API 测试 |
| 从 320 CSS px 起适配，页面不横向溢出；IPv6 与错误允许换行，主要操作在移动端可达。 | `e2e/approved-v15.spec.mjs`、`e2e/approved-v14.spec.mjs` |
| 触摸目标至少 44px，键盘焦点可见；弹窗可取消，关闭后焦点回到触发点。 | `e2e/approved-v14.spec.mjs`、`e2e/approved-v15.spec.mjs`、`e2e/v15-admin.spec.mjs`、`e2e/admin.spec.mjs` |
| 状态不只靠颜色表达，同时有文字或形状。 | `e2e/approved-v15.spec.mjs` |
| 地球只在明确点击时选中、旋转或打开卡片；悬停与页面滚动不改变地球状态；触摸不拖动地球。 | `e2e/approved-v15.spec.mjs` |
| 产品文案只表达对象、操作、状态和必要帮助；设计解释、实现过程和任务指令不进入产品内容。所有界面文字经 `T()` 提供中英文。 | 评审；`shared/i18n.test.ts` |
