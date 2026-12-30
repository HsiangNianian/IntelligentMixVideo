# 视频合成接口文档

本文按当前 `router.py`、`schema.py`、`segmented.py` 和 `service.py` 实现整理，更新日期为 2026-12-22。

## 1. 接口概览

基础地址示例：`http://服务器IP:20070`。JSON 请求使用 `Content-Type: application/json`。

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| POST | `/api/v1/video-compositions` | 创建异步合成任务 |
| POST | `/api/v1/video-compositions/segmented` | 用已准备的片头、素材组和片尾创建 ME / TC 混剪任务 |
| POST | `/api/v1/video-compositions/playground` | 复用固定中英样本，按新模板创建合成任务 |
| POST | `/api/v1/video-compositions/overlays` | 上传端侧渲染的透明 WebM，无损重封装并发布至 ZOS 返回 `overlayUrl` |
| POST | `/api/v1/video-compositions/materials/check` | 按 SHA-256 批量检查镜头素材是否已在 ZOS 存在（零流量秒传） |
| POST | `/api/v1/video-compositions/materials` | 上传本地镜头视频/图片至 ZOS，按内容哈希自动去重复用 |
| POST | `/api/v1/video-compositions/tts` | 调用千问 `qwen3-tts-flash` 按分镜时长合成配音并去重发布至 ZOS 返回 `audioUrl` |
| POST | `/api/v1/video-compositions/storyboard-subtitles` | 按模板和分镜时长生成端侧字幕时间轴与高亮词 |
| GET | `/api/v1/video-compositions/{taskId}` | 查询状态和成片地址 |
| GET | `/api/v1/video-compositions/{taskId}/logs?module=...` | 按模块读取本机任务日志或全部错误详情 |
| POST | `/api/v1/video-compositions/{taskId}/segment-match-callback?token=...` | 素材库向 IMV 回传匹配结果 |

当前模块没有任务列表、取消、删除、重新执行失败任务或重新发送最终通知接口。普通合成、分段混剪和操练场均支持可选的 `requestId`。响应丢失时可用同一 ID 和相同请求体找回原任务，未提供 ID 时重复 POST 会创建新任务。

创建任务后保存返回的任务 ID，接收最终通知或查询任务取得视频地址。普通入口根据原始 `text`／`copy` 和顶层 `audioUrl` 判断模式，分段入口固定为 `segmented`。两者共用模板、IMS、ZOS、查询和通知。`compositionMode` 是内部字段，调用方不能覆盖。

### 分镜字幕

端侧渲染透明层前向 `POST /api/v1/video-compositions/storyboard-subtitles` 提交 `styleId`、可选的 `title` 和与配音相同的 `shots`。返回的 `cues` 使用从零开始的 `shotIndex` 和整片绝对秒数，包含 `startSeconds`、不含 `endSeconds`。静音镜头保留时长。整笔金额放不下一行或镜内可导出的帧数少于字幕条数时，接口在提词前返回 422。

`templateRevision` 是模板更新时间。同一字效 ID 覆盖发布时，这个时间可能不变。复用字幕和透明层前须核对 `styleId`、`title`、有序的逐镜文案和时长，以及 `layoutRevision`。后者包含模板版本、字效发布版本、画布和实测单行容量。任一项变化时须重新生成。

### ME / TC 分段混剪

`POST /api/v1/video-compositions/segmented` 一次提交已生成的头尾视频、各段配音和已选素材。沿用普通受理响应、`Location`、查询、终态回调及可选的 `X-IMS-Config` 请求头。示例中的地址和模板 ID 需替换为可用值。

```json
{
  "styleId": "11111111-1111-4111-8111-111111111111",
  "materialEditType": 4,
  "title": "早餐搭配",
  "openVideo": "https://media.example.com/open.mp4",
  "openAudio": "https://media.example.com/open.wav",
  "openingCopy": "今天做一份早餐。",
  "subdivisions": [
    {
      "subdivisionCopy": "先烤面包。",
      "subdivisionAudioUrl": "https://media.example.com/toast.wav",
      "duration": 3,
      "materials": [
        {"materialUrl": "https://media.example.com/bread.mp4", "duration": 0},
        {"materialUrl": "https://media.example.com/oven.mp4", "duration": 5}
      ]
    },
    {
      "subdivisionCopy": "再加一杯牛奶。",
      "subdivisionAudioUrl": "https://media.example.com/milk.wav",
      "materials": [{"materialUrl": "https://media.example.com/milk.mp4"}]
    }
  ],
  "endVideo": "https://media.example.com/end.mp4",
  "endAudio": "https://media.example.com/end.wav",
  "endingCopy": "开动吧！",
  "keyWords": ["面包", "牛奶"],
  "backgroundMusic": "https://media.example.com/music.mp3",
  "callbackUrl": "https://business.example.com/result"
}
```

