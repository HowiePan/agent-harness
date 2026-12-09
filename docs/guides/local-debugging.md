# 本地源码调试模式

可信项目重新绑定会同时刷新本项目已登记的 `project-routes.json` 配置摘要；不能只更新 `bindings.json`。刷新固定初始化回执的配置摘要、项目身份和路径，原子更新唯一匹配项并保留其他项目路由。未经过重新绑定的配置漂移仍拒绝。`dev amendment-inspect` 同时校验这层实际 Hook 路由，不再仅凭 Registry/开发清单报告入口就绪。

`source-link` 让项目直接使用当前 Agent Harness checkout，无需每次打包、卸载、重装。从项目 checkout 主动运行 `dev` 命令或发送 `h:local` 命令即授权本地源码绑定及 H0–H3 同步；应用层根据这次调用生成绑定具体计划和命令的 Authority Decision，无需人工另行签发。从 Harness checkout 指向项目执行相同写入时仍需外部 Decision。路径、Gate、宿主证明和运行期保护操作继续按原合同检查。完整字段和命令见[配置 API](../reference/configuration-api.md#8-本地源码调试与热更新)。

项目工作区必须已有可解析的 `.git` 元数据。`dev execute` 在写入 Registry 前检查工作区身份；没有 `.git` 时返回 `WORKSPACE_GIT_METADATA_REQUIRED`。

## 建立绑定

在业务项目目录执行：

```text
node <Harness源码根>/bin/agent-harness.mjs dev execute \
  --config ./harness.json \
  --project-root . \
  --binding-id <项目别名>
```

命令检查当前目录是项目 checkout，生成 `development-source-manifest`，分别固定 Runtime 文件摘要与文档/测试支持文件摘要，在 Harness 控制根保存 Runtime generation 快照，注册 source-link Extension 和 Project Descriptor，并返回 Init Receipt。若从 Harness 侧代项目执行，显式传 `--decision <文件>`。本机源码绝对路径只存在控制根，不写入项目配置。

## 只读计划与动作预检

重复实施启动在前置检查后仍失败时，在项目 checkout 使用
`agent-harness dev implementation-inspect --manifest <manifest.json> --target <version> --workflow <id>`。
该准备入口复用正式启动与派发的实现，依次校验实际 Hook 路由、当前源码/Extension/Project 身份、
计划人工批准及源码兼容、修订基线与工作图、完整计数和干预历史、注册产物绑定、真实调度选择、
续接输入、结果合同以及首批 packet/prompt 编译，最后复核项目源码。历史计数检查逐条验证 Authority，
只保留判定所需索引，避免全量历史同时驻留内存。

报告是 `implementation-preparation/1`，`preparationReady=true` 仅证明当时准备链通过。
它不会创建 Run、Dispatch、Lease、命令 admission 或执行授权，不调用 Agent 或 Gate；
允许准备控制根内的快照 Evidence 和输入文件，不改业务源码。它不是 `ExecutionReadinessReport`，
不能代替用户新命令、该命令内的原生 Host 探针、原子写入探针及正式 readiness。
已有活动 Run、停止状态或需命令 Decision 的 Profile 必须先按其正式恢复边界处理，检查入口不能清除它们。

完成绑定后，用同一个 manifest 读取 source-link Extension，并固定当前源码身份：

```text
agent-harness workflow list --project <project-id> --development-manifest <manifest.json>
agent-harness lifecycle plan --input <request.json> --development-manifest <manifest.json>
agent-harness lifecycle preflight --plan <plan.json> --development-manifest <manifest.json>
```

`--development-manifest` 仅用于只读检查、计划和预检；控制根、数据根和源码摘要必须与 manifest 一致。预检会单独验证当前动作所需的可见宿主能力。缺少可信 Host Adapter 时，返回 `executionReady=false` 和 `VISIBLE_AGENT_HOST_COORDINATOR_UNAVAILABLE`，不会创建 Run。独立 CLI 不能用此参数启动 Agent；实际执行仍需满足 Operator Contract 的可信宿主回调。
预检默认会在独立控制根内做原子写入探针；需要纯只读诊断时可加 `--no-write-probe`，但这样的报告不能用于启动 Run。

本地调试的源码绑定、计划和合成闭环可以独立验收；真实 Codex 插件安装另行验收。原生 Agent 的 Host 回执属于本地执行准出条件，不能因跳过打包而省略。合成闭环不构成真实业务质量准出。

## Codex 本地源码执行入口

本地 Hook 的配置文件、信任记录和静态绑定检查都不是当前任务收到 `additionalContext` 的证明。交付验收必须在新 Codex 任务中提交查询动作 `h:local where <别名>`，检查当次 Hook 输出确实进入该 turn；绑定过期时该查询仍可能触发文档所述的 H0–H3 自动同步。随后用独立测试目标核对状态改变命令的第一步是绑定 Coordinator，而不是业务脚本。若本次 `h:local` 没有可信 `coordinationIntent`，立即停止业务工具调用并报告宿主入口故障，不能手工实现、构建或重新拼装命令。此检查不启动真实业务 `implement` Run。

`source-link` 的计划命令不注入 Host Adapter。真实 Codex Agent 执行由当前任务直接运行源码 Coordinator；项目 Hook 的命令前缀是 `h:local`，与安装态 `h:<别名>` 区分。开发态 Host 交换从当前 Codex session 的宿主 rollout 中读取原生 `function_call` 和 `function_call_output`，按 session、工作目录、工具名、参数摘要、调用 ID 与 Turn ID 绑定请求和结果。该路径不依赖项目 Hook 投递。rollout 与 `state_5.sqlite` 属于 Codex 当前宿主的内部格式；格式变更时交换层应拒绝执行，重新验证适配器后才能继续。

源码 Coordinator 发出 spawn 时同时发出 `codex-visible-host-spawn-claim`。协调任务核对两条消息的会话与请求摘要，在原项目目录用通知中的入口领取一次，再立即执行原样的原生调用。领取核验活动命令、进程、工作目录、时限及一次性状态。达初次回执时限后，协调器对同一请求补一个有界窗口。尚未领取时可继续领取，已领取时只读取同一游标的原生回执。核验成功后沿用原派发创建 Lease；诊断、重复提醒、迟到或未领取的调用都不会产生可用的 spawn Receipt。

本地 Hook 在已绑定数据根的 `visible-intents/` 保存经校验的意图，并把 `coordinationIntent` 缩成 `ref.` 引用。Coordinator 仍逐项校验原意图的摘要、命令 ID、会话、期限及 Release 身份。操作人将引用作为单一 `--intent` 参数原样传递，允许的同意图重试也复用这一个值；不再手工复制很长的 base64 意图。启动前用真正的带输出捕获子进程探针，例如 `node -e "require('node:child_process').execFileSync(process.execPath,['--version'],{stdio:'pipe'})"`。若返回 `EPERM`，第一次启动 Coordinator 就对精确命令申请窄范围沙箱提权。

先用 `dev execute` 的 `hostBinding` 回执和 development manifest 配置本地绑定。以下路径全部是绝对路径；`--plugin-root` 仅是控制根内的本地绑定目录，不是插件安装目录：

```text
node <Harness源码根>/integrations/codex/agent-harness-codex/scripts/configure-bindings.mjs \
  --plugin-root <Harness数据根>/development/local-codex \
  --control-root <Harness源码根> \
  --entrypoint bin/agent-harness.mjs \
  --data-root <Harness数据根> \
  --development-manifest <development-manifest.json> \
  --project '<alias>|<projectId>|<profileId>|<extensionId>|<项目绝对根>' \
  --workflow '<alias>|<workflowId>|<version>|<artifactDigest>|<profileId>|<extensionId>'

node <Harness源码根>/integrations/codex/agent-harness-codex/scripts/local-source-host-probe.mjs \
  --bindings-dir <Harness数据根>/development/local-codex/.plugin-data
```

每次启动 source-link Coordinator 前先通过当前 session 的短探针；未设置 `CODEX_SESSION_ID` 时，显式传入已核验的 `--session-id <current-session-id>`。短探针发出一次 `codex-visible-host-request`，由当前 Codex 任务调用其中指定的原生 `collaboration.list_agents`。Coordinator 自动读取宿主 rollout 中匹配的调用和输出，写入带摘要的 Host Receipt，探针返回 `ok: true` 才算通过。不要手写 Host response，也不要把终端输出转录成回执。短探针不创建 Run、不派发开发 Agent。

若探针立即返回 `CODEX_ROLLOUT_DATABASE_UNAVAILABLE`，只针对这条官方探针命令申请窄范围沙箱提权并复验。通过后，首次启动已绑定 Coordinator 时沿用这一执行权限，避免先在已确认失败的沙箱内启动；不得因此重复启动退出的 Coordinator、重建命令意图或改用 CLI Agent。原生回执超时等其他错误不能通过此规则自动重试。

开发 Harness 本身时，可复用已经登记的 Harness 桌面项目做只读短探针，并在独立合成项目上验证生命周期。Harness 根任务不启动 Harness 对自身的 Run。业务项目只需保持已审核的 Project Descriptor 与源码绑定；不必为本地源码执行复制 Harness 文件到业务仓。

探针通过后，用明确的别名、动作和目标生成当前 session 的执行意图：

```text
node <Harness源码根>/integrations/codex/agent-harness-codex/scripts/local-source-lifecycle-intent.mjs \
  --bindings-dir <Harness数据根>/development/local-codex/.plugin-data \
  --alias <项目别名> --action quality --target <版本> [--preset repair-known]
```

入口核验绑定、Git 工作区身份、Workflow 与当前源码摘要，返回 `coordinatorEntrypoint` 和 `coordinationIntent`。在同一 Codex 任务中先调用 `node <coordinatorEntrypoint> --intent <coordinationIntent> --preflight-only` 可执行只读动作预检，不创建或终结 Run；若旧质量 Run 必须先终结，预检返回该阻断而不写入 Authority，正式命令在核实身份与活跃执行状态后完成终结并为新计划预检。确认预检通过并决定启动后，再用新生成的意图调用 `node <coordinatorEntrypoint> --intent <coordinationIntent>` 一次，保持终端可观察，并依次执行 Coordinator 发出的原生 collaboration 请求。流程切换、复审和恢复通过当前 Coordinator 与 Run Authority 推进，不重复发送 `h:...` 或再次启动生命周期 Coordinator。`spawn_agent` 的 `message` 必须逐字使用请求中的完整生成 Prompt；不要缩写或用路径引用代替。仅在动作预检返回 `executionReady: true` 后 Coordinator 才创建 Run。审查发现问题时，按配置的复审预算处理修复、复审和 Gate，直到 `closed` 或明确的 `attention-required`。

也可以在业务项目的 `.codex/hooks.json` 中配置由 `local-source-hook.mjs --print-config <绑定目录>` 生成的 `UserPromptSubmit` Hook。项目 Hook 只保存指向 Harness 源码和外部数据根的命令，项目仓库不保存 Harness 实现或运行状态。经 Codex 审核并信任该项目 Hook 后，在绑定的项目任务中发送 `h:local engine quality V3.8.4`。Hook 校验到 source-link 源码或绑定摘要过期时，只在进程实际工作目录与已绑定项目 checkout 一致的情况下自动执行 `dev sync`，重新验证绑定后继续解析原命令；H4 或同步失败时返回 Codex `decision:block`，不生成执行意图。已识别的本地质量命令若无法生成可信 Coordinator 意图，也会被阻断，不得用手动构建命令代替。`h:local where engine` 平时只读，但绑定过期时也会触发这次同步。安装态 Hook 忽略 `h:local`，本地 Hook 忽略安装态的 `h:engine`，安装态命令不自动同步。源码模式的原生工具回执由当前 Codex session rollout 核验，不依赖安装态 `PostToolUse` Hook。新建任务或变更 Hook 定义后需重新核对信任状态；旧 Hook 配置的 `timeout: 15` 应使用 `--print-config` 生成的 `timeout: 120` 更新。

可见 Agent Prompt 1.4 将完整的 Dispatch packet 写到控制根下的摘要绑定文件。Agent 必须读取该文件并校验精确字节的 SHA-256。读取 Coordinator 的终端请求时要给足输出预算；若输出出现截断标记，不能据此调用 `spawn_agent`。Codex 当前宿主会加密长 `spawn_agent.message`；有些宿主版本也不会在工具输出附带 `executed_tool_calls`。本地 Host 通过确定性任务名、原生调用/输出的 `call_id` 与 `turn_id`、返回的任务名和后续 Agent 可见性核验派发；若宿主提供截断元数据，则额外严格核对。Host Receipt 将证明强度标为 `host-redacted-message`，不宣称能独立复算实际 Prompt 字节；操作人仍须逐字传递生成 Prompt。字段存在但冲突、任务名错配或 Agent 不可观察时，继续拒绝绑定。

常规 `quality` 命令先修复 Authority 中证据与路径齐全的开放 Finding，再初审、修复新 Finding，并最多复审两次；当前源码干净或复审额度用尽时停止。越过本项目禁写路径的 Finding 保持开放，项目内 Finding 仍继续修复；开放项阻止准出。只想修复已有权威问题时，使用 `h:local engine quality <版本> repair-known`；它不做全面复审，只跑最终 Gate，并在 `routine-version-exit` 决定后生成注明未做全面复审的常规准出凭证。已知问题解决但原 Run 在最终 Gate 或收口阶段中断时，使用 `h:local engine quality <版本> closeout` 独立接续。它要求当前源码与最新质量 Run 一致、所有 Finding 已解决且有审查证据，不新增全面复审，不消耗复审预算；同一命令已有未完成 Run 时应继续该 Run，不能重复启动。只有 Project Descriptor 将目标列入 `majorReleaseTargets` 时，才可显式使用 `h:local engine quality <大版本> release-exhaustive`。

开发准出后使用 `h:local engine prerelease <版本>` 准备候选：版本元数据、CardWorld 自有 `release/docs-scope.json` 中全部主文档与目录的存量审计、fresh 最终 Gate 和真实 WASM 制品打包都在此阶段完成。`prerelease` 不消耗质量复审预算。候选封存并经用户审核后，从已绑定的 CardWorld checkout 提交 `h:local engine release <版本>`：Hook 将当前候选摘要和修订号固定到本次命令，Coordinator 复核批准并发布可在另一台机器核验的 Git 标签，不创建另一个 Run，也不要求用户组合 `status` 与 `promote` CLI 脚本。源码必须已提交且工作树干净，发布制品必须逐字节存在于该提交；推送或远端核验失败后，可重试同一候选的 Git 发布。Harness 源码同步引起的 Project Descriptor 重新绑定不改变已封存候选。

同一 Git 仓库包含多个独立项目时，Codex 可能只加载仓库根的 `.codex/hooks.json`。此时保留根 Hook 命令，并在其默认绑定目录配置 `project-routes.json`：运行 `node <Harness源码根>/integrations/codex/agent-harness-codex/scripts/configure-local-routes.mjs --bindings-dir <根项目绑定目录> --route '<根别名>|<根项目ID>|<根项目checkout>|<根绑定目录>' --route '<子别名>|<子项目ID>|<子项目checkout>|<子绑定目录>'`。配置器核对各项目 `harness.json`、外部绑定和控制根，并固定配置摘要。Hook 从本次工作目录向 Git 根查找最近的 `harness.json`，按命令别名选择已注册的绑定；子项目内显式指定根别名时继续向上查找。配置缺失、漂移或身份冲突时阻断，绝不执行子项目 Hook 文件。没有路由索引时仍使用原单项目绑定。路由索引只存放在外部 Harness 数据根，不写入业务仓库。更新项目配置或绑定后须重新生成索引并核验 Hook 输出；仅看到 `/hooks` 列表或信任记录不等于当前任务收到 `additionalContext`。

### 本地故障的分级与接续

所有 source-link Workflow 共用故障处置规则，先区分问题来源和 P0–P3 严重度，再根据**实际补丁文件**判定下表的 H0–H4 影响等级。Host 回执失配属于 Harness 宿主集成故障，初判 P1；涉及 `integrations/codex/` 的修复为 H3。未知错误标为来源未定，P1 只是待复核的保守初判；先核查证据，不能自动登记为 Harness 缺陷。Gate 失败属于项目结果，也不能自动登记为 Harness 缺陷。

“单次启动”只约束生命周期命令和 Coordinator 的启动次数；当前 Coordinator 必须通过 Authority 内部处理可恢复的结果拒绝、续接和 Gate 重试。可信 Host 观察到的 Profile 结果拒绝应作为失败 Submission 记录，并按 Feature 预算重新派发。收口只读取 Feature 当前绑定的 Submission，不把较早的失败尝试当作最终结果。若 Coordinator 因 Harness 缺陷退出，按下述 P/H 分级执行内部恢复；不能以再次请求用户发 `h:local` 或逐步授权代替恢复操作。

| 严重度 | 初判处置 |
|:---|:---|
| P0 | Authority 完整性异常：保留现场，先核验状态与迁移方案。 |
| P1 | 宿主调用/Host Effect 异常，或来源未定的保守初判：有未决 Effect 时先隔离和核验，再查明来源。 |
| P2 | 绑定、环境、Gate 或不兼容补丁：按具体来源修复；Gate 失败仍是项目结果。 |
| P3 | 本地命令语法或初始化用法：更正命令后重新提交。 |

本地 Coordinator 在异常时保留 `codex-visible-lifecycle-error` 事件并附加 `incident`；`attention-required` 则额外输出 `codex-visible-lifecycle-incident`。两者携带错误码、阶段、Project/Workflow/目标/Run、故障 ID、初判等级、隔离状态和接续动作。活动 Host Effect 若失去可信证明，先按原 Host Adapter 合同隔离并核验；该隔离不是整个用户任务的最终结论。维护者在独立 Harness checkout 修复并验证源码，随后运行 `dev patch plan`/`dev sync`，依据 H0–H4 的处置恢复原目标。原项目 Run 不获得 Harness 源码写权限；H2/H3 不复用旧 Plan、预检或 Lease。当前用户若要求先审核实现，审核完成前不得启动替代质量 Run。

Hook 在绑定、同步或路由失败时仍用 `decision:block` 阻止无可信意图的业务命令，并在原因中输出故障等级、ID 和维护方向。这个阻断仅针对本次不可信命令；收到原因后应处理 Harness 故障，再按补丁级别完成内部接续或安全退出。不能用普通对话或业务脚本绕过 Hook。

源码 Coordinator 在创建 Run 前检查确定性进程 Gate 所需的带输出捕获子进程能力。启动前先做最小子进程探针；沙箱返回 `EPERM` 时，针对已绑定 Coordinator 的精确命令申请沙箱外执行，再以原意图启动。若预检仍返回 `LOCAL_PROCESS_GATE_HOST_UNAVAILABLE`，仅在错误事件明确给出 `retry.mode=same-intent-once`、匹配本次 `planned` 的 command/intent/plan 摘要、没有 Host 请求及预检事件且意图仍有效时，可在获准权限下一次性重启同一入口、传入原样意图。不得重新模拟用户提交 `h:...`、生成新意图、绕过 Gate 或手写 Gate 结果；权限仍不可用则停止并报告具体阻断。

隔离合成项目已通过真实 Codex Agent 的审查、P1 修复、独立复审和固定最终 Gate，并由 Authority 关闭 Run。该证据证明当前本地源码路径可完成合成质量闭环。下游项目 checkout 的对话主动发起已绑定的本地命令，不适用 Harness 对话跨项目调用下游的授权禁令；Harness 对话要调用 CardWorld 等下游真实 Run，仍需用户针对目标和动作明确授权。Coordinator 重启后的真实宿主恢复与加密 Prompt 字节级证明仍是单独的可靠性跟踪项。

若用户要求修复 Harness 并把旧 Run 退役到可重新发命令的状态，但明确不要求继续业务执行，可使用源码 Host 协调器 `visible-development-recovery.mjs --manifest <manifest.json> --run <run-id> --retire-only`。它仍须以原生 Host 观察/中断回执隔离活动 Effect、验证 H2/H3 补丁 Receipt，并通过 Kernel Authority 退役旧 Run；发出 `run-retired` 后立即停止，不执行替代 Run 的预检、启动或调度。随后由用户重新提交 `h:local ...`。

若原 Agent 已返回 `completed`，但结果因旧 Feature 路径合同被拒收，`--retire-only` 另走可信拒收收口：从原 Codex session 的 rollout 回读已签收的 `list_agents` 调用和输出，并与 Host Effect 的结果摘要、当前 H2/H3 补丁 Receipt、原 Dispatch 源快照及当前源码差异逐项核对。原结果申报路径必须仍存在于源码差异中，且至少一条被旧 Feature 合同拒绝。Harness 将原结果、拒收原因、申报路径与未申报的后续路径分别封存为 Evidence，以 expected revision 和幂等 command ID 把旧 Run 记为 `failed`、释放 Lease/Dispatch；不会创建 F-14 完成 Submission、把未申报改动归给原 Agent，或自动启动替代实施 Run。此入口仅由原项目 checkout 的对话运行；先在该 checkout 执行 `dev sync` 生成覆盖旧 Run 的当前 H3 补丁 Receipt，成功后由用户重新提交 `h:local ... replan ...`，新计划仍需独立审查与批准。

## 变化检测与应用

```text
agent-harness dev verify --manifest <manifest.json>
agent-harness dev doctor --manifest <manifest.json>
agent-harness dev patch status --manifest <manifest.json>
agent-harness dev watch --manifest <manifest.json>
agent-harness dev sync --manifest <manifest.json>
agent-harness dev recover-run --manifest <manifest.json> --run <run-id>
```

不再采用“任何变化都停止并从头开始”的绝对规则：

| 级别 | 范围 | 处置 |
|---|---|---|
| `H0` | 文档、样例、测试 | 立即记录并继续当前 Run，无需 rebind/Decision。 |
| `H1` | 只影响未来计划的 Flow graph/Node template | 本地同步后 rebind；当前 Run 的已冻结 Feature/Plan 继续，新 Run 使用新摘要。 |
| `H2` | Profile、Planner、Gate、Workflow 平台、业务变体 | 不能安全注入旧 Run；重启并新建 Run。 |
| `H3` | Application、CLI、Runtime、宿主集成 | 重启并新建 Run。 |
| `H4` | Kernel、Authority、持久化、关键 Schema、Registry/Recovery | 禁止热应用，必须显式迁移或走新 Release。 |

`dev sync` 在一个命令内生成补丁计划、应用 H0–H3 变更、按需重新绑定 Project，并刷新默认本地 Codex 绑定。它保留 expected revision、命令 ID、制品摘要和 Receipt；H4 仍禁止热应用。需要审查固定计划时，仍可使用 `dev patch plan` 与 `dev patch apply`。H1 不允许重写已派发任务；当前协调进程保持原先已加载模块，新制品摘要用于后续编译和新 Run。

H4 补丁若没有任何活动 Run，可在已绑定项目 checkout 显式执行 `agent-harness dev migrate --manifest <manifest.json> --no-active-run --command-id <稳定ID>`；补丁计划和应用时都复核零活动 Run，写入独立 `idleRebind` Receipt 并重新绑定，已终结的 Run 不被改写。有唯一闲置实施 Run 时仍使用 `--run <精确ID>` 的原迁移路线；两种参数不能同时提供。

实施 Run 尚无完成子项、但已有正式提交的部分成果时，迁移仍须封存原图、源码和部分 Submission/Evidence。替代 Run 承接全部原始计数、批准追加额度与未完成历史，并保留 scope、外部和预算阻塞；不得按“零完成项”重置额度或把阻塞改成待执行。恢复入口按批准图顺序只重开依赖已完成、证据有效且有剩余额度的可执行任务。`failed` 或 `blocked` 的 `implementation-incomplete` / `implementation-gap` 均可进入原有一次纠正重试，原返回结果和失败计数不改写。

有唯一已完成审查、修复阻塞且无活动 Lease/Dispatch 的质量 Run 时，`dev migrate --run <精确ID>` 先核对来源、源码快照、Host Effect 和 Submission Evidence，再更新 H4 绑定，并以 `development-h4-quality-restart` 将旧 Run 记为失败。旧审查和修复证据留在 Authority；下一次相同 `quality` 命令从历史问题清单开始新一轮有界审查，不继承旧 Run 的轮次。

实施 Agent 可以分批完成已批准的项目内工作。若本轮有经工作区快照核实的源码变更，但仍有项目内计划项，Agent 以 `implementation-incomplete` 返回阻塞结果；Coordinator 在同一 Run 内自动重新打开该 Feature，并让下一轮从当前源码和上次 Submission 继续。续接预算按项目内计划项计算，每项 20 轮、上限 200 轮；无源码进展、回到既有摘要、其他故障或预算耗尽时停止并报告具体阻断。跨项目集成证据、独立审查和发布批准不属于当前项目内实施 Feature 的完成条件。

若实施 Run 因 H2/H3 补丁安全退出，新 Run 仅在相同项目、相同已批准计划、相同物理 checkout 和无活动 Lease 的前提下，接受旧 Run 中摘要连续且有 Submission/Evidence 的项目内源码进展。当前工作区摘要必须恰好等于旧 Run 的最终摘要；额外手工改动继续触发源码相容性阻断。

H2/H3 导致 Coordinator 已退出时，`dev recover-run` 仅在项目 checkout 中使用当前 source-link 绑定。它核验覆盖原 Run 和活动 Lease 的补丁 Receipt、每个 Lease 对应的终态 Host Effect、原命令意图，以及同一逻辑任务的新 Plan；随后以预期 revision 将旧 Run 标记为 `superseded`。若有未决 Host Effect 或任一身份不符，它保持旧 Run 原状并返回错误。恢复命令本身不启动生命周期。

旧 Run 退役进入 Quality Target 历史后，替代 Plan 的摘要可能再次变化。可见恢复程序在未创建替代 Run 时重新校验相同逻辑任务、项目 Descriptor、源码、物理 checkout、Feature 依赖及最终门禁。没有任何已完成 Feature 的实施 Run，允许按当前 Descriptor 修复原批准计划已声明的项目内路径；新增路径必须同时属于当前实施白名单和原批准项目工作包。其他路径、跨项目范围或依赖变化仍拒绝。存在已完成工作时，必须沿用独立的封存完成证据与原图不变合同，不能用这条路径扩大权限。

独立实施工作包的 `approved-plan-binding` 输入携带 Authority 核验后的规划 Run、计划/审阅稿/源码摘要、原用户批准 Decision 和 typed plan 摘要。它随 Dispatch packet 摘要绑定，供 Agent 核对批准证据；`sourceManifest` 为空不代表缺少批准。这个输入不增加写入范围，实际路径仍以 Descriptor 和 Feature 为准。

批准提案的 `verification` 可以包含对象。完成结果的 `verificationResults[].item` 必须按完整规范化 JSON 内容匹配批准项，不能依赖进程内对象引用或属性书写顺序。JSON 往返后仍须逐项唯一覆盖；错误 producer/ref、附加字段、重复或缺失条目、错误状态、空证据及未经批准的延期继续拒绝。

可见简版派发提示与完整提示使用相同的受保护操作条件：只有 Dispatch 明确授权时才可提交、打标签、发布、删除或迁移。禁止委派及修改 Harness 控制数据的边界仍无条件生效，路径授权也不因任务描述而扩大。提示生成器补丁必须按实际 H0–H4 分类同步并签发新的派发；不得手改旧 Prompt、重放旧 Lease 或用普通消息覆盖其限制。

完成证据承接仍先重新核验当前人工批准和源码兼容性；展开替代任务图时保留已封存的批准上下文字节。当前源码摘要与兼容性评估不会改写原任务的批准来源。只有项目、规划 Run、计划、制品、原源码、typed plan 和用户 Decision 全部一致才允许承接，Kernel 继续核验完整任务图及每项 Submission/Evidence。

实施代理因中断被 preflight 隔离、ordinary resume 已废止旧 Transport 后，允许保留其未提交源码草稿。恢复器核对唯一原 Dispatch、Run 级原始快照、原生中断及再次观察回执、完整 Host 绑定和全部源路径差异；越界或来源不明的变更继续拒绝。通过后只记录带前后源码摘要和 Evidence 的 `workspace.interrupted-draft-preserved` 事件，不创建 Submission、不完成 Feature、不恢复旧 Lease。下一次派发重新验证草稿；完成证据承接仍逐项校验原图和原 Submission。该协调器补丁为 H3，经 `dev sync` 和正式开发恢复准备替代 Run。

用户只要求修复到可重新发命令时，可在项目 checkout 使用 `visible-development-recovery.mjs --manifest <manifest> --run <run-id> --prepare-only`。它完成正式退役与封存承接计划，执行带原生 Host 观察的预检，发出 `prepared` 后停止；不创建替代 Run、不派发代理、不执行实施工作。`--retire-only` 仍在退役后立即停止。

若旧 Coordinator 在状态查询时超时，而实施 Agent 已返回原生 `errored`/`failed`，H3 开发恢复先用新鲜原生观察和原 Dispatch/Prompt/结果合同收集提供方失败，通过正常 Submission 释放租约并计入失败预算，再退役旧 Run。没有源码变化的失败也须封存原终态收据、结果摘要和精确三事件事务；不会伪造源码进展或清零历史。缺失 Agent 仍走原生缺失隔离，其他阻断不按提供方失败放行。

补丁计划分别固定受影响 Run 的 Authority `revision` 与末尾 `eventSequence`。恢复事务覆盖校验分别比较两者；一次事务可能产生多个事件，不能用修订号推断事件序号。

已由原生 Host 记账的 `runtime-interrupted` 实施结果，在输入、输出及当前源码摘要相同、派发与租约均已提交、原始终态回执及 Submission/Evidence 身份逐项核验通过且预算未耗尽时，下一次 `implement` 可续接。它不完成 Feature、不重置额度、不接受未归属源码草稿，也不放行权限、外部依赖或合同错误。修改该恢复策略属于 H3；旧绑定仍先经 `dev sync` 和上述 `--prepare-only` 准备替代 Plan，不能把新策略注入旧 Lease。

已提交的 `environment-blocker` 不会因重发实施命令而自动重开。环境修复后，H3 开发恢复可用 `--prepare-only --environment-review <json>` 复核。输入为 `kind=environment-blocker-review`、`actor=operator`，并固定 `projectId/runId/featureId/expectedRevision/submissionDigest/sourceDigest/blockerDigest` 及 `executables`。工具路径须恰好覆盖原 Submission 的 `deliveryPrerequisites[].affectedPaths`；程序只对这些物理可执行文件执行固定 `--version`，不接受自定义参数或 shell。它验证原 Evidence、剩余额度及当前源码，现场捕获成功输出和工具 hash，再以 Evidence 封存到旧 Run 的完成承接记录。失败、身份或源码漂移均不退役；未完成工作不提升为完成，预算历史不重置。这里只支持有已完成实施前缀的 H3 恢复；没有真实补丁收据时不得虚构补丁或直接改 Authority。

旧 Agent 已从原生列表消失时，单次 `not-observed` 不能证明其已收敛。新预检对具有原 canonical identity 的 Effect 执行原生观察、精确目标中断（须返回 `not_found`）和再次观察，记录 `absent-after-interrupt`。已被旧预检封存为 `not-observed` 的记录，由上述开发恢复入口在核验当前补丁收据和原 Dispatch 后补齐同一证据链；保留原 Effect 摘要、修订及原观察，不重新开放终态 Transport。缺少任一回执、目标重现或身份失配均拒绝。源码草稿恢复接受身份绑定的这类缺失证明、原生中断证明或已观察终态证明，仍不产生完成 Submission。

项目对话仍在当前 Codex 会话、原命令允许内部接续且旧 Agent 无法通过原 Coordinator 观察时，可运行 `integrations/codex/agent-harness-codex/scripts/visible-development-recovery.mjs --manifest <manifest> --run <run-id>`。它先用原 Run 与补丁 Receipt 验证替代 Plan，再通过当前会话原生 `list_agents`、`interrupt_agent` 和再次 `list_agents` 为缺失 Agent 建立身份绑定的隔离证据；不把缺失的 Agent 文本冒充 Submission。随后调用 `dev recover-run` 的同一校验逻辑，启动原 action/target 的替代 Plan，并让新 Agent 从现有源码重新验证未提交改动。任一步身份、来源或宿主收据不可验证时停止，保留 Authority 供诊断。

规划或 Replan 在写入草稿后中断时，恢复仍要求覆盖该 Run 的真实 H2/H3 补丁收据；不能伪造补丁来解除租约。恢复器原样保留 Authority 中的 `requestedPreset` 和动态 selector，核对中断 Dispatch 的来源快照及当前文件差异。只有原规划 Feature 允许且不触及禁写路径的草稿可作为替代 Run 的未接收输入；来源摘要、工作区、变更单、基础规划/只读复审范围及批准门禁必须一致。多轮修订 Feature 留在旧 Run 审计中，不将完成标记或未接收的 JSON 提升为 Submission。隔离旧 Host Effect 后封存草稿证据，通过 Kernel 退役旧 Run，再由新规划 Agent 核验现有文件并独立复审。恢复程序也输出 `plan-review-ready` 及完整制品身份，人工批准仍单独进行。

## generation 与回滚

验证输出遇到链接导致原生完成结果未被接收时，`visible-development-recovery.mjs --retire-only` 可在真实 H3 补丁同步后处理该闲置边界。程序重新核验原生 rollout、原 Dispatch/Lease、结果摘要、源码差异及固定检查的实际输出链接；结构检查先于内容哈希，并持续报告检查进度。它封存原结果与完整观察快照，通过既有退役事务释放旧 Lease，不生成完成 Submission，不改变预算或旧完成项，不删除缓存或放行链接。后续 Amend 只把完全归属原结果、无额外未知修改的快照作为待复验草稿输入；原 Authority 来源身份保留。验证输出应在新批准计划中限定到检查专有产物，不能把共享缓存根作为证明目录。

### 已批准规划的收口修复

`dev plan-closeout --manifest <绑定> --run <规划 Run> --repair <修复输入.json> --expected-revision <当前修订> --command-id <稳定 ID> [--check]` 仅修复已完成规划的控制投影，不启动或恢复 Feature，不复用旧 Lease、预检或 Runtime Receipt。它要求从登记项目 checkout 发起，全部 Feature 均为已完成的规划/只读复审，当前谱系及精确计划/Markdown 摘要匹配既存用户批准，无活动 Lease 或待处理 Dispatch。H2/H3 同步后的未来执行仍必须创建新的 Plan/Run；此入口不能接续旧 Feature，也不转移旧批准到新 Run。

修复输入包含 `kind: "reviewed-plan-closeout-repair"`、`actor: "operator"`、`projectId`、`runId`、`planDigest`、`artifactDigest` 和 `legacyAssessments`。常规复审通过 `resolvedFindings` 及同 ID 的有证据检查点逐项关闭问题；“审查通过”不自动关闭遗留 Finding。旧版非结构化结论的每项 assessment 必须包含 Finding `id`、后续 `reviewSubmissionId`、原文 `quotedAssessment`、该次审查全部新阻塞 ID `supersededBy` 及具体 `summary`。恢复器核验派生关系、原始 Submission/内容寻址 Evidence、最终复审逐项关闭全部后继阻塞后，通过 Kernel 记录分项 resolution。不能从缺失的 Agent 结果或状态字符串生成结论。

归档替换仅接受同项目/目标的已审查旧 Run 按现版或已知旧版生成器得到的精确字节；手工修改、其他项目和未知格式仍拒绝。旧 Run、Submission 与封存制品保留。项目来源只能无变化或仅变化为精确的新归档。`--check` 不写文件或 Authority；返回的 `implementationPlanReady` 只认证已关闭计划、批准、来源及归档前置条件，不代替下一条用户命令的实时 Host/进程执行预检。操作按当前 revision 和稳定 command ID 可恢复，重复收口不重复写批准或启动工作。

```text
agent-harness dev generations --manifest <manifest.json>
agent-harness dev patch rollback --manifest <manifest.json> --target-manifest <generation-manifest.json> --command-id rollback-001 --decision ./decision.json
```

Runtime generation 位于 Harness 控制根。Rollback 只切换已验证绑定，要求 checkout 已恢复到目标摘要；工具不会擅自改业务代码或 Harness 源码。

## 修复权限边界

原生 rollout 定位只读查询 Codex SQLite 中当前逻辑 session 的 `rollout_path`。Codex 续接可能切换到新的分页文件，原始 UUIDv7 日期目录下的旧文件及其 `session_meta` 只能证明历史身份，不能证明当前写入位置。原有“SQLite 不可读就按 UUID 日期定位旧文件”的降级已撤销：`SQLITE_CANTOPEN`（14）立即返回 `CODEX_ROLLOUT_DATABASE_UNAVAILABLE`，在发出 Host 请求、等待回执和创建 Run 之前停止；其他数据库错误保留原错误，可读取但缺失/不匹配的记录仍阻断。恢复路径是上述官方短探针的窄范围沙箱提权，只读取得当前数据库指向，不扫描其他 session、不复制数据库、不修改 Codex 数据。后续请求/调用/输出身份核验继续生效。下一次用户命令仍由 Hook 固定新的源码摘要和意图。

项目 Run 始终只能写其执行目标，不能同时获得 Harness 源码写权限。维护者可以在独立 Harness maintenance 上下文修复源码，再生成 patch plan；H0/H1 按上表继续，H2–H4 必须停止旧执行路径。不得沿用已经失效的 Plan、预检、Lease 或 Runtime Receipt。

source-link Receipt 带开发态标记，不能作为正式发布、签名或生产 cutover 证据；也不能自动提交、发布、删除或迁移旧 Harness。

## 实施续接的推进粒度

实施以完整 Feature 为执行单元，Feature 内的 Step 默认由同一 Agent 串行完成。续接上下文要求将相关未完成验收义务及其 owner 依赖成组推进；存在多个可执行的相关义务时，在同一会话连续处理。完成一个小修复、单个证书或一轮测试，都不是主动结束本轮的理由；完成内部批次后仍继续当前 Feature。

局部实现检查点用于不可避免的交接。遇到具体权限、环境、范围、外部前置条件，或实际宿主、Runtime、上下文限制导致无法继续时，报告准确的停止约束及证据、原定验收批次、实际关闭的义务和下一项可执行动作。不得把“还有代码或证书未完成”“任务较大”或自行设定的批次结束当作阻断。

外部前置条件按已批准计划的 `requiredBefore` 动作生效。例如，下游签收是旧实现移除的前置条件时，仍须保留旧实现与未完成验收，同时继续不依赖该签收的本项目目标、接线和证书开发。不得伪造签收或扩大跨项目写权限。只有确切的下一项动作被前置条件阻止且已无可行独立工作时，才返回纯外部阻断；不得自行改变已批准的前置条件。新派发携带原样的摘要绑定前置条件，并以部分实现检查点选择下一开发目标；这些检查点不构成聚合验收或旧源码退出证明。

H3 恢复已批准的修订计划时，原修订继承基线使用首次批准实施启动的内容寻址快照重新验证；当前工作区仍须精确匹配封存替代计划，实施源码进展仍须通过来源兼容性和完成证据承接校验。不得把实施后的源码重新当作“只允许规划制品变化”的修订准备快照，也不得跳过原修订证据、用户批准、来源摘要或 Feature 图的核验。

每次实质修改后执行必要的聚焦检查；完整复验在源码稳定的验收批次或 Feature 边界集中执行。批准的验证合同要求更早执行、出现新失败或后续修改使旧证据失效时，仍须及时复验。最终验收证据绑定最终源码，全部强制检查和覆盖要求保留。

上述完整 Feature 同会话及连通闭包规则只适用于既有不可变 v1 计划。新批准的 [`bounded-delivery/2`](bounded-delivery.md) 预先规划适中批次，编译为多个独立原生 Agent 调度单元，原 Feature 保留最终收口。不得把旧规则套到新批次，也不得仅凭共享文件把全部义务塞入同一会话。路径、外部退出条件、真实证据和共享预算保护继续保留，业务 Replan 不作为常规操作。

新策略的 `workBatch` 固定本批目标、义务、规模与检查，完成后可正常交接。Harness 执行并封存实际检查，最终收口核对当前输入与上游证明并强制新验。候选、历史检查点和局部源码进展均不等于完整验收。H4 若后续应修订，可使用 `dev migrate ... --for-amend <登记变更>` 先验证并冻结旧 Run，只准备 Amend 入口，不启动旧计划替代实施。

本地实现缺口的识别统一覆盖 `failed`/`blocked` 与 `implementation-incomplete`/`implementation-gap`，且 blocker 必须是 `implementation` 或 `implementation-gap`。续接和单次有界纠偏仍要求封存 Evidence 及原记账预算未耗尽，不改写原生结果或重置原预算键。重复零碎交付检查使用相同识别规则；同一已批准批次内不能靠更换上述返回形式逃过规模审查。范围、外部前置、环境、容量及审批阻断仍各自遵循原证据和权限规则。

多次补丁承接后，来源兼容性从原批准启动快照开始，沿摘要绑定的入站 carry-over 逐段验证各 Run 的本地 Submission。每段必须匹配父 Run 的退休声明、替代计划、批准身份、工作区和完整 Feature 图；单独继承的旧预算记录不构成来源桥接。当前源码仍须等于最后一段的输出摘要，不接受未记账的工作区漂移。

## 执行修复与计划修订的边界

批准计划保持不可变。确定性的执行输入绑定修正使用独立的 `verification-input-binding/1.0.0` 回执，不要求为技术路径问题重新 Amend。当前支持：检查命令的唯一 `--test NAME`、已声明且在原 Feature 路径内的 `Cargo.toml`、唯一显式 `[[test]] name/path`，共同证明缺失的约定测试路径对应现存入口。解析器有版本，原路径、实际路径、清单摘要、原/有效检查摘要随 Dispatch 封存；原命令、覆盖义务、输出目录、缓存要求、超时、权限和预算均保留。存在歧义、链接、越界或无法证明时禁止猜测，不搜索替代测试、不造占位文件。缺少必需输入时，Host 在进程和缓存使用前返回有 Evidence 的环境失败。

同一 Coordinator 遇到已记账的 `delivery-check-input-rebinding-required` 前置阻断，或后续 `implement` 续接该阻断时，先重新证明源码与绑定，再记录 `actor=harness, decision=verified` 的技术 Decision，通过 Kernel 重开原 Feature。每个 Feature 只允许一个源 Submission 使用此修复证明，中断在记录证明与重开之间可幂等恢复；新失败不能反复消费旧证明。剩余额度、原图和批准内容不变。派发后绑定身份变化时验收失败，不能静默切换入口。未解决的单项检查前置条件不应阻止本批其他可行开发。

需求、架构、消费者依赖边界、验收语义、执行命令、写入授权或预算改变，仍进入相应修订/批准流程；不能以自动修复伪造批准。新增确定性解析器应遵循同一证据与边界合同并添加正反例回归。这里的修复属于应用层 H3；source-link 同步后仍须通过正式恢复事务封存替代 Plan/Run，不热替换旧 Lease。

已登记依赖返修因项目收据读取器拒绝重开状态而停止时，授权维护可通过 `dev recover-run --verification-output-repair <json>` 的 `kind=verification-reader-source-recovery` 准备恢复。它只接收当前只读诊断明确列出、属于原检查输入且在项目允许范围内的脚本，要求 H2/H3 补丁收据、闲置 Run 和完整前后摘要；配置、合同、验收命令、固定证明和完成状态均不变。来源差异经 Evidence 封存并随正式替代计划承接，验收信用为零；维护不运行业务检查或启动生命周期。
