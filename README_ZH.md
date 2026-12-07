# pi-tmux-task

`pi-tmux-task` 是一个 Pi 扩展包，用来管理当前 Pi 对话里的后台任务。

它适合这些需要在后台持续运行的场景：

- 开发服务器；
- watch 命令；
- 较长的测试、构建或扫描；
- 持续 tail 日志；
- 等待一段时间后的结果检查；
- 并行后台子任务。

底层使用 `tmux`，但用户不需要直接管理 tmux session。正常使用方式是直接让 Pi “把这个作为后台任务运行”。

[English README](README.md)

## 功能

- **后台任务约定**：一个 Pi 对话对应一个 tmux task session，一个逻辑任务对应一个 tmux window。
- **超时自动转后台**：普通 `bash` 命令运行超过 30 秒（可通过 `autoBackgroundSeconds` 或 `PI_TMUX_AUTO_BG_SECONDS` 调整，见[配置](#配置)；设为 `0` 关闭；不作为模型可传的工具参数）会自动无缝转入当前会话的 tmux 后台任务，并保留真实 PTY——后续等待输入（如 `[y/N]`、`password:`）仍会触发通知，且可用 `tmux send-keys` 继续交互。
- **任务通知**：任务退出、响铃、等待输入或意外消失时，可以通知当前 Pi 对话。
- **任务查看与管理**：`/tmux-tasks` 可以查看任务、预览输出、清理已退出任务窗口或终止任务。
- **对话隔离**：不同 Pi 对话使用不同 task session，避免任务串到别的对话。
- **自动清理**：没有活跃任务的 session 会在安全时清理；仍在运行的任务会保留。

## 包含的资源

- **Pi extension**：`src/index.ts`
  - 覆盖 `bash` 工具，注入当前对话的 `PI_TMUX_SESSION`，并在命令超时（默认 30s）后自动转入 tmux 后台任务；
  - 轮询 tmux task 状态；
  - 推送任务事件通知；
  - 注册 `/tmux-tasks` 命令。

- **Skill**：`skills/tmux-task-manager/SKILL.md`
  - 指导 agent 判断什么时候应该使用后台任务；
  - 规定任务命名、检查、通知消费和清理方式。

- **Skill helper script**：`skills/tmux-task-manager/tmux-task-run.sh`
  - skill 内部配套脚本；
  - agent 按 skill 相对路径调用；
  - 不是面向用户的全局命令。

- **Slash command**：`/tmux-tasks`
  - 面向用户查看和管理当前 Pi 对话的后台任务。

## 使用方式

安装后，在 Pi 里直接提出后台任务需求即可：

```text
启动 dev server，放在后台跑。
```

```text
跑一下这个长测试，结束后告诉我结果。
```

```text
持续看 worker 日志，如果有错误提醒我。
```

通过原来的底部状态栏显示三项统计，例如 `tmux:5-3-1`：总数、在跑、失败；数量为零的项连同前面的短横线一起隐藏，总数为零时整项隐藏。在跑包括等待输入、发过通知及状态尚待确认的任务；失败只计入已确认以非零退出码结束的任务。前缀、总数和短横线使用与同行用量文字相同的灰色（dim），在跑数量使用黄色，失败数量使用红色，不加粗。两种终端模式都可按 **Alt+T** 打开任务面板。配合 inline metrics footer 时，全屏模式下点击 tmux 文字即可打开同一个任务面板；Pi 默认 footer 只支持文字，可用 Alt+T。展示位置由当前 footer 决定：Pi 默认 footer 使用独立状态行，inline footer 可拼在用量同一行。使用 `--no-extensions` 测试时，需额外通过 `-e` 加载原来的 inline footer 扩展，才能保留同排布局。面板内展示各任务的细分状态与完整统计，task session 不存在时概览自动隐藏。需要 Pi 1.4.0 或更新版本。

### T3 Code 状态展示

Pi 在 RPC 模式下运行时，扩展会输出带状态名称的纯文字统计，替代终端里的紧凑数字格式。T3 Code 0.1.10 会在 Pi 扩展状态区展示，比如：

```text
Pi · tmux: 5 tasks (1 input?, 1 failed, 2 running, 1 succeeded)
```

统计随每次快照更新，对话空闲时也会更新。一个 tmux 窗口算一个任务，已结束的窗口在清理前仍计入总数，不是历史执行次数。只显示非零项，顺序为：`input?`（疑似等待输入，与输入通知共用稳定提示判断）、`failed`（已确认非零退出码）、`unknown`（尚未确认 pane 状态）、`running`（存活且没有已确认的输入提示）、`succeeded`（退出码为 0，不代表业务结果已经验收）、`exited (code unknown)`（已退出，但退出码不可用）。各分类互斥，加起来等于总数。混合状态用括号包住分类、逗号分隔；只有一种状态时省略重复的总数，比如 `tmux: 2 running` 或 `tmux: 3 succeeded`。响铃继续通过事件通知反馈，不作为独立状态或未读数。没有任务或 tmux session 不存在时，状态自动清除。本次适配只提供状态文字，不包含 T3 任务面板或原生任务卡片，Pi 终端里的 footer 和任务面板保持不变。

### 任务命令（Pi 终端）

在 Pi 终端中，也可以通过命令查看当前对话的后台任务：

```text
/tmux-tasks
```

清理已退出的任务窗口：

```text
/tmux-tasks prune-dead
```

终止当前对话的全部后台任务：

```text
/tmux-tasks kill-all
```

## 配置

扩展读取自己的 `tmux-task.json`（不是 Pi 的 `settings.json`），两个位置都可选：

- 全局：`~/.pi/agent/tmux-task.json`（Pi 的 agent 目录，遵循 `PI_CODING_AGENT_DIR`）；
- 项目：启动 Pi 的目录下的 `.pi/tmux-task.json`。与 Pi 其他项目级配置一样，只有受信任的项目才会读取；未受信任项目中的文件会被忽略并给出警告。

```json
{
  "notificationDelivery": "steer",
  "autoBackgroundSeconds": 60
}
```

| 字段 | 环境变量 | 默认值 | 含义 |
|---|---|---|---|
| `notificationDelivery` | `PI_TMUX_NOTIFICATION_DELIVERY` | `followUp` | agent 忙碌时任务通知何时送达（见下文）。两种取值都会唤醒空闲的 agent。 |
| `autoBackgroundSeconds` | `PI_TMUX_AUTO_BG_SECONDS` | `30` | `bash` 调用运行超过多少秒后转入后台任务；`0` 表示关闭。 |

每个字段独立按优先级取值：环境变量 > 项目文件 > 全局文件 > 默认值。缺少字段或内容为 `{}` 时继承下一层。JSON 错误、未知字段或非法取值会给出带文件路径（或变量名）的警告并被忽略，其余有效值照常生效。配置文件在会话启动和 `/reload` 时读取；环境变量在使用时读取。

Pi 正在工作时的通知时机：

- `followUp`：当前 agent 工具链将要结束（没有更多工具调用）时送达。
- `steer`：当前 assistant 回合的工具批次执行完、下一次模型调用之前送达。不会打断 token 流或正在运行的命令，但 agent 会在任务进行中就看到通知。

不提供 `nextTurn`，因为它不会唤醒 agent。修改时机不会撤回已经排队的通知。

## 安装

```bash
pi install npm:pi-tmux-task
```

指定版本：

```bash
pi install npm:pi-tmux-task@0.2.0
```

项目本地安装：

```bash
pi install -l npm:pi-tmux-task
```

临时试用一次：

```bash
pi -e npm:pi-tmux-task
```

需要系统中已有 `tmux`。

## 文档

- [Architecture and lifecycle](docs/architecture.md)
- [Task event flow](docs/tmux-task-event-flow.md)

## Development

```bash
npm install
npm run check
```

Pi 直接加载 TypeScript extension source，没有单独 build 步骤。

测试 T3 状态展示时，单独打开 `test/t3-demo` 工作目录即可，不需要修改正常项目或用户配置。操作步骤见 [Manual T3 status test](docs/t3-testing.md)。

## License

MIT. See [LICENSE](LICENSE).