- 可选 `requestId` 为 UUID。重试时使用相同的 ID 和 JSON 请求体，返回原任务 ID 与 `Location`，无需重新解析模板映射，也不重复合成或通知。同键换输入返回 409。请求头不参与比对，重试不替换首次绑定的凭据。不带 ID 时每次创建新任务。
- `materialEditType` 缺省或为 `3` 时走 ME，保留静态标题、字幕样式与上下蒙版。`4` 走 TC，按选定模板启用 IMS 动画、转场、滤镜、特效及 Remotion 叠加。两者使用相同的画面和配音时序。上游共用的 `agentType` 不参与判断。
- `styleId` 必填。可直接传已保存的 IMV 模板 UUID。兼容旧的 24 位十六进制样式 ID 时，服务端在 `server/.env` 设置 `IMV_SEGMENTED_STYLE_MAP={"0123456789abcdef01234567":"11111111-1111-4111-8111-111111111111"}` 并重启。映射在受理时固定，找不到映射返回 422，映射配置无效返回 503。
- 头尾四个音视频地址必填。`subdivisions` 为 1 至 100 组。每组必填 `subdivisionCopy`、`subdivisionAudioUrl` 和 1 至 50 项 `materials`，所有中段合计最多 500 项，包含备用素材。每组文案去掉空白与标点后须有正文。超限或无正文时返回 422，不创建任务。各段实际配音依次放在同一条音轨，所有视频静音。兼容包的顶层 `audioUrl` 被忽略。可选 `backgroundMusic` 为音乐直链，按 0.1 音量循环铺满全片。
- 分段媒体与回调须使用公网 HTTP(S) 直链。非公网 IP 字面量及 localhost 在受理时返回 422。服务端探测音视频和投递回调时检查所有解析地址，只直连校验过的公网地址，禁用环境代理和重定向。回调投递失败仍按原策略重试。图片和背景音乐由 IMS 读取。
- 探测时逐个完整下载实际用到的配音与视频，每个文件最多 512 MiB。临时文件仅交给支持 `fd` 协议的 FFprobe，下载与探测共用单文件 `COMPOSITION_HTTP_TIMEOUT_SECONDS` 预算，处理结束即清理。可用 `ffprobe -protocols` 查看本机支持的协议。
- `openingCopy`、`endingCopy` 可选。旧包带完整 `copy` 且缺任一头尾文案时，需要全部 `subdivisionCopy` 顺序拼接后在 `copy` 中连续且唯一出现，从前后缀补齐缺项。找不到或存在多个匹配起点（包括重叠匹配）均返回 422。没有 `copy` 时缺文案的头尾只放音画。每段内部换行合为空格，段间使用换行分隔，合计最多 20000 字符。标题 `title`、关键词数组 `keyWords` 和 `callbackUrl` 可选。省略标题时跳过中英文标题及其字效。
- 组内按传入顺序从源零点播放，超长时裁到本段配音结束。剩余缺口不超过 0.2 秒就停止读取后续素材，避免闪切。素材 `materialUrl` 必填，`type` 默认为 `video`。分组和视频的 `duration` 只作参考，允许 0，均以 FFprobe 实测为准。显式 `type: "image"` 的图片按 `duration` 秒显示，缺省或 0 时为 3 秒。
- 配音取首条音轨的 `duration`，缺失时读取该轨的 `DURATION` 标签并扣除起始偏移。两者都缺失时，只有在确认文件仅含该音轨时才使用容器总时长。配音或视频无法探测时分别报 `audio_probe_failed` 或 `material_probe_failed`。
- 每段配音时长向下取整至毫秒，组内视频优先用原始时间基计算时长，按组累计后将切镜位置取到微秒。画面不足按下表补齐，不缩短配音、不借用其他组。探测失败仍会结束任务，通过查询和可选回调报告，不提交 IMS。
- 后端跳过 ASR 和素材召回。按段内正文字符分配配音时间，组首标点留在本组，保留切句、模型提词及模板需要的翻译。每条字幕优先使用 `keyWords` 中在本条原文最先出现的合格词，未命中则用模型结果。字幕显示按输出帧率对齐。

ME 与 TC 共用下列规则，无需新增参数。中段缺口超过 0.2 秒且组内还有素材时，继续按顺序取用。用完后只处理最后一条素材。

| 画面与配音的差额 | 处理方式 |
| --- | --- |
| 片头、片尾短于对应配音 | 保持原速，定格末帧至配音结束，避免重复口型 |
| 中段剩余缺口 ≤ 0.2 秒 | 定格当前视频末帧，跳过未使用的素材 |
| 中段用尽，0.2 秒 < 缺口 ≤ 1 秒 | 慢放末条视频，速率为源时长除以补齐后的镜头时长 |
| 中段用尽，缺口 > 1 秒 | 从零点循环本组最后一条视频，最后一次按需裁短。循环后剩余不超过 0.2 秒时定格补齐 |
| 需要补齐的画面是图片 | 直接延长该图片的显示时长 |

例如中段配音 5.199 秒，前两条视频分别为 3 秒和 2.1 秒。第二条视频的末帧保持 0.099 秒，无需读取第三条备用视频。

