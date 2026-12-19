# -*- coding: utf-8 -*-
"""ComfyUI-Easy-DanWiki LoRA loader node.

Drop-in compatible wrapper around ComfyUI's native LoraLoader: INPUT_TYPES,
RETURN_TYPES, FUNCTION and load_lora are all inherited unchanged, so loading
semantics / metadata handling / patching / cache keys stay exactly native.
It only registers under a new class key and is optional; native LoraLoader
and existing workflows are untouched.
"""

import nodes


class EasyDanWikiLoraLoader(nodes.LoraLoader):
    CATEGORY = "ComfyUI-Easy-DanWiki"
    DESCRIPTION = (
        "ComfyUI-Easy-DanWiki LoRA 加载器：加载行为完全继承原生 LoraLoader，"
        "额外配合插件悬浮面板/补全快速选取 LoRA、显示预览与触发词。"
    )
    SEARCH_ALIASES = ["lora", "load lora", "apply lora", "lora loader",
                      "danwiki lora", "easydanwiki"]
    DBTAGS_LORA_NODE = True
