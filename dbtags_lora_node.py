# -*- coding: utf-8 -*-
"""ComfyUI-Easy-DanWiki multi-slot LoRA loader node.

Compatibility first: every slot is loaded by calling ComfyUI's own
nodes.LoraLoader.load_lora(...) exactly as a chain of native LoraLoader nodes
would (native metadata handling, model-family support, caching and
load_lora_for_models all stay untouched). No custom tensor/model code here.

Registered under a new class key only; native LoraLoader / old workflows are
not replaced or modified. Slot 1 uses the native input names; slots 2..6 are
optional and default to the sentinel 「（不使用）」 (skipped).
"""

import folder_paths
import nodes

LORA_NONE = "（不使用）"
LORA_TOTAL_SLOTS = 6  # slot 1 + optional slots 2..6


class EasyDanWikiLoraLoader(nodes.LoraLoader):
    CATEGORY = "ComfyUI-Easy-DanWiki"
    DESCRIPTION = (
        "ComfyUI-Easy-DanWiki 多槽位 LoRA 加载器：每个槽位直接调用原生 "
        "LoraLoader.load_lora，等同于串联多个原生 LoraLoader；"
        f"最多 {LORA_TOTAL_SLOTS} 个槽位，选「不使用」的槽位跳过。"
    )
    SEARCH_ALIASES = ["lora", "load lora", "apply lora", "lora loader",
                      "multiple lora", "multi lora", "danwiki lora",
                      "easydanwiki"]
    DBTAGS_LORA_NODE = True

    @classmethod
    def INPUT_TYPES(cls):
        loras = [LORA_NONE] + list(folder_paths.get_filename_list("loras"))
        required = {
            "model": ("MODEL", {"tooltip": "要应用 LoRA 的扩散模型。"}),
            "clip": ("CLIP", {"tooltip": "要应用 LoRA 的 CLIP。"}),
            "lora_name": (loras, {
                "default": LORA_NONE,
                "tooltip": "LoRA 槽位 1；选「（不使用）」则跳过此槽位。",
            }),
            "strength_model": ("FLOAT", {
                "default": 1.0, "min": -100.0, "max": 100.0, "step": 0.01,
                "tooltip": "槽位 1 模型强度。",
            }),
            "strength_clip": ("FLOAT", {
                "default": 1.0, "min": -100.0, "max": 100.0, "step": 0.01,
                "tooltip": "槽位 1 CLIP 强度。",
            }),
        }
        optional = {}
        for i in range(2, LORA_TOTAL_SLOTS + 1):
            optional[f"lora_name_{i}"] = (loras, {
                "default": LORA_NONE,
                "tooltip": f"LoRA 槽位 {i}；选「（不使用）」则跳过此槽位。",
            })
            optional[f"strength_{i}"] = ("FLOAT", {
                "default": 0.8, "min": -100.0, "max": 100.0, "step": 0.01,
                "tooltip": f"槽位 {i} 的模型/CLIP 强度。",
            })
        return {"required": required, "optional": optional}

    RETURN_TYPES = nodes.LoraLoader.RETURN_TYPES
    RETURN_NAMES = ("MODEL", "CLIP")
    FUNCTION = "load_loras"

    def load_loras(self, model, clip, lora_name, strength_model,
                   strength_clip, **kwargs):
        # Slot 1 (native-compatible names) + extra slots; each non-sentinel
        # slot delegates to native nodes.LoraLoader.load_lora, i.e. exactly
        # the same behavior as chaining that many native LoraLoader nodes.
        entries = [(lora_name, strength_model, strength_clip)]
        for i in range(2, LORA_TOTAL_SLOTS + 1):
            name = kwargs.get(f"lora_name_{i}", LORA_NONE)
            if not name or name == LORA_NONE:
                continue
            s = kwargs.get(f"strength_{i}", 0.8)
            try:
                s = float(s)
            except (TypeError, ValueError):
                s = 0.8
            entries.append((name, s, s))
        for name, sm, sc in entries:
            if not name or name == LORA_NONE:
                continue
            model, clip = nodes.LoraLoader.load_lora(
                self, model, clip, name, sm, sc)
        return (model, clip)
