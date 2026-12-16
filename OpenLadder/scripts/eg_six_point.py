"""Fit a baseline loss-compute curve and estimate equal-loss compute efficiency.

Examples:
    python eg_six_point.py
    python eg_six_point.py --suite iid --feature-loss 1.5646355152130127 \
        --feature-flops 3.48887972e19
"""

from __future__ import annotations

import argparse
import csv
import json
import math
from pathlib import Path
from typing import Any

import numpy as np
try:
    from scipy.optimize import least_squares
except ImportError:
    least_squares = None

C_REF = 1e20
Row = dict[str, Any]


def predict_loss(compute: np.ndarray | float, fit: Row) -> np.ndarray:
    """Evaluate the fitted curve in original loss units."""
    return fit["E"] + fit["A"] * np.power(np.asarray(compute) / C_REF, -fit["alpha"])


def fit_baseline(compute: np.ndarray, loss: np.ndarray) -> Row:
    """Fit E + A*(C/C_REF)^(-alpha), minimizing original-loss squared errors."""
    compute, loss = np.asarray(compute, dtype=float), np.asarray(loss, dtype=float)
    if compute.ndim != 1 or compute.shape != loss.shape or compute.size < 4:
        raise ValueError("Provide at least four paired one-dimensional compute/loss observations")
    if not (np.all(np.isfinite(compute)) and np.all(np.isfinite(loss))):
        raise ValueError("Inputs must be finite")
    if np.any(compute <= 0) or np.any(loss <= 0):
        raise ValueError("Compute and loss must be positive")
    x = np.log(compute / C_REF)
    lower = np.array([0, -10, 1e-5])
    upper = np.array([loss.min() - 1e-8, 10, 2])

    def residual(theta: np.ndarray) -> np.ndarray:
        floor, log_a, alpha = theta
        # The optimizer sees ORIGINAL loss differences, not log-loss differences.
        return floor + np.exp(log_a - alpha * x) - loss

    def jacobian(theta: np.ndarray) -> np.ndarray:
        exp_term = np.exp(theta[1] - theta[2] * x)
        return np.column_stack([np.ones_like(x), exp_term, -x * exp_term])

    # Match the audited six-start raw-loss fit. The log parameter enforces A > 0.
    best_cost = None
    best_x = None
    for initial_floor in (0, 0.2, 0.5, 0.8, 1.0, 1.2):
        floor = min(initial_floor, float(loss.min()) * 0.95)
        initial = np.array([floor, float(np.log(np.mean(loss - floor))), 0.1], dtype=float)
        if least_squares is not None:
            solved = least_squares(
                residual,
                initial,
                bounds=(lower, upper),
                method="trf",
                max_nfev=10000,
                ftol=1e-13,
                xtol=1e-13,
                gtol=1e-13,
            )
            if solved.success and np.all(np.isfinite(solved.x)):
                cand_x, cand_cost = solved.x, float(solved.cost)
            else:
                continue
        else:
            th = initial.copy()
            lam = 1e-4
            r = residual(th)
            cost = 0.5 * float(np.dot(r, r))
            for _ in range(600):
                J = jacobian(th)
                try:
                    step = -np.linalg.solve(J.T @ J + lam * np.eye(3), J.T @ r)
                except np.linalg.LinAlgError:
                    lam *= 10.0
                    continue
                cand = np.clip(th + step, lower, upper)
                rc = residual(cand)
                cc = 0.5 * float(np.dot(rc, rc))
                if cc < cost:
                    if abs(cost - cc) < 1e-26 and np.linalg.norm(cand - th) < 1e-14:
                        th, r, cost = cand, rc, cc
                        break
                    th, r, cost = cand, rc, cc
                    lam = max(lam * 0.3, 1e-12)
                else:
                    lam = min(lam * 5.0, 1e12)
            cand_x, cand_cost = th, cost
        if best_cost is None or cand_cost < best_cost:
            best_cost, best_x = cand_cost, cand_x
    if best_x is None:
        raise RuntimeError("No optimizer start converged")
    floor, log_a, alpha = map(float, best_x)
    return {
        "E": floor,
        "A": math.exp(log_a),
        "alpha": alpha,
        "training_points": int(compute.size),
        "compute_min": float(compute.min()),
        "compute_max": float(compute.max()),
        "original_loss_rmse": float(np.sqrt(np.mean(residual(best_x) ** 2))),
    }


