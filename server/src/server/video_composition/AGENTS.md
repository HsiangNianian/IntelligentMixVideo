# 视频合成协作约定

适用于 `server/src/server/video_composition/`，补充根目录与 `server/` 的 `AGENTS.md`。

接口字段、合成模式、回调与操练场契约见本目录 `api.md`；数字人效果、ZOS 转存、并发与执行日志见 `server/README.md`「异步视频合成」「执行日志」；Remotion 资产在合成中的用法见 `docs/remotion-video-composition.md`。改动前先读对应部分。操练场界面见 `client/src/features/video_composition/AGENTS.md`，Remotion 叠加渲染见 `server/src/server/remotion_templates/AGENTS.md`，文案切片见 `server/src/server/segmentation/AGENTS.md`。

## 请求与模式

- 普通入口由服务端按原始 `text`／`copy` 与顶层 `audioUrl` 判定模式，保存在 `video_compositions.data.request.compositionMode`，调用方不能指定。`copy` 在判定之后才合并成 `text`；`videoUrl` 与背景音乐不参与分流。
- [分段混剪](api.md#me--tc-分段混剪) 仅由 `/segmented` 创建。ME / TC 共享已选素材和逐段配音，忽略顶层 `audioUrl`，不调用 ASR 或召回。首条音轨确定每组的毫秒边界，组内画面按顺序累计后取微秒切点。小缺口先定格以免闪切，素材用尽后只在本组补齐，头尾不变速、不循环。配音、画面时长及补时计划一起保存，恢复不重复探测。ME 在封存资产前去掉动效，仅修改任务副本。
- 分段受理按[接口约定](api.md#me--tc-分段混剪)限制组数、素材数并校验各组正文。可选 `requestId` 和原始 JSON 用于幂等重试，独立于操练场。分段任务及通知使用 `seg_` 前缀的数据库状态隔离旧调度器，只在存储层转换为公共状态。
- 分段探测和回调使用 `public_http` 直连经校验的公网地址，保留原 Host 与 TLS 主机名，禁用代理和跳转。FFprobe 只读取限量暂存的文件句柄，不直接接收分段 URL。
- `videoUrl` 的空字符串 `""` 按 null 处理，兼容请求与快照；非空地址保持原样并校验，standard 仍必须提供有效视频地址。
- 未指定逐镜时长的情景展示（`materials_voice`）或端侧叠加任务，素材总时长不足且最后一项是图片时，仅延长末图至成片结束，保存补足后的时长供恢复复用。末尾视频和未提供 `overlayUrl` 的无声模式不自动补足。
- 恢复任务经 `CompositionRequest.from_snapshot` 读取保存的模式；没有模式字段的旧任务按原 URL 规则恢复，不按新规则重判。
- `processRules.videoDuration` 只接受 JSON 有限正数（整数或小数），布尔值与数字字符串返回 422、不创建任务。
- 端侧纯素材分镜的 `processRules.shotDurations` 与 `materials` 一一对应，空口播也保留画面。服务端保存实际使用的时长并按原切点恢复，校验规则见 [合成 API](api.md)。未传逐镜时长的请求沿用原排片逻辑。
- 普通 `standard` 口播仅在 `materials` 非空时要求匹配配置并发起素材匹配。省略字段或传 `[]` 都只用数字人画面，`null` 仍返回 422。新任务的执行快照统一省略空列表，避免旧进程按字段存在性触发匹配。`raw_request` 保留原始 JSON 供幂等比对。
- 匹配请求的可选 `audio_duration` 只来自 FFprobe 音频文件总秒数，不主动舍入、不替换 ASR 合成时钟；探测失败省略字段并继续，省略原因须落到 `matching` 模块的持久化输出。跳过匹配及恢复已有匹配任务时不新增探测。
- 普通 standard 任务在组装前将总长统一限制为 ASR 音频与数字人画面轨时长的较小值（画面时长向下取整到毫秒）。切片、匹配及旧 `subtitle_parts` 一起裁尾，跨截点的完整中英文文字和关键词保留；原始上游结果留在执行日志。翻译为判断可见性提前探测的画面时长保存为 `avatar_probe_ms`，组装与恢复复用。只有裁尾完成才能写入 `avatar_duration_ms`。已生成 Remotion 结果的历史任务和操练场封存样本沿用原快照。

## 字幕上限

- [分镜字幕](api.md#分镜字幕)的 `layoutRevision` 必须使用本次测量的模板和字效快照、输出画布及单行容量生成。同 ID 覆盖发布时模板更新时间可能不变，计算版本时不要重新读取资产。
- 有字幕文案时，ASR 之前按冻结模板算出 `max(1, 最小单行全角字容量 - 2)`，作为字数告警阈值传给切片的 `max_segment_chars`（切段策略见[切片约定](../segmentation/AGENTS.md)）。IMS 按字号与位置估算；Remotion 按封存源码、默认值合并摆放覆盖，在共享渲染准入内用隔离浏览器测量全角样本，不能把 `fontSize` 当实际尺寸。新槽位 `text_target=subtitle` 替代的 IMS 字幕不参与；旧 `businessTarget` 两者共存取较小容量。
- 测量不缩字、不移动摆放，遵守发布正文长度契约；逐栏填入样本并检查正文/关键词样式、换行、裁切、宿主变换和输出画布的 cover 裁切。它只代表预览时序下的样本容量，最终文案/关键词/时序仍由成片排版预检核验。无数字字号参数的旧字效也实测。双语字效每组为中文、英文两行，容量按内容组数测量（两行资产一组，四行资产两组），`textEn` 保留对应译文。
- 容量随任务保存，恢复时复用；标题、英文译文与操练场已有的切片不重切。放不下一字以 `subtitle_capacity_too_small` 失败；字体、浏览器或字效无法测量以 `subtitle_capacity_unavailable` 失败，不回退隐藏的 IMS 样式，两者均在 template 阶段、ASR 和模型调用之前。失败根因仅进私有诊断，成功、失败和取消均释放名额并清理样本。
- 仅服务端渲染且在成片中可见的双语字效按冻结的 `textEn.maxLength` 约束单条字幕和完整标题。翻译与组装共用可见区间和标题分行规则，`overlayUrl` 跳过这些约束。超限时只精简该条译文及英文关键词，不截断、不改原切片、不重翻已封存结果。四行标题中英文非空行数不符或重译耗尽以 `translation_failed` 结束。

## 数字人效果

- 编辑器 `avatar_preview` 在普通任务和操练场冻结模板时移除，不进入合成快照；人脸定位只用真实视频检测结果。

- 圆形蒙版与同屏圆形头像共用一次人脸检测。按输出帧率分别对齐起点与时长，有黑底蒙版时优先采样其实际区间。只用头像时优先采样首个至少 0.1 秒的可见同屏区间，全部更短时取覆盖首段起点的源帧。旧模板没有 `circleAvatar` 时沿用片头采样。采样不改变显示区间。定位和有效时段或明确无脸结果保存为 `avatar_opening`，旧快照缺少起点时从 0 秒开始。恢复时复用，读取或检测故障仍然报错。
- 蒙版只在选定区间覆盖业务画面，数字人使用成片绝对源时间。`playback.visible_split_intervals` 按头像时段与素材求交集，再扣除黑底蒙版，供人物窗口、描边、抠像地域检查、IMS 与 Remotion 字幕切换位置使用。头像自动叠在原素材上，内描边与头像共用同一正方形窗口，宽度为零时不生成图片。
- 三种同屏布局都只在 standard 模式命中素材时生效；纯素材模式忽略所有数字人效果。
- YuNet 模型随包放在 `models/`、部署随 wheel；增删或升级模型时同步 `server/README.md` 里的来源、版本与许可声明。

## 转场

- 新任务以真实成片总秒数 `T` 计算最小切镜中心间隔 `min(12, max(4, 8 * sqrt(T / 160)))`；关键词首尾各保留近侧，首尾不足间隔时仍保留两次、中间不加，无词时全部切镜也须限频。候选、短镜头与按序筛选细则见 `server/README.md`「模板接口」。
- IMS 与 Remotion 共用选点，候选检查顺序不受任务 ID 或模板效果选择影响；随机效果仍按任务种子分配。受理时固定 `transition_spacing="ordered"`；已有 `true` 快照保留旧动态洗牌，缺少标识的任务保留更早策略，不能让恢复的 IMS 转场与已保存的 Remotion 产物错位。

## 成片转存

- IMS 渲染完成后，成片必须转存到 ZOS 的 `imv/video_composition/{task_id}.mp4`，并截第 3 帧存为同名 `.png`；只给这两个对象设 `public-read`，核对大小与匿名读取后才算成功。转存失败不能把 IMS 临时直链当成功结果返回。
- PNG 地址不进入 GET 或回调；旧的成功任务不补图。ZOS 凭据只读服务端环境，不进入客户端配置头或任务快照。

## 上下蒙版

- 两栏全宽、贯穿全片，覆盖原视频、不改变构图；层级在主体与 IMS 转场之上，全局效果、Remotion 与文字之下。
- 后端用 Pillow 按与客户端相同的四舍五入规则生成整数像素的透明 PNG，在线程池里上传 ZOS；IMS 用实际画布像素宽高，与 SDK 预览的单位（Width/Height=1 表示铺满）不能直接互换。
- 渐变按与客户端相同的 sRGB 通道逐行插值及四舍五入生成，栏内不透明，范围外保持结束色；参数契约见模板模块。
- 非空图片引用优先于颜色和渐变。读取任务快照引用的 PNG，按[模板的图片适配方式](../template/AGENTS.md#保存契约)与实际栏宽高计算取景，按 Alpha 叠加，不填底色。停用和零像素栏跳过读取，模板换图不改变冻结任务。
- 任务保存 `frame_mask_url`，恢复时复用；缺图或上传失败时不提交没有蒙版的成片。

## Remotion 叠加

- 合成侧解析 Remotion 资产业务参数的代码放在 `remotion_content.py`，读取已发布资产的契约，不修改 Agent 生成或发布流程；动态时长声明与固定时钟映射由 `remotion_templates/retiming.py` / `remotion-timing.mjs` 与单 Sprite 渲染共用。
- AI 气泡字从快照读取 `editor.fixed_text` 和可选的 `fixed_text_en`，按实际片长解析起点与时长。每次摆放独立渲染，所有行同时出现，关键词为空。不依赖标题、切片或译文，无声模式也要检查渲染环境。
- 绑定文字和转场用 `text_target`／`transition_boundary` 槽位，旧的 `editor.remotion.businessTarget` 保留兼容，两者都有时新字段优先。
- 渲染前在共享渲染名额内做与叠加渲染相同的排版预检，放不下以 `remotion_text_too_long` 失败；排版调整只改这次渲染的摆放，不改保存的摆放。普通合成和操练场共用 IMS 渲染入口，单任务最多同时处理两个 15 秒块。整段叠加从 0 秒加入 IMS 最后一条视频轨，实际输出的 IMS 文字在它上层。H.264 彩色片和灰度遮罩均核验上传成功后才把两个地址一起持久化，提交时分别写入 `MediaURL` 和 `MaskVideoUrl`。透明 WebM 及其历史快照只提供 `MediaURL`。发布 TSX 必须在组装时间线前记录到 `remotion.input`，实际渲染源码也在 `remotion` 模块按指纹保存。同字段内相同正文引用复用，不跨输入输出复用，实例只记指纹，源码仍按统一规则脱敏。
- 英文标题和字幕固定单行：普通双栏字效作用在英文上只用上栏（英文标题的换行按空格合并、英文字幕不按句分组），另缩到能单行显示的最大字号，避免中英双语出现四行；启用英文字幕时英文字幕向下、中文字幕向上展开，两条字幕不互相压住。
- 双语字效（声明 `textEn` 的资产）绑定中文标题或字幕时，由同一个字效显示两种语言。两行资产每切片一个实例；四行资产按同句最多两个切片分组，原文、译文分别用换行连接，受各自长度上限及行起点上限约束。组内同时出现，行起点如 `[0, 0, 30, 30]`；不做单行退化也不朝另一语言展开。标题四行资产保留两组分行，中英行数必须一致。中文关键词照常注入（英文关键词不注入）；英文独立字效及 IMS 文字不再渲染，缺少译文按内容错误终止。
- Remotion 的 Agent、组合器、校验、发布与编辑预览以 upstream/dev 为准；合成侧只保留 Chrome 多进程配置和合成所需的渲染适配，后续修改等真实测试反馈后再做。
- 合成侧 Remotion 失败时，在清理前把 `worker.log` 与完整异常链私有保存（目录权限 0700）。任务状态 GET 与回调只保留安全摘要；模块日志在详情保存成功后只留摘要、可用错误码和详情路径，保存失败则保留完整脱敏诊断。异常链与 worker 输出分别按正文指纹保存，相同内容复用、不同诊断保留；与普通错误共用原子写入，只复用正文完整一致的文件，损坏时重写。排障日志接口的 `error` 选项读取详细正文。诊断写入失败不覆盖原任务错误。
- 请求携带 `overlayUrl`（客户端渲染的透明 WebM）时，按公网 URL 校验，并在受理预检检查 `ffmpeg`/`ffprobe` 及 `libvpx-vp9`/`libvpx` 解码器支持；普通叠加任务在数据库使用 `ovl_` 状态前缀、携带 `processRules.shotDurations` 的逐镜定时叠加任务使用 `ovlt_` 状态前缀与旧版工作进程隔离（对外保持公共状态）。普通创建入口同时支持可选 `requestId` UUID 幂等去重（同键换输入返回 409）。携带 `overlayUrl` 时跳过服务端 Remotion 隔离环境检查与浏览器字幕容量测量，纯素材允许单图延长至目标时长；组装阶段经 `client_overlay.prepare` 安全下载、限制分辨率（≤ 4096×4096）与时长（≤ 600 秒）、在受限子进程下用 `libvpx` 核验 `yuva420p` + `alpha_mode=1`、执行确定性无损 `ffmpeg -c:v copy -fflags +bitexact` 重封装补齐流级 `DURATION`，按产物 `SHA-256` 写入 `{prefix}/overlays/{sha256[:2]}/{sha256}.webm` 并通过 `zos.upload_public_if_absent` 先做 `head_object` 判重去重，随后复用 `remotion.append_track` 接入 IMS 叠加轨。客户端直传入口 `POST /api/v1/video-compositions/overlays` 在 multipart 解析落盘前即按 `Content-Length` 与流式接收字节拦截超大请求体，再复用同一 `client_overlay.ingest_file` 校验重封装与内容哈希去重发布（413/422/503 区分超限、格式非法与环境缺失），供批量镜头方案复用。所有相关步骤与错误均归类到现有 `remotion` 日志模块，不新增日志目录。

## 执行日志

- 日志的归类、引用、脱敏、写入与容量清理都只在 `execution_log.py`。新任务写到 `server/.log/video_composition/<task_id>/` 的九个模块文件（只新增 `remotion`、`ims`）；不再创建、读写或迁移数据库日志表，已有的表不自动删除。
- 新事件唯一归属：翻译留在 `segmentation`；字幕容量在 `template`；画面准备与裁尾在 `timeline`；透明视频在 `remotion`；提交、轮询和取址在 `ims`；成片转存在 `zos`。历史记录不迁移、不双写，缺少新模块返回空数组。业务对象、数组和长文本仅在同模块同字段内、引用更短时去重，同条记录内部也适用；各字段保留自己的原文，不跨模块或字段引用。执行事件元数据不合并，错误详情文件仍只按完整诊断内容复用，不按摘要合并。
- 业务事务提交后才把日志快照入队，由单个后台线程顺序写入；队列满时提交线程等待，不丢记录。凭证一律脱敏。
- 九模块写入先原子发布完整临时恢复快照，再替换模块文件，全部成功才删除快照；正常完成后仍只有九份模块 JSON，不新增目录或永久指针。中断后查询只读完整快照，启动或下次写入完成恢复；待恢复任务不参与容量清理。该约定不保证断电耐久性或未落盘队列不丢失，文件流程见 `server/README.md`「执行日志」。
- 日志查询直接读取本机文件，不依赖任务数据库、不等待队列、不追加查询日志；只在 HTTP 边界校验 UUID 与模块枚举。九模块返回字段内去重结果，读取时将旧跨模块引用转换为字段内引用、不写回历史文件；`error` 返回任务内全部详细错误文件。读取规则仍集中在 `execution_log.py`，接口契约见 `api.md`「查询任务日志」。该排障接口无客户端入口、无鉴权，不表示存在用户权限隔离。

## 操练场

- `POST /api/v1/video-compositions/playground` 读取随包的 `playground_samples/{mode}.json`，缺失返回 409。样本只含可复用的准备结果，不放回调、凭据或渲染结果；受理时重新固定模板与 Remotion 快照、跳过内容准备，之后与普通合成共用同一流程，成品存 ZOS `imv/playground/`。
- 三种模式均提供随包样本；纯素材样本复用已封存的中英准备结果并核实媒体时长，来源与截取规则见 `api.md`。新增或替换样本须验证完整性与实际合成时间线，不在运行时从数据库或执行日志补齐。
- 操练场可选 `requestId` UUID 标识一次提交；同键同样本/模板返回已持久化任务，不重新准备或渲染，同键不同输入返回 409。数据库任务主键约束并发受理，重启保留去重；不带键的旧客户端仍每次创建新任务。请求头凭据不参与幂等比较，也不替换原任务绑定的凭据。
- 共享的 ZOS S3 客户端遵循 `HTTP(S)_PROXY`/`NO_PROXY`，大文件串行分片上传，保持 TLS 校验。
- 本地镜头素材秒传与上传（`material_upload.py`）：`POST /api/v1/video-compositions/materials/check` 与 `POST /api/v1/video-compositions/materials` 统一按文件内容 SHA-256 写入 `imv/video_composition/materials/{sha256[:2]}/{sha256}.{ext}`，复用 `zos.check_public_object` 与 `zos.upload_public_if_absent` 在客户端上传前零流量秒传、上传时兜底去重，并校验扩展名白名单、体积上限（200 MiB）与媒体有效性。图片通过像素上限检查后必须实际解码。视频时长规则与合成探测一致，仅确认单流后可回退容器时长。
- 千问 TTS 配音合成（`qwen_tts.py`）：`POST /api/v1/video-compositions/tts` 复用 `ASRSettings.dashscope_api_key` 调用百炼 `qwen3-tts-flash`，按每镜 0.1 秒格（48 kHz 单声道 PCM，超长双级 `atempo` 保音高加速、不足/空镜补静音）拼接标准 WAV，并以脚本内容哈希先查 ZOS `imv/video_composition/tts/{sha256[:2]}/{sha256}.wav` 实现零计费秒传复用。
