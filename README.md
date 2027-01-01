# ComfyUI-Easy-DanWiki

<img width="2114" height="1751" alt="头图" src="https://github.com/user-attachments/assets/e480bf39-8430-40b6-9e24-55e070e316fb" />

> 还在面对琳琅满目的标签候选列表，不知道该选哪个？
>
> **ComfyUI-Easy-DanWiki** 在 [ComfyUI-Custom-Scripts](https://github.com/pythongosssss/ComfyUI-Custom-Scripts) 的标签自动补全功能基础上，加入了 **Danbooru Wiki 详情悬浮窗** 和 **LoRA 工作流**：选标签的同时在独立小窗里看释义、示例图和标签组，还能管理 LoRA、抽卡、套用预设、生成预览图。

**文档**：[使用指南](docs/user-guide/README.md)（配真实界面截图，从补全选词、示例图到 LoRA 面板逐项说明）· [示例图包手动安装](docs/IMAGE-PACK-GUIDE.md)

## 功能

### 标签自动补全 + 详情悬浮窗

输入标签自动出候选，选中即在**详情悬浮窗**里查看 Danbooru Wiki 释义、示例图和所属标签组。

* 悬浮窗可拖动、缩放、收成 `Wiki` 小标签，能同时开多个标签页
* 点 `×` 或双击顶栏空白处收成 `Wiki` 小标签，继续打字不会自动弹回；右键标签彻底关闭
* 双击标签页一键关闭全部；悬停示例图看大图，悬停链接看预览卡
* 点顶栏名字复制标签名，`＋` 把当前标签加进输入框
* 中 / 英 / 拼音 / 别名都能搜，候选直接带中文名和热度
* 标签组（91 组）与条件搜索：`组:`、`sc:`、`lora:`
* 也可切换为右侧卡片面板或关闭

<img width="300" alt="详情悬浮窗" src="assets/readme/hud.png" />

### 示例图包与联网补图

* 分类图包点一下自动下载，可续传，支持代理
* 缺图时可联网补图，按内容分级、带缓存
* 不装图包也能用：联网补图可单独工作

<img width="420" alt="示例图包与联网补图" src="assets/readme/imgpack-fetch.png" />

### LoRA 面板

选中 LoRA 节点自动弹出，启停、调强度、切版本不用来回改节点。

* 点卡片启用 / 关闭，滚轮调强度（`Shift` 快调），切换版本、收藏
* 原生单 LoRA 节点和插件多 LoRA 节点（最多 16 个）都支持，只改模型强度
* 触发词可绑定到指定提示词框，启停、套用预设自动同步
* 支持目标锁定、搜索、平铺 / 列表视图

<img width="340" alt="LoRA 面板" src="assets/readme/lora-panel.png" />

### 抽卡与预设

* 随机抽卡：只改没锁定的 LoRA 强度，想保住的点一下锁定
* 预设：整套 LoRA 组合一键保存 / 套用，自动同步触发词
* 预设带预览图，悬停查看高清大图

<img width="330" alt="随机抽卡" src="assets/readme/roll.png" /> <img width="360" alt="LoRA 预设" src="assets/readme/preset.png" />

### 生成 LoRA 预览图

没图的 LoRA 可以让你自己的 ComfyUI 画几张，自动成为它的预览图。

* 一键生成缺失预览，可设本次上限、可取消
* 底模、尺寸、提示词、步数等生成参数都可调
* 只画还没有预览图的 LoRA

<img width="380" alt="生成 LoRA 预览图" src="assets/readme/preview-gen.png" />

### 主题与设置

* 16 套内置主题 + 自定义配色，字号、行高、字体、宽度、透明度可调
* 全部设置集中在一个窗口：外观 / 补全与搜索 / 悬浮窗与预览 / LoRA / 数据与维护 5 个页签，带设置搜索和搜索试验台
* 一键导出 / 导入配置，可全部恢复默认

<img width="720" alt="主题与设置" src="assets/readme/theme.png" />

### 快捷键与手势

| 操作 | 作用 |
|---|---|
| `Ctrl+Alt+L` | 展开 / 收起 LoRA 面板 |
| `Ctrl+Enter`（在 `lora:` 候选上） | 直接套用选中的 LoRA |
| 双击任意标签页 | 关闭全部标签页并清空详情悬浮窗 |
| `Esc` | 关闭最上层小窗；再按一次关掉候选 |
| `[` `]` | 上一个 / 下一个候选 |
| 卡片上滚轮 / `Shift`+滚轮 | 调 LoRA 强度 / 快调（默认 0.03 / 0.5） |

更多键位见 [快捷键与手势速查](docs/user-guide/10-快捷键与手势.md)。

---

## 安装

### 方法一：Git

进入 ComfyUI 的 `custom_nodes` 目录：

```bash
cd ComfyUI/custom_nodes
git clone https://github.com/SANLVZHETANG/ComfyUI-Easy-DanWiki
```

然后重启 ComfyUI。

### 方法二：下载 ZIP

1. 点击本页面右上角的 **Code → Download ZIP**
2. 解压得到 `ComfyUI-Easy-DanWiki-main` 文件夹
3. 将文件夹重命名为 `ComfyUI-Easy-DanWiki`
4. 将整个文件夹放入：

```text
ComfyUI/custom_nodes/
```

5. 重启 ComfyUI

---

## 数据

标签与 Wiki 数据来自 **Danbooru 快照**，本地索引构建于 2026-10-13，当前规模：

| 数据 | 数量 |
|---|---:|
| 标签（通用 / 角色 / 版权 / 元数据） | 73,189 |
| 带中文名（译名 / 别名） | 69,023 |
| 有 Wiki 释义 | 62,939 |
| 有相关标签链接 | 54,223 |
| 有示例图 | 22,009 |
| 标签组 | 91 组 |

> 示例图是独立数据包：在设置里装好示例图包，或开启联网补图，才会显示图片（见 [使用指南 04](docs/user-guide/04-示例图包与联网补图.md)）。

---

## 致谢

本项目的自动补全功能基于：

* [ComfyUI-Custom-Scripts](https://github.com/pythongosssss/ComfyUI-Custom-Scripts)
  感谢 **pythongosssss** 提供了非常扎实的自动补全代码基础，本项目大量功能建立在此之上。

* [Maple Font](https://github.com/subframe7536/maple-font)
  提供字体支持。

* [emacsmirror/glass-tty-theme](https://github.com/emacsmirror/glass-tty-theme)
  提供字体支持。

---

## 许可协议（License）

[MIT + NO CLAUDE License (MITNC-1.0)](LICENSE)（来源：[the-shop/mitnc](https://github.com/the-shop/mitnc) 的第一版协议）
