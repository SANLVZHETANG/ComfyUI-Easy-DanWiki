# -*- coding: utf-8 -*-
"""ComfyUI-Easy-DanWiki model-only multi-slot LoRA loader.

Compatibility first: every slot is applied by ComfyUI's own native
nodes.LoraLoaderModelOnly.load_lora_model_only(...) using one native loader
instance per slot (same native caching / metadata handling / model-family
behavior as chaining native LoRA model loaders). No custom tensor/model code.

The number of usable slots is the node's `slot_count` (1..16, auto-managed);
extra slot widgets stay hidden in the frontend and are skipped. Slot 1 keeps
the native input names (lora_name / strength_model); slots 2..N are optional.
The sentinel 「（不使用）」 skips a slot. Native nodes and old workflows are
untouched; this node registers under its own class key only.
"""

import folder_paths
import nodes

LORA_NONE = "（不使用）"
LORA_MAX_SLOTS = 16
LORA_DEFAULT_SLOTS = 1


class EasyDanWikiLoraLoader(nodes.LoraLoaderModelOnly):
    CATEGORY = "ComfyUI-Easy-DanWiki"
    DESCRIPTION = (
        "ComfyUI-Easy-DanWiki 仅模型多槽位 LoRA 加载器：每个槽位调用原生 "
        "LoraLoaderModelOnly 的加载方法；槽位数可在节点或悬浮面板调整"
        f"（1-{LORA_MAX_SLOTS}，自动维护），不修改 CLIP 强度。"
    )
    SEARCH_ALIASES = ["lora", "load lora", "apply lora", "lora loader",
                      "model only lora", "multiple lora", "multi lora",
                      "danwiki lora", "easydanwiki"]
    DBTAGS_LORA_NODE = True

    @classmethod
    def INPUT_TYPES(cls):
        loras = [LORA_NONE] + list(folder_paths.get_filename_list("loras"))
        required = {
            "model": ("MODEL", {"tooltip": "要应用 LoRA 的扩散模型（仅模型，不改 CLIP）。"}),
            "lora_name": (loras, {
                "default": LORA_NONE,
                "tooltip": "LoRA 槽位 1；选「（不使用）」则跳过此槽位。",
            }),
            "strength_model": ("FLOAT", {
                "default": 1.0, "min": -100.0, "max": 100.0, "step": 0.01,
                "tooltip": "槽位 1 的模型强度（CLIP 不修改）。",
            }),
        }
        optional = {
            "slot_count": ("INT", {
                "default": LORA_DEFAULT_SLOTS, "min": 1, "max": LORA_MAX_SLOTS,
                "step": 1, "tooltip": "可用槽位数量（1-16，自动维护：已用+1 spare）；多余槽位在面板中隐藏。",
            }),
        }
        for i in range(2, LORA_MAX_SLOTS + 1):
            optional[f"lora_name_{i}"] = (loras, {
                "default": LORA_NONE,
                "tooltip": f"LoRA 槽位 {i}；选「（不使用）」则跳过此槽位。",
            })
            optional[f"strength_{i}"] = ("FLOAT", {
                "default": 0.8, "min": -100.0, "max": 100.0, "step": 0.01,
                "tooltip": f"槽位 {i} 的模型强度（CLIP 不修改）。",
            })
        return {"required": required, "optional": optional}

    RETURN_TYPES = ("MODEL",)
    RETURN_NAMES = ("模型",)
    FUNCTION = "load_loras"

    def __init__(self):
        super().__init__()
        # one native LoraLoaderModelOnly per slot -> native per-slot cache
        self._slot_loaders = {}

    def load_loras(self, model, lora_name, strength_model, **kwargs):
        try:
            count = int(kwargs.get("slot_count", LORA_DEFAULT_SLOTS))
        except (TypeError, ValueError):
            count = LORA_DEFAULT_SLOTS
        count = max(1, min(LORA_MAX_SLOTS, count))
        entries = []
        if count >= 1:
            entries.append((1, lora_name, strength_model))
        for i in range(2, count + 1):
            name = kwargs.get(f"lora_name_{i}", LORA_NONE)
            if not name or name == LORA_NONE:
                continue
            s = kwargs.get(f"strength_{i}", 0.8)
            try:
                s = float(s)
            except (TypeError, ValueError):
                s = 0.8
            entries.append((i, name, s))
        for idx, name, sm in entries:
            if not name or name == LORA_NONE:
                continue
            try:
                sm = float(sm)
            except (TypeError, ValueError):
                continue
            loader = self._slot_loaders.get(idx)
            if loader is None:
                loader = nodes.LoraLoaderModelOnly()
                self._slot_loaders[idx] = loader
            model = loader.load_lora_model_only(model, name, sm)[0]
        return (model,)
