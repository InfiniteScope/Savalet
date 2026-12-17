# /// script
# requires-python = ">=3.10"
# dependencies = ["pyarrow>=14"]
# ///
"""Convert local BEIR or C-MTEB snapshots to a disposable Savalet workspace."""
import argparse
import csv
import hashlib
import json
import random
from pathlib import Path

import pyarrow.parquet as parquet


def prepare(name: str, source: Path, dest: Path):
    chinese = name == "covid"
    key = "id" if chinese else "_id"
    corpus = parquet.read_table(source / f"{name}_corpus.parquet").to_pylist()
    queries = parquet.read_table(source / f"{name}_queries.parquet").to_pylist()
    if chinese:
        rows = parquet.read_table(source / "covid_qrels.parquet").to_pylist()
        ratings = [(r["qid"], r["pid"], r["score"]) for r in rows]
    else:
        with (source / f"{name}_test.tsv").open(encoding="utf-8", newline="") as stream:
            reader = csv.reader(stream, delimiter="\t")
            next(reader)
            ratings = [row[:3] for row in reader if row]
    labels = {}
    for qid, pid, score in ratings:
        if int(score) > 0:
            labels.setdefault(str(qid), {})[str(pid)] = int(score)
    texts = {str(row[key]): row["text"].strip() for row in queries}
    documents = {str(row[key]): row for row in corpus}
    positives = {pid for rel in labels.values() for pid in rel}
    if not positives.issubset(documents) or not labels.keys() <= texts.keys():
        raise ValueError("Mismatched corpus, query and relevance snapshots")
    ids = list(documents)
    if chinese:
        other = [pid for pid in ids if pid not in positives]
        ids = sorted(positives) + sorted(random.Random(42).sample(other, 5000 - len(positives)))

    docs = dest / "docs"
    dest.mkdir(parents=True, exist_ok=False)
    docs.mkdir()
    paths = {}
    for pid in ids:
        row = documents[pid]
        title = "" if chinese else (row.get("title") or "").strip()
        text = row["text"].strip()
        filename = "doc_" + "".join(c if c.isalnum() or c in "-_" else "_" for c in pid) + ".md"
        with (docs / filename).open("x", encoding="utf-8") as output:
            if title:
                output.write(f"# {title}\n\n")
            output.write(text + "\n")
        paths[pid] = filename
    data = {
        "id_to_rel": paths,
        "queries": [{"qid": q, "text": texts[q], "qrels": rel} for q, rel in labels.items()],
    }
    (dest / "meta.json").write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
    digest = hashlib.sha256("\n".join(sorted(paths)).encode()).hexdigest()
    print(f"{name}: {len(paths)} documents, {len(labels)} queries, "
          f"{sum(map(len, labels.values()))} positive pairs, {len(positives)} unique relevant documents")
    print(f"Sorted document ID SHA-256: {digest}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("dataset", choices=["scifact", "nfcorpus", "covid"])
    parser.add_argument("snapshots", type=Path, help="local Parquet and TSV files")
    parser.add_argument("output", type=Path, help="new output directory")
    args = parser.parse_args()
    prepare(args.dataset, args.snapshots, args.output)
