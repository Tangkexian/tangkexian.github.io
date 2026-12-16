"""Reproduce hardware-compatible recipe selection from the frozen surface fits.

The four continuous minima and the cross-scale regression remain unchanged.
"""

import csv
import json
import math
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DATA = ROOT / "data"


def is_composite(value):
    return value > 3 and any(value % d == 0 for d in range(2, math.isqrt(value) + 1))


def compatible_batch(target):
    candidates = [16 * q for q in range(4, math.ceil(target / 16) + 32) if is_composite(q)]
    return min(candidates, key=lambda batch: (abs(batch - target), batch))


def predict_surface(coefficients, batch, lr):
    x, y = math.log(lr / 0.004), math.log(batch / 64)
    c = coefficients
    return c["absolute_c"] + c["b1"] * x + c["b2"] * y + c["a1"] * x * x + c["a2"] * y * y + c["d_xy"] * x * y


def main():
    law = json.loads((DATA / "scaling_law.json").read_text())
    with (DATA / "surface_coefficients.csv").open(encoding="utf-8-sig") as stream:
        surfaces = {r["model"]: {k: float(v) for k, v in r.items() if k != "model"} for r in csv.DictReader(stream)}
    selected_lr = {"1B": 0.0051178, "2.5B": 0.0035, "5B": 0.00273}
    executed_lr = {**selected_lr, "9B": 0.00228, "13B": 0.00202, "25B": 0.00160}
    rows = []
    for a in law["anchors"]:
        model = a["model"]
        batch = compatible_batch(a["gbs"])
        c = surfaces[model]
        conditional_lr = 0.004 * math.exp(-(c["b1"] + c["d_xy"] * math.log(batch / 64)) / (2 * c["a1"]))
        lr = selected_lr.get(model, conditional_lr)
        predicted = predict_surface(c, batch, lr)
        executed_predicted = predict_surface(c, batch, executed_lr[model])
        rows.append({
            "model": model,
            "selection_source": "per_scale_quadratic_surface",
            "continuous_gbs": a["gbs"],
            "continuous_peak_lr": a["peak_lr"],
            "selected_gbs": batch,
            "gbs_divided_by_16": batch // 16,
            "selected_peak_lr": lr,
            "executed_peak_lr": executed_lr[model],
            "conditional_peak_lr": conditional_lr,
            "surface_minimum_iid": a["predicted_iid"],
            "selected_predicted_iid": predicted,
            "selected_predicted_iid_penalty": predicted - a["predicted_iid"],
            "executed_predicted_iid": executed_predicted,
            "executed_predicted_iid_penalty": executed_predicted - a["predicted_iid"],
        })
    fitted = law["four_scale_law"]
    for n in (13, 25):
        model = f"{n}B"
        batch = fitted["gbs_amplitude"] * n ** fitted["gbs_exponent"]
        lr = fitted["lr_amplitude"] * n ** fitted["lr_exponent"]
        selected = compatible_batch(batch)
        rows.append({
            "model": model,
            "selection_source": "four_scale_power_law",
            "continuous_gbs": batch,
            "continuous_peak_lr": lr,
            "selected_gbs": selected,
            "gbs_divided_by_16": selected // 16,
            "selected_peak_lr": executed_lr[model],
            "executed_peak_lr": executed_lr[model],
            "conditional_peak_lr": None,
            "surface_minimum_iid": None,
            "selected_predicted_iid": None,
            "selected_predicted_iid_penalty": None,
            "executed_predicted_iid": None,
            "executed_predicted_iid_penalty": None,
        })
    assert [r["selected_gbs"] for r in rows] == [64, 96, 144, 224, 288, 400]
    maximum = max(r["executed_predicted_iid_penalty"] for r in rows[:4])
    assert maximum < 0.0003
    result = {
        "batch_rule": "Nearest multiple of 16 with a composite quotient after division by 16; this is a scheduling heuristic, not a complete GPU divisibility constraint.",
        "lr_rule": "At swept scales, use fixed-batch validation evidence and conditional surface refinement. At unswept larger scales, round the four-scale law LR directly without a batch-conditioned correction.",
        "loss_penalty_definition": "Surface prediction at the selected or executed GBS/LR pair minus that scale's continuous surface minimum; not a measured loss difference or confidence interval.",
        "maximum_executed_surface_penalty": maximum,
        "reported_surface_penalty_bound": 0.0003,
        "rows": rows,
    }
    (DATA / "recipe_selection.json").write_text(json.dumps(result, indent=2) + "\n")
    print(json.dumps(result, indent=2))


if __name__ == "__main__":
    main()
