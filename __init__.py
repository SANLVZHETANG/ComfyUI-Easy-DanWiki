"""
Danbooru bilingual prompt autocomplete extension.

Pure front-end extension: registers a web directory and loads the
backend routes (image serving + status) from dbtags_server.
"""

import importlib.util
import os
import sys

from . import dbtags_server

try:
    from .dbtags_lora_node import EasyDanWikiLoraLoader
    NODE_CLASS_MAPPINGS = {"EasyDanWikiLoraLoader": EasyDanWikiLoraLoader}
    NODE_DISPLAY_NAME_MAPPINGS = {
        "EasyDanWikiLoraLoader": "EasyDanWiki LoRA 加载器（原生兼容）",
    }
except Exception as _e:  # node registration must never break the web extension
    print("[dbtags] LoRA node registration skipped:", _e)
    NODE_CLASS_MAPPINGS = {}
    NODE_DISPLAY_NAME_MAPPINGS = {}

WEB_DIRECTORY = "./web"

__all__ = ["NODE_CLASS_MAPPINGS", "NODE_DISPLAY_NAME_MAPPINGS", "WEB_DIRECTORY"]
