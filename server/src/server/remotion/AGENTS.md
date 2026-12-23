# Remotion 渲染资源协作约定

适用于 `server/src/server/remotion/`，补充根目录与 `server/` 的 `AGENTS.md`。

Remotion 字效服务见 `server/src/server/remotion_templates/AGENTS.md`。

- `patches/` 里的 Bun 补丁针对锁定的 `@remotion/renderer@4.0.534`，把 Chrome 启动连接期限改为 90 秒，CJS 与 ESM 两份同步修改。安装一律用 `bun install --frozen-lockfile`，升级 Remotion 时复核补丁。外层渲染期限与逐帧超时不受影响。
- 沙箱在 `/var/cache/fontconfig` 存在时只读挂载它，复用字体缓存，避免每次 Chrome 启动扫描全部字体；目录缺失时保持 fontconfig 原有的回退。
- worker 的页面由 Remotion 生成为 `<html lang="en">`，沙箱 `LANG` 是 `C.UTF-8`，因此 Chrome 的中日共用汉字回退不带中文语言：装有 `fonts-noto-cjk` 时默认落到 TTC 的日文面。中文回退不能依赖页面语言或 `LANG`，只能由 `remotion_templates/fonts.py` 生成的 `fonts.conf` 里通用家族的 SC 优先生效；`loadManagedFonts` 设置的 `documentElement.lang` 只影响它自己加载的字体，不能当作修复。
- 排版预检与字幕容量用的 `tool-validation-host.tsx` 先等待 `loadManagedFonts` 加载 worker 提供的受管字体或完成有限回退，再挂载组件并开放测量（`/font-400.otf`、`/font-700.otf`、`/font-fallback.otf`，由 `tool-validation-worker.mjs` 从尝试目录的 `public/` 提供），fit/capacity 在首次加载宿主页面前完成一次字体诊断与替换，页面切换不能沿用诊断页的临时 FontFace；worker 的页面声明 `lang="zh-CN"`。否则测出的汉字字宽来自系统 TTC 的日文面，与成片不一致；加载不到时宿主仍要挂载并按页面回退测量，不能让预检变成基础设施故障。
- `overlay-worker.mjs` 捕获错误后必须立即以非零状态退出，由 bubblewrap 清理残留进程、宿主记录失败并释放共享渲染名额。不能只设置 `process.exitCode`：`openBrowser` 连接失败前产生的子进程可能让 Node 长期存活。
- worker 的私有日志只记浏览器启动、连接与稀疏的帧进度，不写业务正文。
- 叠加名额与整片合成的默认并发各为 12，`assembling` 包含等待 CPU/内存、渲染与上传。普通 IMS 与操练场每任务最多同时处理两个 15 秒分块。编码器按绝对帧号接收同一次绘制的 PNG，颜色和遮罩必须共用帧时钟。
- `imv-runtime.tsx` 是自由组件字效导入的内容运行时：`compose.mjs` 打包时把它内联进 Sprite（发布代码仍只导入 React 与 Remotion），`typescript.mjs` 按路径映射给类型检查，`tool-validation-worker.mjs` 的源码策略放行 `imv`。它的分行、关键词命中、行出现与测量标记必须与 `compose.mjs` 的文字块和合成侧的注入保持一致。
- 逐行测量按从 0 开始的 `data-imv-tier` 区分物理行，避免其他行重复的文字混入当前行。没有行标记的旧组件保留原文字匹配。整段排版测量仍覆盖所有绘制副本。
