# v0.3.3 第三轮审计验收

基线：v0.3.2 / `4d8b11b`。本轮使用真实模块导入、隔离临时目录和 mock HTTP；不使用真实兑换码。

## 修复证据

| 范围 | 修复前复现 | 修复后的行为门 |
|---|---|---|
| 用量共享读取 | 发起方取消使搭车方失败；成功不写缓存 | 各调用方独立取消，内部截止控制共享读取，记账随共享 promise |
| 续期绑定 | 数字与字符串 uid 分裂同枚一次性票 | uid/email/key 归一，同一票只消费一次 |
| 索引竞争 | 竞争后旧票摘要 D0 丢失；无锁 RMW 覆盖并发数据 | 主文件仅锁内 RMW，fallback 原子 sidecar，生产合并读取并保留并发记录 |
| 索引压实 | basename 匹配错误忽略 sidecar；压实删除窗口漏读 | 先 sidecar 后主文件；提交后仅清已纳入快照 |
| 签到跨通道 | host 与 scheduler 并发双 POST；仅凭据锁仍会在异形状账本下串行双领 | 账号锁→凭据锁；uid/Key 双镜像同次原子提交；status 恒 pending 仍恰一 POST |
| 签到返回与取消 | 第二次缺 done；丢 streak/until；取消导致共享核心无账本 | 保留契约字段，调用者取消只脱离等待，后台核心落账并失效用量缓存 |
| 兑换 | ctx.directory 变化分裂 claim；200 不明信封释放 claim；异常行混入历史 | 稳定目录；派发后歧义保留防重；确定失败分类；坏行 degraded |
| 成功正文 | 90KB JSON 被 64KB 错误体帽截毁 | 成功响应完整原样转发 |
| 错误信封 | 70KB 信封单块401、多块200；code:200 被认成功 | 256KiB 帽内增量扫描，分块分类一致；code:200 失败归一 |
| 响应取消 | Response 交回后 abort，pending read 不结束 | peek/错误读取/JSON/二进制正文取消传播并清理监听 |
| 错误体读取 | 超帽清空或 NUL 填充；恰帽误报；超时取消假 EOF | 真实字节截断、有时限 EOF 探测、timeout 与自然 EOF 分开 |
| 复审补漏 | 无 signal 时提前锁 body；usage 同步 getter 抛 TypeError | 锁与读取同路径；同步/异步 getter 统一 |

## 保留的明确边界

- 200 非 SSE 的 JSON 探测最多 **256KiB / 默认5秒总预算**。超出边界仍未形成完整 JSON 时原样转发，业务错误可能保持 HTTP 200。测试明确覆盖该行为，不宣称任意体积和延迟的错误都可升格。
- sidecar 原子可见性依赖同文件系统 rename；未新增断电 fsync 保证。索引 TTL 24h，清理每次最多128文件，读扫描 O(文件数)，不丢弃活条目来强行限制数量。
- 用户取消已派发的签到只结束当前等待，共享核心会继续有界运行并落账；这不是撤销已提交操作。

## 验证方式

```powershell
node --test --test-timeout=30000 tests/*.test.mjs
node scripts/check.mjs
git diff --check
node scripts/verify-release.mjs . v0.3.3
```

最终冻结矩阵（2026-12-13）：Node24 v24.21.0 为412/412、fail=0、cancelled=0、6006ms；Node22 v22.24.0 为412/412、fail=0、cancelled=0、6119ms。两个版本的check均370项通过，29个测试文件；git diff --check通过。相对v0.3.2的325例新增87例，9个新增测试文件。

其中工具/hook/scheduler并发回归在状态恒pending条件下仅1次POST，工具取消后仍落账并失效usage缓存；索引竞争在清空进程内缓存后从生产磁盘合并读取收养轮换票，不再重复消费旧票。

发布与装机结果另记工作区KNOWN_ISSUES（避免发布后为追加SHA而再次改变发布commit）。中途377和408测试计数不作为最终发布验收。