[IMS 视频速率](https://help.aliyun.com/zh/ims/developer-reference/timeline-configuration-description)最低为 0.1 倍，恰好达到下限时仍慢放。所需速率更低、循环源短于一帧，或单次任务已额外展开 500 个循环片段时，剩余缺口改用定格。循环接缝不参与转场选点。[IMS 静帧](https://help.aliyun.com/zh/ims/developer-reference/effect-configuration-description)所在镜头两侧跳过原生转场，不占用转场间隔，也不推进顺序候选。Remotion 叠加仍按模板处理。任务恢复沿用已保存的画面、配音和补时计划。

升级期间，分段任务的创建与查询应路由到新版服务。分段任务在数据库中使用带 `seg_` 前缀的状态，旧版调度器不会领取这些任务或通知。对外仍返回普通任务状态。回滚前应先停收分段请求，并等已受理的分段任务和通知处理完毕。

### 操练场

`POST /api/v1/video-compositions/playground` 接受 `mode`、`styleId` 和可选的 `requestId` UUID：

```json
{"mode": "standard", "styleId": "586bc044-758a-4494-9caf-8f5ce4876d42", "requestId": "e6ff6792-747b-4fa3-a4ce-12662d64788c"}
```

`mode` 为 `standard`（IP口播）、`materials_voice`（情景展示）或 `materials_silent`（新闻体）；多余字段返回 422。三种模式均提供随包样本并在客户端开放，使用同一接口，模板由 `styleId` 选择。服务端直接读取包内 `playground_samples/{mode}.json` 的固定中间结果，无须配置任务 ID，也不查询来源任务数据库；缺少该模式的样本文件表示未初始化。

当前样本均沿用已封存成功任务 `254bac95-3fed-44c9-8a39-a58681d00747` 的内容准备结果，不创建或修改模板：

| 样本 | 固定内容 |
| --- | --- |
| IP口播 | 原有 160.07 秒文案、数字人、配音、素材匹配与中英文字结果，保持原样 |
| 情景展示 | 原配音前 20.44 秒及前 12 个完整字幕切片，保留原时序、中英标题、译文和关键词；6 段素材依次播放，不使用数字人或背景音乐 |
| 新闻体 | 首段素材前 3 秒及同一中英标题，无数字人、配音、字幕或背景音乐；文字背板和其他画面效果由所选已有模板决定 |

后两种是从原成功样本派生的准备快照，`task_id` / `status` 记录原准备结果的来源，并不表示它们各自已跑过新的云端合成。情景展示按原素材顺序取时长至少 2 秒的片段，取到覆盖配音为止；实际为原列表第 1、2、3、8、9、10 段，共 21.333333 秒，组装时裁尾至 20.44 秒。新闻体的首段源视频长 3.1 秒。素材时长在初始化时经 FFprobe 核实，存入 `material_durations`，运行时不重新探测。

替换为全新内容时，使用开启中英文标题与字幕的已保存模板，通过普通合成接口执行一次。IP口播提供 `text`、视频、配音，需匹配时传入非空的 `materials` 数组；情景展示用 `copy`、配音及素材；新闻体用素材和 `videoDuration`，仅准备中英文标题、不生成字幕。标题和情景展示的 `copy` 在普通接口中可选，准备完整文字样本时应填写。等待成功并校验中英结果后，将该任务的 `task_id`、`status` 和 `data` 中的 `request`、`duration_ms`、`segmentation`、`matches`／`material_durations` 封存为对应模式的 JSON，`request.callbackUrl` 清空，不保存凭据和渲染产物；文件随服务端包发布。复用已有封存结果时，保留文字的原译文与时序、核实所选素材足够覆盖目标时长，并验证派生样本的合成时间线。媒体链接需长期有效；运行时不依赖原任务是否还在数据库中，不从执行日志恢复样本。

操练场复制原输入（替换模板并清空业务回调）、时长、中文切片与中英关键词/译文、匹配结果和素材时长；新模板及 Remotion 资产在受理时固定，全部准备结果与新任务原子保存。之后只组装 Timeline、渲染 Remotion、提交 IMS 和转存 ZOS，不再调用 ASR、切片、翻译、素材匹配或素材时长探测。任务恢复同样使用自己的快照；旧任务的渲染结果、IMS 句柄、回调令牌和凭据不继承。IMS 凭据仍遵循原请求头与服务端配置规则。

受理返回原 `AcceptedResponse` 和 `Location`，状态仍通过 `GET /api/v1/video-compositions/{taskId}` 查询。样本未初始化、未成功、模式不符或准备结果不完整返回 409，模板不存在返回 404，环境不可用返回 503；不自动回退完整合成。

同一次提交在发送前生成并保存 `requestId`；响应丢失后使用同一 UUID、`mode` 和 `styleId` 重试，会返回原任务与 Location，不重新读取样本、固定模板或渲染。并发请求由数据库唯一键收束，服务重启后仍可找回；同一 UUID 携带不同样本或模板返回 409。原任务已成功或失败时仍返回该任务，不重新执行；需要新视频时生成新 UUID。首次受理失败且没有落库时，该键不被占用。省略或传 null 兼容旧客户端，仍每次创建新任务；去重依赖任务记录保留在同一数据库中。

客户端先保存待确认提交再发 POST；保存失败不发请求，断线或服务端故障后保留原提交并允许手动重试，明确拒绝后可重新选择。浏览器同步同服务的其他标签页，在写入前检测过期快照；桌面仍使用原生设置文件。新版客户端需要支持 `requestId` 的后端，旧后端会因多余字段返回 422；不会去掉该键后自动重发。

操练场成片与第 3 帧封面分别为 `imv/playground/{taskId}.mp4`、`.png`，同一任务的可选叠加素材位于 `imv/playground/{taskId}/`，使用 `color.mp4` 配 `mask.mp4` 或单文件 `overlay.webm`。目录选择依据持久化的任务来源，普通任务保持原目录；GET 直接返回保存的公开地址，与前缀无关。 ZOS S3 客户端遵循进程环境 `HTTP_PROXY`／`HTTPS_PROXY`／`NO_PROXY`：有代理时使用代理，无代理或命中 `NO_PROXY` 时直连。大文件保留串行分片上传，TLS 证书校验保持开启；需要绕过代理时，将 ZOS API 与公开访问域名加入 `NO_PROXY`。

## 2. 创建任务

`POST /api/v1/video-compositions`

### 请求字段

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `requestId` | string(UUID)/null | 否 | 可选幂等请求键；同键同 JSON 重试返回原任务 ID 与 `Location`，同键换输入返回 409，省略时每次创建新任务 |
| `text` | string/null | standard | 数字人口播文案，非空时选择数字人模式；最多 20000 字符 |
| `copy` | string/null | 否 | 纯素材配音的字幕文案，最多 20000 字符；与 `text` 不得同时非空，判定模式后内部统一保存为 `text` |
| `videoUrl` | string/null | standard | 数字人视频 HTTP(S) 直链；空字符串 `""` 按 null 处理，standard 仍须提供有效地址；不参与模式判断，纯素材模式即使携带也不作为主视频使用 |
| `audioUrl` | string/null | standard / materials_voice | 配音 HTTPS 直链，供 ASR 获取完整音频时长和合成；非空口播文案必须提供此字段，无语音必须省略或传 null |
| `overlayUrl` | string/null | 否 | 客户端已渲染的透明叠加视频公网 HTTP(S) 直链（VP8/VP9 + `yuva420p` + `alpha_mode=1` WebM）；空字符串 `""` 按 null 处理。提供后跳过服务端 Remotion 渲染与浏览器环境检查，由服务端下载校验、无损 `ffmpeg -c:v copy` 重封装并发布至 ZOS 后注入 IMS 叠加轨 |
| `styleId` | string(UUID) | 是 | 已保存的云端模板 ID；后台从服务端模板存储读取 |
| `title` | string/null | 否 | 标题；省略、null 或全空白时不生成标题 |
| `materials` | array | 纯素材必填 | 标准口播省略该字段或传 `[]` 时只用数字人画面，非空数组才参与匹配。纯素材模式必须传入非空数组，按顺序播放。各模式均不接受 `null` |
| `packRules` | object | 否 | 当前仅 `backgroundMusic` 生效 |
| `processRules.videoDuration` | number | materials_silent | 秒制有限正数，允许小数，不接受布尔值或数字字符串；其他模式不使用，可省略或为 null |
| `processRules.shotDurations` | number[] | 否 | 带 `overlayUrl` 的纯素材分镜按 `materials` 顺序逐镜指定秒数（如 `[1.5, 2, 1.5]`），数量须相同。每镜为 0.1 秒的正整数倍，总长不超过 600 秒，无声时须等于 `videoDuration`。无效请求返回 422 |
| `callbackUrl` | string/null | 否 | IMV 向业务系统发送最终结果的 HTTP(S) 地址；省略或 null 不通知 |

`text`／`copy` 的缺省、null、空串或全空白均视为无文案，非空正文保持原样。两个字段同时非空，或提供非空文案但未提供 `audioUrl`，均在受理前返回 422，不创建任务。两者不再是同义字段：数字人调用方使用 `text`，纯素材调用方使用 `copy`；无声请求不再允许附带非空口播文案。

纯数字人模式仍对 `audioUrl` 执行 ASR，组装前以原始音频总时长与数字人画面轨时长的较小值确定时间线；字幕由输入文案与 ASR 对齐后的 segmentation 切片确定，并受模板字幕对象显示区间限制。模板效果、背景音乐、IMS 渲染、ZOS 视频与 PNG 转存、查询和终态通知沿用相同流程。此前用 `materials: []` 启用匹配的调用方，现在需要提供至少一条候选素材。已判定模式保存在 MySQL `video_compositions.data.request.compositionMode`，后续组装、Remotion 与恢复使用该值；没有此字段的旧任务仍按原 `videoUrl`／`audioUrl` 规则解释保存的快照，不使用新规则重判，也不重新解释原始请求日志。

普通 standard 任务（包含纯数字人与素材匹配）在组装前统一按 ASR 音频和数字人画面轨的较短时长裁尾，画面轨时长向下取整到毫秒。截点之后的切片、匹配不进入合成；跨截点的中英文字幕与关键词保留完整文字，只缩短显示时间。原始 ASR、切片、翻译和匹配流程不变，回执保留在执行日志，IMS 与 Remotion 使用同一裁后快照。恢复时复用已保存的探测与裁剪结果；已保存 Remotion 结果的历史任务和操练场封存样本保持原时长。

调用 segmentation 时一并传入请求 `title`，返回的 `title_keyword` 随切片结果保存，组装及恢复时复用。标题关键词只使用该返回值，并按模板局部样式强调首次出现的位置；字段缺失或为空时仍显示完整标题，但不强调关键词，不使用模板 `titleKeyword` 或标题前两个字回退。旧快照没有该字段时不强调标题关键词；有声模式无文案但有标题时单独提取标题词。完整切片中的标题提词复用现有模型调用；无声模式有非空标题时，通过同一 `segment` 函数仅调用一次模型提取标题词，不需要正文或 ASR。仅标题分支不做词长或原文匹配校验，完整切片仍保留原有校验。

`materials[]` 字段：

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `fileUrl` | string | 是 | 素材 HTTP(S) 直链 |
| `type` | string | 是 | `video` 或 `image` |

`packRules.backgroundMusic` 接受对象或 null；省略、传 null 或 `audioSwitch: false` 均表示不使用背景音乐。对象字段如下：

| 字段 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `audioSwitch` | boolean | false | 是否启用背景音乐 |
| `audioUrl` | string/null | null | 开启时必须提供 HTTP(S) 音频直链 |
| `volume` | number | 0.1 | 音量，范围 0～1 |

URL 不接受 Markdown 链接、空白、用户名密码或 `#fragment`，允许查询参数。媒体需要可被实际处理服务访问；URL 格式通过不代表媒体可用。

`headerSwitch`、`keywordSwitch`、`materialSwitch`、`subtitleSwitch`、`processRules.watermarkShow`、`introduceCard`、`materialSoundSwitch` 等额外字段目前被忽略，不控制输出。正式请求推荐使用本文列出的 camelCase 字段。

所有新建任务（含操练场）统一采用动态转场间隔，已有模板用于新任务时也使用该策略；模板与请求均没有单独关闭限频的配置。模板的 `transition_enabled=false` 仍可关闭全部转场，`transition_mode` 只控制选中切镜处的效果分配。编辑器预览仅示意效果，不代表成片的转场次数。

已受理任务恢复时沿用保存的转场策略，不按当前默认值重选。首尾近侧、短镜头跳过、中间按时间顺序选点与无关键词限频的完整规则见[服务端模板说明](../../../README.md#模板接口)。

有字幕文案时，字数告警阈值只在 ASR 前按冻结模板计算 `max(1, 最小单行全角字容量 - 2)`，以 `max_segment_chars` 传给切片（见[切分规则](../../../README.md#文案切片)）。IMS 按模板中文字幕对象的字号与位置估算（全角字一 em）；Remotion 在共享渲染名额内加载封存源码、字体和摆放参数，用隔离浏览器测量全角样本在预览时序下的单行容量，包含字距、关键词、分栏、缩放、位置和输出画布裁切，不改变字号或位置。被新槽位字效替代的 IMS 字幕不参与；旧 `businessTarget` 两者共存取较小值。没有数字 `fontSize` 的字效也实测。样本受发布正文长度契约限制，不能保证最终任意文案都放得下；真实文字、关键词与时序仍由成片排版预检处理。容量随任务保存，恢复时复用；已有切片与操练场样本不重切。一字放不下以 `subtitle_capacity_too_small` 失败，无法测量以 `subtitle_capacity_unavailable` 失败，均在 `template` 阶段、不调用 ASR 或切片模型。

### 三种模式

以下名称仅在接口内部使用，无需传入。通过上述文案互斥及配音校验后，非空 `text` 为 `standard`；没有非空 `text`、有顶层 `audioUrl` 为 `materials_voice`（`copy` 可省略）；没有顶层配音及非空文案为 `materials_silent`。`videoUrl` 和 `packRules.backgroundMusic.audioUrl` 不参与判断，地址缺省或 null 均视为没有。

- `standard`：仍需非空文案、数字人视频和配音。省略 `materials` 或传 `[]` 时跳过匹配，全程使用数字人画面。仅非空数组启用素材匹配。新版受理时在执行快照中统一省略空列表，旧进程领取后也会跳过匹配。幂等校验仍使用原始 JSON，同一 `requestId` 在省略字段与传 `[]` 之间切换会返回 409。
- `materials_voice`：ASR 获取配音原始总时长（含静音）；有文案才进行字幕切片，没有文案不生成字幕。按素材顺序铺满完整配音，字幕间隙不影响画面，不调用素材匹配。
- `materials_silent`：以 `processRules.videoDuration` 为总长，跳过 ASR、正文切片和匹配，有非空标题时只调用一次模型提取标题关键词；始终不生成字幕，新请求不得附带非空 `text/copy`。请求 `title` 使用模板标题样式与时间区间，保留原文换行、标点和模板花字及动画，按返回的 `title_keyword` 应用模板关键词样式。标题为空就不显示，也不调用提词模型。

实际调用素材匹配时，服务端通过 FFprobe 探测 `audioUrl` 文件总秒数，以不主动舍入的浮点数写入上游请求 `audio_duration`；调用方无需新增参数。探测失败或时长无效时省略该字段并继续匹配，在任务 `matching` 日志的 `output` 中记录 `audio_duration_omitted`、`audio_duration_sent: false`、原因与脱敏异常详情。此值只用于匹配，原有 ASR 总时长和合成规则不变；不匹配的模式不探测，也不发送 `videoDuration`。

未指定 `processRules.shotDurations` 时，两个纯素材模式均使用后端 FFprobe 读取视频流实际时长，图片默认每张 3 秒。按顺序探测至足够覆盖目标，不访问后续未使用素材。提供 `overlayUrl` 或使用 `materials_voice` 时，若素材总时长不足且最后一项是图片，将这张图片延长至成片结束，其余素材时长与顺序保持不变；只有一张图片时覆盖整段成片。末尾是视频或未提供 `overlayUrl` 的 `materials_silent` 任务，时长不足仍报 `materials_duration_insufficient`。视频无法读取或缺少有效视频流时长报 `material_probe_failed`，只有 FFprobe 确认文件仅含一个视频流且没有其他流时，才可用容器时长补充缺失的流时长。POST 先返回任务 ID，以上错误通过查询与终态回调报告，不提交 IMS。超长时裁切最后实际使用的素材（图片也可裁短），相等则完整使用，不循环补足。素材时长快照（含延长后的末图时长）保存后，恢复组装不再探测。

模板里有 Remotion 字效作用于标题或底部字幕（`remotion` 轨道的 `text_target`）时，这段文字由叠加视频显示，IMS 时间线不生成对应的标题或字幕，也不为它补默认样式；Remotion 片段本身不进入 IMS 时间线。

模板里的 AI 气泡字由叠加视频独立显示，固定文字、位置和时段都取自模板。无需在合成请求中传入气泡文案，无声视频和没有标题的视频也能显示。详见[气泡字设置](../../../../client/src/features/templates/README.md#把-ai-字效加为气泡字)。

纯素材缺少标题／字幕对象时，仅为本次合成补默认样式：标题 40 px、位置 50% / 8%；字幕 26 px、位置 50% / 82%；阿里巴巴普惠体、白色，无花字或动画。文字来自请求及切片，已有对象应用其样式与时间规则；没有业务文字不补对象。其余模板效果和转场沿用，转场不缩短目标总长。

转场按模板的 `transition_boundary: 1 | 2` 应用于对应素材交界处，持续时间按输出帧率计算，最多取相邻片段各自长度的一半。缺少交界处或可用时间不足 0.1 秒时不应用，并在 `warnings` 中说明；素材区间、音频时间和目标总长保持不变。

素材原声全部静音。有语音模式播放配音及可选背景音乐，无语音模式只播放可选背景音乐；关闭背景音乐则无语音成片完全静音。背景音乐开启时空 URL 返回 422。所有模式沿用输出规格及 ZOS 路径，GET 返回 IMS 实际成片时长。

### 请求示例

示例中的模板 ID 和媒体地址必须替换成实际可用值。

```bash
curl -X POST 'http://127.0.0.1:20070/api/v1/video-compositions' \
  -H 'Content-Type: application/json' \
  -d '{
    "text": "这是第一句话。这是第二句话。",
    "videoUrl": "https://media.example.com/background.mp4",
    "audioUrl": "https://media.example.com/narration.wav",
    "styleId": "11111111-1111-4111-8111-111111111111",
    "title": "示例标题",
    "materials": [
      {"fileUrl": "https://media.example.com/scene.jpg", "type": "image"}
    ],
    "packRules": {
      "backgroundMusic": {
        "audioSwitch": true,
        "audioUrl": "https://media.example.com/music.mp3",
        "volume": 0.1
      }
    },
    "callbackUrl": "https://business.example.com/video-result"
  }'
```

纯素材有语音示例（标题可选，删除 `copy` 则不生成字幕）：

```json
{
  "styleId": "11111111-1111-4111-8111-111111111111",
  "videoUrl": null,
  "audioUrl": "https://media.example.com/narration.wav",
  "title": "产品介绍",
  "copy": "这是用于配音对齐的文案。",
  "materials": [
    {"fileUrl": "https://media.example.com/scene.mp4", "type": "video"},
    {"fileUrl": "https://media.example.com/product.jpg", "type": "image"}
  ],
  "callbackUrl": "https://business.example.com/video-result"
}
```

纯素材无语音示例（每图 3 秒，目标 4.5 秒，第二张只显示 1.5 秒）：

```json
{
  "styleId": "11111111-1111-4111-8111-111111111111",
  "title": "产品介绍\n保留多行标题！",
  "processRules": {"videoDuration": 4.5},
  "materials": [
    {"fileUrl": "https://media.example.com/first.jpg", "type": "image"},
    {"fileUrl": "https://media.example.com/second.jpg", "type": "image"}
  ],
  "packRules": {"backgroundMusic": {"audioSwitch": false}},
  "callbackUrl": "https://business.example.com/video-result"
}
```

### 受理响应

HTTP **200 OK**，响应头包含：

```text
Location: /api/v1/video-compositions/22222222-2222-4222-8222-222222222222
```

```json
{
  "code": 200,
  "message": "操作成功",
  "data": "22222222-2222-4222-8222-222222222222"
}
```

200 只表示已保存任务，不表示合成成功。模板不存在、媒体读取失败等后台错误通过任务结果返回。创建请求的字段校验错误返回 HTTP 422，结构如下；客户端配置头错误及其他错误沿用原有响应格式。

```json
{"code":422,"message":"请求参数无效","data":null}
```

## 3. 查询任务

`GET /api/v1/video-compositions/{taskId}`

```bash
curl 'http://127.0.0.1:20070/api/v1/video-compositions/22222222-2222-4222-8222-222222222222'
```

### 响应字段

| 字段 | 说明 |
| --- | --- |
| `taskId` | IMV 本地合成任务 ID |
| `status` | `queued`、`processing`、`succeeded`、`failed` |
| `stage` | 当前阶段，见下表 |
| `result` | 成功时为成片对象，其余状态为 null |
| `result.videoUrl` | 新任务返回已转存 ZOS 的公开直链；历史成功任务仍返回 IMS 临时地址，过期后可重新查询 |
| `result.durationSeconds` | 成片实际时长，单位秒 |
| `error` | 失败时包含 `code`、`message`、`stage`，其余状态为 null |
| `createdAt` / `updatedAt` | 带时区的 ISO 8601 时间，当前使用北京时间 `+08:00` |

| stage | 含义 |
| --- | --- |
| `queued` | 排队 |
| `template` | 读取模板 |
| `asr` | 语音识别 |
| `segmentation` | 文本切片及时间对齐 |
| `matching` | 等待素材匹配结果 |
| `assembling` | 渲染并上传可选 Remotion 透明字效，组装合成时间线 |
| `submitting` | 提交 IMS 合成 |
| `rendering` | 查询 IMS 合成进度 |
| `uploading` | IMS 已完成，等待成片地址并转存视频、封面到 ZOS；仍为 processing |
| `completed` | IMS 合成及 ZOS 转存成功 |
| `failed` | 任务失败；具体失败环节见 `error.stage` |

成功示例，HTTP **200**：

```json
{
  "taskId": "22222222-2222-4222-8222-222222222222",
  "status": "succeeded",
  "stage": "completed",
  "result": {
    "videoUrl": "https://media.example.com/output.mp4",
    "durationSeconds": 30.4
  },
  "error": null,
  "createdAt": "2026-09-22T10:00:00+08:00",
  "updatedAt": "2026-09-22T10:02:00+08:00"
}
```

失败示例，同样返回 HTTP **200**：

```json
{
  "taskId": "22222222-2222-4222-8222-222222222222",
  "status": "failed",
  "stage": "failed",
  "result": null,
  "error": {
    "code": "matching_timeout",
    "message": "回调等待超时，单次补查仍未完成",
    "stage": "matching"
  },
  "createdAt": "2026-09-22T10:00:00+08:00",
  "updatedAt": "2026-09-22T10:30:00+08:00"
}
```

任务不存在返回 404；UUID 非法返回 422；历史成片已成功但暂时无法获取 IMS 播放地址返回 503，此时可重试 GET，任务不会被改成失败。查询本地任务不会主动触发素材匹配补查。

### 查询任务日志

`GET /api/v1/video-compositions/{taskId}/logs?module=asr`

开发和运维可在 FastAPI `/docs` 的 `video-composition` 分组中打开该接口，填写任务 UUID，通过 `module` 下拉框选择日志类别并执行。不增加客户端入口，也不增加鉴权；能连接服务并知道地址的人仍可直接调用，日志可能包含业务正文、媒体签名链接和私有错误诊断。

`taskId` 必须是 UUID；`module` 必填，接受下列英文值，与任务状态的 `stage` 枚举不同：

| module | 返回内容 |
| --- | --- |
| `request` | 请求、任务级记录、查询响应与通知 |
| `template` | 冻结模板、资产摘要、字幕容量依据与结果 |
| `asr` | 音频转写输入与输出 |
| `segmentation` | 切片及翻译 |
| `matching` | 素材匹配请求、回调与查询 |
| `timeline` | 媒体准备、时长裁尾及时间线组装 |
| `remotion` | 透明视频计划、排版、渲染及上传；`sources` 按指纹保存发布与实际渲染源码 |
| `ims` | 存储位置、提交、轮询及临时播放地址 |
| `zos` | 成片下载、封面、上传及校验 |
| `error` | 当前任务 `errors/` 下全部 `.log` 文件，包括普通错误、`remotion-error-<hash>.log` 和 `remotion-worker-<hash>.log`，以及历史错误文件 |

九模块返回 HTTP 200 和对应 JSON 对象，保留 `input`、`output`、`execute_log`、`error_log` 四个数组。正文仅在同模块、同字段内去重：先保留原文，后续重复对象、数组或长文本使用更短的 `$log_ref`，同条记录内部也适用。例如 `{"$log_ref":"#/matching/input/0/data"}` 指向当前 `matching` 模块的 `input[0].data`，不需要读取其他模块或字段。每次调用和错误事件的时间、动作、状态都保留；`execute_log` 只有这些元数据，保持原样。未执行的字段为空数组。读取旧日志时展开历史跨模块引用，再转换为上述字段内引用返回，不修改原文件。

新事件的 `error_log[].error` 在详情保存成功后只包含安全摘要、可用错误码与 `detail_log_path`；完整诊断在错误文件中，内容相同且完整的诊断复用路径，不同内容分别保存，残缺文件重写。详情保存失败时保留完整脱敏诊断和未截断消息，不添加无效路径。历史模块与旧内嵌错误原样可读，不重新分类；缺少 `remotion` 或 `ims` 的旧任务返回空数组。

`error` 返回 HTTP 200 和下列结构，文件按名称排序，正文完整保留：

```json
{
  "files": [
    {"name": "remotion-error-<hash>.log", "content": "Traceback...\n错误详情\n"},
    {"name": "remotion-worker-<hash>.log", "content": "渲染器输出\n"}
  ]
}
```

读取路径固定为本机 `server/.log/video_composition/<taskId>/`，与启动工作目录无关。接口不查询任务数据库、不调用上游服务、不等待异步日志队列，也不为这次查询追加日志；只返回读取时已落盘的内容。存在已发布的 `.pending.json` 恢复快照时，九模块优先读取该完整版本，查询本身不修复或删除文件；启动或下次写入恢复完成后删除快照。响应不分页、不截断，大任务日志的响应可能较大。需要最新日志时再次调用；新错误详情完整写入后才替换正式文件，查询不返回临时文件。

- 任务目录不存在：HTTP 404，`detail` 为 `任务日志不可用：尚未落盘、已清理或任务不存在`；不推断具体原因。
- 任务目录存在，所选模块缺失或未执行：HTTP 200，四个空数组；`error` 没有文件时返回 `{"files":[]}`。
- UUID 无效、`module` 缺失或不在枚举中：HTTP 422，沿用 FastAPI 参数错误结构。
- 文件损坏或读取失败：HTTP 500，沿用服务端内部错误响应，不伪装成空日志。

仅读取当前服务实例的新日志目录，不查其他实例、历史目录或旧数据库日志表；异步写入、恢复及容量清理规则见 `server/README.md`「执行日志」。日志不是数据库状态的事务快照，任务已完成也不保证日志已写完或仍被保留。

## 4. IMV 向业务系统发送最终通知

创建任务时提供 `callbackUrl` 后，IMV 在任务成功或失败落库后尝试向该地址发送 **POST JSON**。回调固定为以下四个字段，`taskId` 与创建响应的 `data` 一致：

```json
{
  "taskId": "22222222-2222-4222-8222-222222222222",
  "status": "succeed",
  "videoUrl": "https://media.example.com/output.mp4",
  "errorMessage": null
}
```

失败时 `status` 为 `failed`、`videoUrl` 为 null，`errorMessage` 为可公开的错误摘要。成功回调使用 `succeed`，数据库与 GET 查询仍使用 `succeeded`；GET 查询结构不变。视频地址为普通 URL 字符串，不包含 Markdown 链接格式。

- 接收方返回任意 **2xx** 表示成功，不要求特定响应体。
- 不跟随重定向；非 2xx、连接失败或超时视为通知失败。
- 首次失败后按 5、15、45 秒间隔额外重试三次，最多四次；通知失败不改变合成成功/失败状态。接收方按 `taskId` 幂等处理。
- 单次 HTTP 默认超时 30 秒。新任务在 IMS 渲染、ZOS 上传校验和匿名读取验证全部成功后才保存 `succeeded`，成功通知和 GET 复用同一个 ZOS 地址；历史成功任务仍按原规则获取 IMS 地址。
- 尝试次数和下次投递时间落库，等待重试可在重启后继续；发送中中断或送达状态保存失败留下的 `sending` 沿用不自动重放的恢复边界，由调用方 GET 补查。
- 未收到通知时，通过 GET 查询结果。HTTP 查询失败与任务业务失败需要分别处理。
- 通知状态记录在服务端数据库/日志中，公开任务响应不包含 `notification_status`。
- 当前实现不附加自定义鉴权头或签名。

`callbackUrl` 与 `COMPOSITION_PUBLIC_BASE_URL` 不同：前者是 **IMV → 业务系统**，后者用于 **素材库 → IMV**。

## 5. 素材库向 IMV 回调匹配结果

此接口供素材库集成使用，普通业务调用方无需自行调用。

`POST /api/v1/video-compositions/{taskId}/segment-match-callback?token={token}`

路径 `taskId` 是 **IMV 本地任务 ID**；JSON 中的 `taskId` 是 **素材库返回的上游任务 ID**，两者不能混用。IMV 自动生成带 token 的完整 URL，作为 `callback_url` 传给素材库，素材库应原样使用。

成功回调示例：

```json
{
  "taskId": "33333333-3333-4333-8333-333333333333",
  "status": "success",
  "result": {
    "segments": [
      {
        "segment_id": 1,
        "text": "这是第一句话。",
        "start_time": 0.0,
        "end_time": 2.5,
        "matched_candidate_url": "https://media.example.com/scene.jpg",
        "matched_candidate_type": "image"
      }
    ]
  }
}
```

`segments` 必须非空，片段数量、顺序、编号、起止时间必须与 IMV 提交的切片严格一致。文字仅允许首尾空白差异，正文、标点和内部空白必须一致；回调与超时补查共用此规则。合成字幕继续使用本地切片原文及时间，匹配服务的原始回执保留在 `matching.json`，沿用日志脱敏规则，不用校验后的文字覆盖回执。命中时必须提供 HTTP(S) 素材 URL 和 `video`/`image` 类型；未命中时对应 URL 和类型可为 null。

可选的 `matched_candidate_start_time` / `matched_candidate_end_time`（秒）是素材库按音频排好的素材画面区间，必须成对出现且终点晚于起点。standard 模式下，素材按该区间播放，可越过其后未命中的片段：被覆盖的片段不再显示全屏数字人，同屏布局的数字人窗口和字幕位置也随区间延续。字幕时间不受影响。区间依次裁去与前一素材的重叠部分，并截在成片总长内。旧回执缺少这两个字段时，素材仍按片段起止时间播放。

失败回调：

```json
{"taskId":"33333333-3333-4333-8333-333333333333","status":"failed","result":null}
```

成功接收返回 HTTP 200：`{"status":"ok"}`。有效的重复或迟到回调确认收件，不重复渲染。

| HTTP 状态 | 含义 |
| --- | --- |
| 403 | token 缺失或无效 |
| 404 | IMV 任务不存在 |
| 409 | 上游匹配任务 ID 不符 |
| 422 | 请求字段或匹配片段不符合约定 |
| 503 | 回调暂未保存，可重试 |

## 6. 等待、查询和配置

在 `server/.env` 中设置，进程环境变量优先；修改后重启后端。以下是默认值，时间单位均为秒：

```dotenv
# 素材库可以访问的 IMV 基础地址；留空沿用创建请求的基础地址
COMPOSITION_PUBLIC_BASE_URL=

COMPOSITION_HTTP_TIMEOUT_SECONDS=30
COMPOSITION_POLL_SECONDS=2
COMPOSITION_ASR_WAIT_SECONDS=1800
COMPOSITION_MATCH_WAIT_SECONDS=30
COMPOSITION_RENDER_WAIT_SECONDS=3600
COMPOSITION_CONCURRENCY=12
COMPOSITION_WIDTH=1080
COMPOSITION_HEIGHT=1920
COMPOSITION_FPS=30

# 新合成视频及第 3 帧 PNG 的 ZOS 存储；凭据仅由服务端读取
ZOS_API_ENDPOINT=https://hangzhou7.zos.ctyun.cn
ZOS_BUCKET=archives
ZOS_ACCESS_KEY_ID=<Access Key ID>
ZOS_SECRET_ACCESS_KEY=<Access Key Secret>
ZOS_WEB_URL=https://oss.joyfile.net
ZOS_REGION=hangzhou-7
ZOS_FORCE_PATH_STYLE=false
ZOS_DELETE_OBJECTS=false
```

- 素材匹配：提交一次，默认等待回调最多 30 秒；期间检查本地回调落库状态，不持续查询素材库。超时后有上游 ID 才补查一次；仍未完成则失败，不重新提交匹配。
- IMS：拿到 JobId 后立即查询，未完成时每隔 2 秒继续查询；提交、渲染、取址和 ZOS 转存共用 3600 秒截止时间。视频与封面转存成功才标记成功，超时失败时不重新渲染。
- ZOS：服务端 PATH 须有 `ffmpeg`。下载一次 IMS 成片，按解码顺序截取第 3 帧，分别上传 `imv/video_composition/{taskId}.mp4` 与 `.png`，只给这两个对象设置 `public-read`；校验大小及匿名读取后仅在 GET 和回调返回视频 URL。图片可通过 `ZOS_WEB_URL/imv/video_composition/{taskId}.png` 直接访问，不进入接口结果。`ZOS_API_ENDPOINT` 是上传接口，`ZOS_WEB_URL` 是公开读取域名；当前不读取 `ZOS_ENDPOINT`。对象被删除或命中桶生命周期规则后，固定地址仍会失效。
- IMS 临时查询故障连续 3 次会提前失败；受理不明确时使用同一 ClientToken，最多尝试提交 2 次。
- 最终通知：终态后发送，首次失败再重试三次，HTTP 超时共用 30 秒配置。
- HTTP 超时范围为 `(0, 300]`，查询间隔 `(0, 60]`，ASR/匹配/渲染等待上限各为 `(0, 86400]`，并发数为 1～16。
- `COMPOSITION_PUBLIC_BASE_URL` 可填 `http://公网IP:端口` 或 HTTPS 域名，可包含部署路径前缀；不要附加 `/api/v1/video-compositions`，不能包含查询参数。应确保生成的回调路径能到达该后端。
- 任务已保存的回调地址和截止时间不会随 `.env` 修改而更新；本地超时也不代表云端任务已被取消。

素材匹配使用 `SEGMENT_MATCH_BASE_URL` 和可选的 `SEGMENT_MATCH_AUTHORIZATION`，仅 `standard` 模式传入非空 `materials` 数组时要求匹配地址。两个纯素材模式不依赖匹配配置；普通 standard 任务及包含视频素材的纯素材任务，服务端 PATH 还须有 `ffprobe`，单个探测使用 `COMPOSITION_HTTP_TIMEOUT_SECONDS` 超时，取消或超时回收子进程。FFprobe 白名单包含 HTTP 代理所需的 `httpproxy`；探测失败的退出码及脱敏 stderr 保存到 `timeline.json` 的 `error_log`，查询与回调仍返回固定错误摘要。无语音模式不依赖 ASR，有非空标题时需要切片模型配置；有语音模式仍依赖 ASR，有文案或非空标题时要求切片配置。所有模式仍需 IMS、ZOS、数据库和 FFmpeg；缺少所需配置或工具时受理返回 503。参见 `server/.env.example`。

## 7. 可选的客户端 IMS 配置

创建和任务状态查询接口支持 `X-IMS-Config` 请求头，其值为 URI 编码 JSON（JavaScript：`encodeURIComponent(JSON.stringify(config))`）。省略时使用服务端配置；提供时使用本次客户端凭据。日志查询不需要此请求头。

编码前对象：

```json
{
  "ALIBABA_CLOUD_ACCESS_KEY_ID": "<AccessKey ID>",
  "ALIBABA_CLOUD_ACCESS_KEY_SECRET": "<AccessKey Secret>",
  "ALIBABA_CLOUD_SECURITY_TOKEN": "",
  "MIX_VIDEO_ALIYUN_IMS_REGION_ID": "cn-shanghai",
  "MIX_VIDEO_ALIYUN_IMS_ENDPOINT": "ice.cn-shanghai.aliyuncs.com"
}
```

AccessKey ID/Secret 必填，临时凭据填写 SecurityToken；地域与官方 Endpoint 必须一致。请求头解析或字段校验失败返回 422。此头不能覆盖合成等待时间、尺寸或素材匹配配置。

客户端 IMS 凭据只保存在任务内存，不写业务正文或任务数据库；新任务成功转存 ZOS 后，GET 不再需要 IMS 配置头。历史成功任务仍需提供有权限的 IMS 配置获取临时地址；服务重启会丢失未完成任务的客户端凭据快照。


## Remotion 动态字效

请求字段支持可选 `overlayUrl`，`styleId` 读取统一模板，其中 `remotion` 轨道保存资产引用、`text_target` 文字槽位及 `transition_boundary` 转场交界处；旧 `editor.remotion.businessTarget` 仍可恢复，新字段优先。标题、字幕使用请求及 segmentation 数据替换示例内容，透明视频从 0 秒加入 IMS；新文字槽位沿用上游的替代规则，实际输出的 IMS 文字位于 Remotion 视频之上。上游固定时长资产由合成宿主将完整动画映射到字幕实际区间，无需额外动态声明或重新发布；生成、发布及编辑预览保持原样。模板含会实际渲染的 Remotion 摆放而服务端缺少隔离渲染环境时，任务在 `template` 阶段以 `remotion_render_environment_unavailable` 失败，不产生 ASR 或切片调用。完整契约、旧资产适配、错误码与真实联调清单见 [Remotion 接入说明](../../../../docs/remotion-video-composition.md)。

当请求携带 `overlayUrl`（客户端已渲染的透明 WebM 叠加层）时：
- 受理阶段按公网 URL 规则校验（拒绝非公网 IP、localhost、空白、用户信息及 `#fragment`），并预检服务端具备 `ffprobe`、`ffmpeg` 及 `libvpx-vp9`/`libvpx` 解码器支持（缺失返回 503，不触发前序付费调用）。
- 传入 `processRules.shotDurations` 时，每张图片按指定时长展示，每段视频从头裁取指定时长，视频过短时任务以 `materials_duration_insufficient` 失败。配音实测总长与分镜总长相差不超过 50 毫秒时仅调整末镜，超过时任务以 `storyboard_duration_mismatch` 失败。未传时沿用按素材顺序铺满成片的规则。
- `overlayUrl` 任务在数据库中使用 `ovl_` 状态前缀（如 `ovl_queued`、`ovl_processing`），防止混合版本部署时被旧版工作进程误领并丢弃 `overlayUrl`；对外状态查询与通知仍返回标准状态。
- `template` 阶段跳过服务端 Remotion 隔离渲染环境检查及服务端浏览器字幕容量测量，不依赖服务端 Chromium。
- 未指定逐镜时长时，`assembling` 阶段对纯素材图片底片允许延长末图至目标时长；通过 SSRF 防护客户端下载文件（上限 512 MiB），先核验分辨率（≤ 4096×4096 且像素 ≤ 4096×2160）与时长上限（≤ 600 秒），再在受限子进程（CPU/内存与线程限制）内以 `libvpx-vp9`/`libvpx` 核验 WebM/Matroska 容器、VP8/VP9 编码、`yuva420p` 像素格式及 `alpha_mode=1` 标签；随后执行无损 `ffmpeg -c:v copy` 重封装补齐流级 `DURATION` 标签与准确容器时长（不重编码），上传 ZOS `overlay.webm` 后复用原有叠加轨注入 IMS（显示时长取实测时长与目标成片时长的较小值）。
- 失败时按阶段落入 `remotion` 日志模块，对应错误码：`overlay_download_failed`、`overlay_invalid`、`overlay_remux_failed`、`overlay_upload_failed`。
- 客户端也可通过 `POST /api/v1/video-compositions/overlays`（`multipart/form-data`，字段 `file`）直接上传端侧渲染的透明 WebM：服务端完成上述尺寸/时长/Alpha 核验、确定性无损 `ffmpeg -c:v copy -fflags +bitexact` 重封装后，按产物 `SHA-256` 生成固定对象路径 `imv/video_composition/overlays/{sha256[:2]}/{sha256}.webm`，先通过 ZOS `head_object` 判重并核验匿名可读，已存在则跳过重复上传并标记 `reused: true`，最终返回 HTTP 201 与 `{overlayUrl, duration, width, height, fps, frames, bytes, sha256, reused}`（空文件或非法透明视频返回 422，超过 512 MiB 返回 413，缺少 `libvpx` 或 ZOS 配置返回 503）；同一批多套镜头排序方案可直接复用返回的 `overlayUrl`。
- 本地镜头素材复用与上传：
  - `POST /api/v1/video-compositions/materials/check` 接收 `{items: [{sha256, size, ext}]}`（最多 50 条，支持 `mp4/mov/webm/mkv/jpg/jpeg/png/webp`，`.jpeg` 规范化为 `.jpg`），按 `imv/video_composition/materials/{sha256[:2]}/{sha256}.{ext}` 对 ZOS 执行 `head_object` 与匿名读取核验，返回同序 `{items: [{sha256, exists, fileUrl, type}]}`，命中条目客户端可直接复用，无需重新上传视频字节。
  - `POST /api/v1/video-compositions/materials`（`multipart/form-data`，字段 `file` 及可选 `sha256`）对未命中素材流式校验体积（≤ 200 MiB，超限返回 413）、可选摘要一致性和媒体可读性。图片须在 4000 万像素内通过格式校验和像素解码，视频时长须在 600 秒内，上传与合成均只允许单流视频回退容器时长。非法素材返回 422。校验通过后经 `zos.upload_public_if_absent` 去重上传，返回 HTTP 201 与 `{fileUrl, type, sha256, bytes, reused}`（ZOS 不可用或缺少 `ffprobe` 返回 503）。
- 千问 TTS 分镜配音合成：
  - `POST /api/v1/video-compositions/tts` 接收 `{shots: [{text, durationSeconds}], voice, languageType}`（至少 1 镜有效口播，空口播镜自动补静音，总时长 ≤ 600 秒，默认音色 `Cherry`），按脚本哈希先查 ZOS `imv/video_composition/tts/{sha256[:2]}/{sha256}.wav`（命中即零调用复用，返回 `reused: true`），未命中时调用百炼 `qwen3-tts-flash` 逐镜合成并以 48 kHz 单声道 WAV 对齐时长后发布至 ZOS，返回 HTTP 201 与 `{audioUrl, duration, bytes, sha256, voice, reused}`（缺少密钥/ZOS/FFmpeg 返回 503，上游失败返回 502，超语速或参数非法返回 422）。