def estimate_eg(feature_loss: float, feature_flops: float, fit: Row) -> Row:
    """Return EG = equivalent-baseline compute / feature compute.

    1.0 is neutral; values > 1.0 indicate compute efficiency gains over the
    baseline (e.g. 1.30 means the baseline requires 30% more FLOPs to reach
    the same loss), and values < 1.0 indicate lower compute efficiency.
    """
    if not (math.isfinite(feature_loss) and math.isfinite(feature_flops)) or feature_flops <= 0:
        raise ValueError("Feature loss must be finite and feature compute finite and positive")
    if feature_loss <= fit["E"]:
        raise ValueError("The target loss has no finite inverse above the fitted loss floor")
    equivalent = C_REF * ((feature_loss - fit["E"]) / fit["A"]) ** (-1 / fit["alpha"])
    if not math.isfinite(equivalent) or equivalent <= 0:
        raise ArithmeticError("Equivalent baseline compute must be finite and positive")
    eg = equivalent / feature_flops
    if not math.isclose(float(predict_loss(equivalent, fit)), feature_loss, rel_tol=1e-11):
        raise ArithmeticError("Inverse round trip failed")
    return {
        "feature_loss": feature_loss,
        "feature_flops": feature_flops,
        "equivalent_baseline_flops": equivalent,
        "eg": eg,
        "extrapolated": bool(
            equivalent < fit["compute_min"] * (1 - 1e-12) or equivalent > fit["compute_max"] * (1 + 1e-12)
        ),
    }


def validate_interior(compute: np.ndarray, loss: np.ndarray, models: list[str]) -> Row:
    """Hold out each interior scale and check loss and inverse-compute predictions."""
    folds = []
    for index in range(1, len(compute) - 1):
        keep = np.arange(len(compute)) != index
        fit = fit_baseline(compute[keep], loss[keep])
        estimate = estimate_eg(float(loss[index]), float(compute[index]), fit)
        folds.append(
            {
                "held_out_model": models[index],
                "loss_prediction_error": float(predict_loss(compute[index], fit) - loss[index]),
                # This diagnostic remains equivalent / actual - 1; it is not EG.
                "relative_compute_error": estimate["equivalent_baseline_flops"] / float(compute[index]) - 1,
            }
        )
    return {
        "folds": folds,
        "original_loss_rmse": float(np.sqrt(np.mean([r["loss_prediction_error"] ** 2 for r in folds]))),
        "rms_relative_compute_error_percent": float(
            100 * np.sqrt(np.mean([r["relative_compute_error"] ** 2 for r in folds]))
        ),
    }


def main() -> None:
    """Fit the supplied six-point dataset and optionally evaluate a feature run."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data", type=Path, default=Path(__file__).with_name("baseline_six_points.csv"))
    parser.add_argument("--suite", choices=["iid", "ood"], default="iid")
    parser.add_argument("--feature-loss", type=float)
    parser.add_argument("--feature-flops", type=float)
    parser.add_argument("--output", type=Path, help="Optional JSON output; results are always printed")
    args = parser.parse_args()
    if (args.feature_loss is None) != (args.feature_flops is None):
        parser.error("Provide --feature-loss and --feature-flops together")
    with args.data.open(encoding="utf-8-sig", newline="") as stream:
        rows = sorted(csv.DictReader(stream), key=lambda r: float(r["total_training_flops_estimate"]))
    models = [r["model"] for r in rows]
    if models != ["1B", "2.5B", "5B", "9B", "13B", "25B"]:
        parser.error("This example expects the six baseline scales 1B, 2.5B, 5B, 9B, 13B and 25B")
    compute = np.array([float(r["total_training_flops_estimate"]) for r in rows])
    result = {
        "model": "L=E+A*(C/1e20)^(-alpha)",
        "objective": "original_loss_squared_error",
        "compute_reference": C_REF,
        "baseline_scales": models,
        "fits": {},
        "interior_validation": {},
    }
    for suite in ("iid", "ood"):
        loss = np.array([float(r[suite + "_loss"]) for r in rows])
        result["fits"][suite] = fit_baseline(compute, loss)
        result["interior_validation"][suite] = validate_interior(compute, loss, models)
    if args.feature_loss is not None:
        result["feature_result"] = {
            "suite": args.suite,
            **estimate_eg(args.feature_loss, args.feature_flops, result["fits"][args.suite]),
        }
    output = json.dumps(result, indent=2, allow_nan=False) + "\n"
    if args.output is not None:
        args.output.write_text(output, encoding="utf-8")
    print(output, end="")


if __name__ == "__main__":
    main()
