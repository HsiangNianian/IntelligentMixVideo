/** 校验 MSI 桌面名称指向实际安装目录中的程序资源；运行 bun test ./.github/scripts。 */

import { test } from "bun:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// 默认和自定义目录都必须得到完整资源路径，不能依赖其他 MSI 组件的文件状态（ICE69）。
test.each(["C:\\Program Files\\IntelligentMixVideo\\", "D:\\我的应用\\IMV\\"])(
  "MSI desktop name resolves the installed executable under %s",
  (installDir) => {
    const root = new URL("../../client/src-tauri/", import.meta.url);
    const config = JSON.parse(readFileSync(new URL("tauri.conf.json", root), "utf8"));
    const manifest = Bun.TOML.parse(readFileSync(new URL("Cargo.toml", root), "utf8"));
    const fragment = readFileSync(new URL("installer/desktop-name.wxs", root), "utf8");
    const entry = fragment.match(/<IniFile\b[^>]*\bId="DesktopName"[^>]*\/>/)?.[0];
    assert(entry, "MSI must manage the desktop display name");
    const attributes = Object.fromEntries(
      [...entry.matchAll(/(\w+)="([^"]*)"/g)].map((match) => [match[1], match[2]]),
    );
    assert.equal(attributes.Directory, "DesktopFolder");
    assert.equal(attributes.Name, "desktop.ini");
    assert.equal(attributes.Section, "LocalizedFileNames");
    assert.equal(attributes.Key, `${config.productName}.lnk`);
    assert.equal(attributes.Action, "addLine");
    const properties = { INSTALLDIR: installDir, ProductVersion: config.version };
    const value = attributes.Value.replace(/\[([^\]]+)\]/g, (_, property) => {
      assert(Object.hasOwn(properties, property), `Unexpected MSI reference: ${property}`);
      return properties[property];
    });
    const binary = config.mainBinaryName ?? manifest.package.name;
    assert.equal(value, `@${installDir}${binary}.exe,-26001;v${config.version}`);
  },
);
