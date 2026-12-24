"""Build the compact rules index from Quran Lab's public data.

Pass the directory containing quran_phonetics.jsonl, rulings.jsonl and
rule_citations.jsonl, then the output path. Put the public Quran-Lab/quran-g2p
checkout's src directory on PYTHONPATH.
"""
import argparse
import hashlib
import json
import re
from pathlib import Path

from quran_g2p import tokenlayer_tj3 as tj3


def rows(path):
    with path.open(encoding="utf-8") as stream:
        for line in stream:
            if line.strip():
                yield json.loads(line)


def madd_class(ids):
    if any(rule.startswith(("R187", "R188", "R011_MUQATTAAT")) for rule in ids):
        return "lazim"
    if any(rule.startswith("R185_MUTTASIL") for rule in ids):
        return "muttasil"
    if any(rule.startswith(("R186_MUNFASIL", "R189_AARED", "R184_SILAH_KUBRA")) for rule in ids):
        return "free"
    return "fixed2"


def ayah_entry(row):
    phones = row["phones"]
    tokens, first = tj3.phones_to_tj3_units([[phone] for phone in phones])
    indices = {index: count for count, index in enumerate(
        i for i, token in enumerate(tokens) if token != "|")}
    by_unit = {}
    by_word = {}
    for token_index, phone in zip(first, phones, strict=True):
        by_unit.setdefault(indices[token_index], []).append(phone)
        by_word.setdefault(phone["word_index"], []).append(phone)
    written = row["text"].split()
    lengthening, geminate, annotations = [], [], []
    for unit, group in by_unit.items():
        rules = list(dict.fromkeys(rule for phone in group
                                  for rule in phone.get("rules", []) if rule != "EMIT"))
        madd = next((phone for phone in group
                     if phone["kind"] == "madd" and phone.get("length")), None)
        if madd:
            lengthening.append({"unit": unit, "class": madd_class(rules), "scoring": madd["length"]["scoring"]})
        held = next((phone for phone in group if phone["geminated"]), None)
        if held:
            geminate.append(unit)
        if not (madd or held or any(rule.startswith(("R200", "R201", "R202", "R189")) for rule in rules)):
            continue
        annotation = {"unit": unit, "rules": rules}
        if held and held["base"] in ("reh", "lam"):
            word = held["word_index"]
            if 0 < word < len(written) and by_word[word][0] is held:
                prior_text = re.sub(r"[^\u0621-\u064a]", "", written[word - 1])
                prior_phones = by_word.get(word - 1, [])
                if prior_text.endswith("ن") and not any(phone["base"] == "noon" for phone in prior_phones):
                    annotation["skipCitation"] = True
        annotations.append(annotation)
    return {"units": [tj3.INDEX[token] for token in tokens], "annotations": annotations,
            "lengthening": lengthening, "geminate": geminate}


def build(source):
    paths = {name: source / (name + ".jsonl") for name in ("quran_phonetics", "rulings", "rule_citations")}
    rules = {row["rule_id"]: {"name_ar": row["name_ar"], "name_en": row["name_en"], "citations": []}
             for row in rows(paths["rulings"])}
    for row in rows(paths["rule_citations"]):
        if row["rule_id"] in rules:
            rules[row["rule_id"]]["citations"].append(row)
    ayahs = {f'{row["surah"]}:{row["ayah"]}': ayah_entry(row)
             for row in rows(paths["quran_phonetics"])}
    if len(ayahs) != 6236:
        raise ValueError(f"Expected 6236 ayahs, found {len(ayahs)}")
    return {"schema": 1, "source": "https://huggingface.co/datasets/Quran-Lab/quran-tajweed-phonetics",
            "sha256": {name: hashlib.file_digest(path.open("rb"), "sha256").hexdigest()
                       for name, path in paths.items()}, "rules": rules, "ayahs": ayahs}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    table = build(args.source)
    args.output.write_text(json.dumps(table, ensure_ascii=False, separators=(",", ":")) + "\n", encoding="utf-8")
    print(f"Wrote {len(table['ayahs'])} ayahs to {args.output}")
