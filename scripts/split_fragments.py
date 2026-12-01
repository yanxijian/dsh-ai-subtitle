# -*- coding: utf-8 -*-
"""Split asr.json fragments into chunk files for the LLM proofreading pass."""
import json
import os
import sys

asr_path = sys.argv[1]
out_dir = sys.argv[2]
chunks = int(sys.argv[3]) if len(sys.argv) > 3 else 4

data = json.load(open(asr_path, encoding="utf-8"))
fragments = data["fragments"]
os.makedirs(out_dir, exist_ok=True)

n = len(fragments)
size = (n + chunks - 1) // chunks
for c in range(chunks):
    part = fragments[c * size:(c + 1) * size]
    if not part:
        continue
    path = os.path.join(out_dir, f"frag_{c + 1}.txt")
    with open(path, "w", encoding="utf-8") as handle:
        for offset, frag in enumerate(part):
            index = c * size + offset + 1
            handle.write("%d|%.2f-%.2f|%s\n" % (index, frag["start"], frag["end"], frag["text"]))
    print(path, len(part))
