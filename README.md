# ComfyUI-Easy-DanWiki

<img width="2114" height="1751" alt="head" src="https://github.com/user-attachments/assets/e480bf39-8430-40b6-9e24-55e070e316fb" />

> 还在面对琳琅满目的 TAG 候选列表，不知道该选哪个？
>
> **ComfyUI-Easy-DanWiki** 在 [ComfyUI-Custom-Scripts](https://github.com/pythongosssss/ComfyUI-Custom-Scripts) 的 TAG 自动补全功能基础上，加入了 **Danbooru Wiki 详情悬浮窗** 和 **LoRA 工作流**：选 TAG 的同时在独立小窗里看释义、示例图和标签组，还能管理 LoRA、抽卡、套用预设、生成预览图。

📖 **[使用指南](docs/user-guide/README.md)**：配真实界面截图，从补全选词、示例图到 LoRA 面板逐项说明。

## ✨ 功能

### 🔍 TAG 自动补全 + 详情悬浮窗

输入 TAG 自动出候选，选中即在**独立悬浮小窗**里查看 Danbooru Wiki 释义、示例图和所属标签组。

* 悬浮窗可拖动、缩放、收成屏幕边的 Wiki 标签，能同时开多个标签页
* 双击标签页一键关闭全部；悬停示例图看大图，悬停链接看预览卡
* 点顶栏名字复制标签名，`＋` 把当前标签加进输入框
* 中 / 英 / 拼音 / 别名都能搜，候选直接带中文名和热度
* 标签组（91 组）与条件搜索：`组:`、`sc:`、`lora:`
* 也可切换为右侧卡片面板或关闭，按习惯来

<img width="320" alt="Wiki 详情悬浮窗" src="assets/readme/hud.png" />

### 🎨 示例图包与联网补图

* 分类图包点一下自动下载，可续传，支持代理
* 缺图时可联网补图，按内容分级、带缓存
* 不装图包也能用：联网补图可单独工作

<img width="420" alt="示例图包与联网补图" src="assets/readme/imgpack-fetch.png" />

### 🧩 LoRA 面板

选中 LoRA 节点自动弹出，启停、调强度、切版本不用来回改节点。

* 点卡片启用 / 关闭，滚轮调强度（`Shift` 快调），切换版本、收藏
* 原生单 LoRA 节点和插件多 LoRA 节点（最多 16 个）都支持，只改模型强度
* 触发词可绑定到指定提示词框，启停、套用预设自动同步
* 支持目标锁定、搜索、平铺 / 列表视图

<img width="340" alt="LoRA 面板" src="assets/readme/lora-panel.png" />

### 🎲 抽卡与预设

* 随机抽卡：只改没锁定的 LoRA 强度，想保住的点一下锁定
* 预设：整套 LoRA 组合一键保存 / 套用，自动同步触发词
* 预设带预览图，悬停查看高清大图

<img width="330" alt="随机抽卡" src="assets/readme/roll.png" /> <img width="360" alt="LoRA 预设" src="assets/readme/preset.png" />

### 🪄 生成 LoRA 预览图

没图的 LoRA 可以让你自己的 ComfyUI 画几张，自动成为它的预览图。

* 一键生成缺失预览，可设本次上限、可取消
* 底模、尺寸、提示词、步数等生成参数都可调
* 只画还没有预览图的 LoRA

<img width="380" alt="生成 LoRA 预览图" src="assets/readme/preview-gen.png" />

### ⚙️ 主题与设置

* 16 套内置主题 + 自定义配色，字号、行高、字体、宽度、透明度可调
* 全部设置集中在一个窗口，带搜索试验台
* 一键导出 / 导入配置，可全部恢复默认

<img width="420" alt="主题与设置" src="assets/readme/theme.png" />

### ⌨️ 快捷键与手势

* `Ctrl+Alt+L` 展开 / 收起 LoRA 面板，`Ctrl+Enter` 直接套用选中的 LoRA 候选
* 双击释义小窗标签页关闭全部标签页，`Esc` 逐层关闭
* `[` `]` 快速切换候选，滚轮调 LoRA 强度，`Shift` 快调

---

## 📦 安装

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

## 🗃️ 数据

TAG 与 Wiki 数据来源于 **Danbooru 快照**，快照时间：

**2026-08-15**

当前数据规模：

| 数据         |     数量 |
| ---------- | -----: |
| TAG（≥50 帖） | 30,442 |
| 中文 Wiki 释义 | 26,487 |
| Wiki 内链    | 24,543 |
| 带图片 TAG    |  9,756 |

> Wiki 图片为独立数据包，需要在release中额外下载后才能使用图片功能。

---

## 🙏 致谢

本项目的自动补全功能基于：

* [ComfyUI-Custom-Scripts](https://github.com/pythongosssss/ComfyUI-Custom-Scripts)
  感谢 **pythongosssss** 提供了非常扎实的自动补全代码基础，本项目大量功能建立在此之上。

* [Maple Font](https://github.com/subframe7536/maple-font)
  提供字体支持。

* [emacsmirror/glass-tty-theme](https://github.com/emacsmirror/glass-tty-theme)
  提供字体支持。

---

## 📄 License

[MIT + NO CLAUDE License (MITNC-1.0)](LICENSE)（来源：[the-shop/mitnc](https://github.com/the-shop/mitnc) 的第一版协议）
