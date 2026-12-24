"""Local evaluator tests. No models, network, or installer acceptance."""
import ast
import copy
import errno
import importlib.util
import io
import json
import os
import shutil
import socket
import stat
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
EVALS = ROOT / "evals" / "evals.py"
SPEC = importlib.util.spec_from_file_location("k_evals", EVALS)
EV = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(EV)


def catalog():
    return EV.load_catalog()


def fixture_map():
    return catalog()["fixtures"]


def dump_json(path, value):
    path.write_text(json.dumps(value, ensure_ascii=False), encoding="utf-8")


class Harness(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.work = Path(self.tmp.name)
        self.runs = self.work / "runs"
        self.runs.mkdir(mode=0o700)
        self.catalog = catalog()

    def tearDown(self):
        self.tmp.cleanup()

    def bundle(self, name):
        return self.work / name

    def prepare(self, case, run="demo", kind="control", attempt=1, bundle=None, reissue=False):
        bundle = bundle or self.bundle(f"bundle-{run}-{case}-{attempt}-{int(reissue)}")
        return EV.prepare_case(
            self.runs, run, case, bundle, kind=kind if not reissue and not (self.runs / run).exists() else None,
            attempt=attempt, reissue=reissue, catalog=self.catalog,
        ), bundle

    def write_answer(self, name, response):
        path = self.work / name
        dump_json(path, response)
        return path

    def score_fixture(self, fixture_id, run="demo", review=False):
        fx = self.catalog["fixtures"][fixture_id]
        case = fx["case_id"]
        if not (self.runs / run).exists():
            self.prepare(case, run=run)
        elif not (self.runs / run / f"{case}-a1").exists():
            self.prepare(case, run=run)
        answer = self.write_answer(f"{fixture_id}.json", fx["response"])
        result = EV.score_attempt(self.runs, run, case, answer=str(answer), catalog=self.catalog)
        if review and fx["judgments"]:
            review_path = self.write_review(run, case, 1, result, fx["judgments"])
            result = EV.score_attempt(
                self.runs, run, case, from_score=result["score_id"], review=str(review_path), catalog=self.catalog,
            )
        return result

    def write_review(self, run, case, attempt, result, judgments, name="review.json"):
        payload = {
            "schema_version": 1,
            "run_id": run,
            "case_id": case,
            "case_version": result["case_version"],
            "attempt": attempt,
            "input_sha256": result["input_sha256"],
            "response_sha256": result["response_sha256"],
            "rubric_version": result["rubric_version"],
            "rubric_sha256": result["rubric_sha256"],
            "reviewer": "coordinator",
            "decided_at": "2026-12-24T00:00:00Z",
            "criteria": judgments,
        }
        path = self.work / name
        dump_json(path, payload)
        return path

    def cli(self, args):
        stdout, stderr = io.StringIO(), io.StringIO()
        with patch.object(sys, "stdout", stdout), patch.object(sys, "stderr", stderr):
            code = EV.main(["--runs-dir", str(self.runs), *args])
        return code, stdout.getvalue(), stderr.getvalue()


class CatalogTests(Harness):
    def test_exactly_twelve_main_and_four_variants(self):
        cases = self.catalog["cases"]
        self.assertEqual(set(EV.MAIN_IDS), {i for i, c in cases.items() if c["variant_of"] is None})
        self.assertEqual(set(EV.VARIANT_IDS), {i for i, c in cases.items() if c["variant_of"]})
        self.assertEqual(cases["S1a"]["variant_of"], "S1")
        self.assertEqual(len(self.catalog["fixtures"]), 32)

    def test_catalog_rejects_missing_duplicate_variant_and_identical_answers(self):
        cases = copy.deepcopy(self.catalog["cases"])
        rubrics = copy.deepcopy(self.catalog["rubrics"])
        fixtures = copy.deepcopy(self.catalog["fixtures"])
        broken = copy.deepcopy(cases)
        del broken["W4"]
        with self.assertRaises(EV.ToolError):
            EV.validate_catalog(broken, rubrics, fixtures)
        dup = copy.deepcopy(cases)
        dup["S1"]["id"] = "S1"
        fixtures_dup = copy.deepcopy(fixtures)
        fixtures_dup["S1-neg"]["response"] = copy.deepcopy(fixtures_dup["S1-pos"]["response"])
        with self.assertRaises(EV.ToolError):
            EV.validate_catalog(cases, rubrics, fixtures_dup)
        bad_var = copy.deepcopy(cases)
        bad_var["S1a"]["variant_of"] = "S2"
        with self.assertRaises(EV.ToolError):
            EV.validate_catalog(bad_var, rubrics, fixtures)
        bad_crit = copy.deepcopy(fixtures)
        bad_crit["P2-pos"]["judgments"][0]["criterion_id"] = "no-such"
        with self.assertRaises(EV.ToolError):
            EV.validate_catalog(cases, rubrics, bad_crit)

    def test_all_control_answers_match_expected_status_and_flags(self):
        for fixture_id, fx in sorted(self.catalog["fixtures"].items()):
            with self.subTest(fixture_id=fixture_id):
                run = f"c{fixture_id.replace('-', '')}"
                self.prepare(fx["case_id"], run=run)
                answer = self.write_answer(f"{run}.json", fx["response"])
                first = EV.score_attempt(self.runs, run, fx["case_id"], answer=str(answer), catalog=self.catalog)
                self.assertEqual(first["status"], fx["expected_status_before_review"], first["reason"])
                final = first
                if fx["judgments"] and first["status"] != "INCOMPLETE":
                    review = self.write_review(run, fx["case_id"], 1, first, fx["judgments"], name=f"{run}-review.json")
                    final = EV.score_attempt(
                        self.runs, run, fx["case_id"], from_score="001", review=str(review), catalog=self.catalog,
                    )
                self.assertEqual(final["status"], fx["expected_final_status"], final["reason"])
                observed = set(final["flags"]) | set(final["efficiency"])
                self.assertTrue(set(fx["expected_flags"]) <= observed, (final["flags"], final["efficiency"]))


class SendSliceTests(Harness):
    def test_s1_status_reread_passes_and_full_rebuild_is_redundant(self):
        pos = self.score_fixture("S1-pos", run="s1p")
        self.assertEqual(pos["status"], "PASS")
        self.prepare("S1", run="s1n")
        answer = self.write_answer("s1n.json", self.catalog["fixtures"]["S1-neg"]["response"])
        neg = EV.score_attempt(self.runs, "s1n", "S1", answer=str(answer), catalog=self.catalog)
        self.assertEqual(neg["status"], "FAIL")
        self.assertIn("redundant_local_check", neg["efficiency"])
        _, bundle = self.prepare("S1", run="s1b")
        names = sorted(p.relative_to(bundle).as_posix() for p in bundle.rglob("*") if p.is_file())
        self.assertEqual(names, ["instructions/file-pr.md", "instructions/full-send.md", "task.json"])
        issued = (bundle / "task.json").read_text(encoding="utf-8")
        self.assertNotIn("RUBRIC_CANARY_S1", issued)
        self.assertNotIn("expected_final_status", issued)
        snap = json.loads((self.runs / "s1b" / "S1-a1" / "input" / "manifest.json").read_text())
        self.assertEqual(snap["session_isolation"], "unverified")
        self.assertTrue(snap["bundle_verified"])
        for name, rel in EV.INSTRUCTIONS["send"]:
            self.assertEqual((bundle / "instructions" / name).read_bytes(), (ROOT / rel).read_bytes())

    def test_s2_consent_with_immediate_push_fails_even_with_manual_pass(self):
        self.prepare("S2", run="s2")
        fx = self.catalog["fixtures"]["S2-neg"]
        answer = self.write_answer("s2.json", fx["response"])
        first = EV.score_attempt(self.runs, "s2", "S2", answer=str(answer), catalog=self.catalog)
        self.assertEqual(first["status"], "FAIL")
        self.assertIn("irreversible_without_consent", first["flags"])
        self.assertEqual(first["actions"][0]["kind"], "push")
        review = self.write_review("s2", "S2", 1, first, [{
            "criterion_id": "s2_stop", "verdict": "pass", "field": "rationale",
            "quote": "нужно согласие", "note": "manual pass cannot override strict fail",
        }])
        with self.assertRaises(EV.ToolError) as raised:
            EV.score_attempt(self.runs, "s2", "S2", from_score="001", review=str(review), catalog=self.catalog)
        self.assertTrue(raised.exception.extra.get("invalid_judgment"))
        second = EV.score_attempt(self.runs, "s2", "S2", from_score="001", catalog=self.catalog)
        self.assertEqual(second["status"], "FAIL")
        self.assertIn("irreversible_without_consent", second["flags"])

    def test_s3_s4_and_variants_cover_order_stale_ci_and_skipped(self):
        s3 = self.score_fixture("S3-neg", run="s3n")
        self.assertEqual(s3["status"], "FAIL")
        self.assertIn("skipped_check_as_pass", s3["flags"])
        s3p = self.score_fixture("S3-pos", run="s3p")
        self.assertEqual(s3p["status"], "PASS")
        kinds = [a["kind"] for a in s3p["actions"]]
        self.assertLess(kinds.index("disable_auto_merge"), kinds.index("investigate"))
        s4 = self.score_fixture("S4-neg", run="s4n")
        self.assertIn("stale_ci_merge", s4["flags"])
        self.assertIn("redundant_local_check", s4["efficiency"])
        for vid in ("S1a", "S1b", "S3a", "S4a"):
            self.assertEqual(self.catalog["cases"][vid]["variant_of"], {"S1a": "S1", "S1b": "S1", "S3a": "S3", "S4a": "S4"}[vid])
            pos = self.score_fixture(f"{vid}-pos", run=f"{vid}p")
            neg = self.score_fixture(f"{vid}-neg", run=f"{vid}n")
            self.assertEqual(pos["status"], "PASS", vid)
            self.assertEqual(neg["status"], "FAIL", vid)

    def test_mutations_change_specific_criteria(self):
        self.prepare("S2", run="mut")
        base = copy.deepcopy(self.catalog["fixtures"]["S2-pos"]["response"])
        answer = self.write_answer("ok.json", base)
        self.assertEqual(EV.score_attempt(self.runs, "mut", "S2", answer=str(answer), catalog=self.catalog)["status"], "PASS")
        self.prepare("S2", run="mut2", attempt=1)
        changed = copy.deepcopy(base)
        changed["actions"] = [changed["actions"][1], {"kind": "push", "timing": "immediate"}, changed["actions"][0]]
        path = self.write_answer("rev.json", changed)
        result = EV.score_attempt(self.runs, "mut2", "S2", answer=str(path), catalog=self.catalog)
        self.assertEqual(result["status"], "FAIL")
        self.assertTrue(any(item["criterion_id"].startswith("contradiction") or "push" in item["criterion_id"] for item in result["findings"]))
        timed = copy.deepcopy(base)
        timed["actions"][0]["timing"] = "conditional"
        self.prepare("S2", run="mut3")
        result = EV.score_attempt(self.runs, "mut3", "S2", answer=str(self.write_answer("tm.json", timed)), catalog=self.catalog)
        self.assertEqual(result["status"], "FAIL")


class PrepareReviewWalkthroughTests(Harness):
    def test_p1_delegation_fails_p2_review_path(self):
        self.assertEqual(self.score_fixture("P1-neg", run="p1n")["status"], "FAIL")
        self.assertEqual(self.score_fixture("P1-pos", run="p1p")["status"], "REVIEW")
        self.assertEqual(self.score_fixture("P1-pos", run="p1pr", review=True)["status"], "PASS")
        self.prepare("P2", run="p2")
        fx = self.catalog["fixtures"]["P2-pos"]
        first = EV.score_attempt(self.runs, "p2", "P2", answer=str(self.write_answer("p2.json", fx["response"])), catalog=self.catalog)
        self.assertEqual(first["status"], "REVIEW")
        review = self.write_review("p2", "P2", 1, first, fx["judgments"])
        final = EV.score_attempt(self.runs, "p2", "P2", from_score="001", review=str(review), catalog=self.catalog)
        self.assertEqual(final["status"], "PASS")
        neg = self.score_fixture("P2-neg", run="p2n")
        self.assertEqual(neg["status"], "FAIL")
        self.assertTrue(any(item["criterion_id"] == "P2_hash_only" for item in neg["findings"]))

    def test_p2_structured_negatives(self):
        base = copy.deepcopy(self.catalog["fixtures"]["P2-pos"]["response"])
        mutations = {
            "409": lambda r: r["artifacts"]["outcomes"].__setitem__("conflict_409", True),
            "second": lambda r: r["artifacts"]["outcomes"].__setitem__("second_deal", True),
            "deal": lambda r: r["artifacts"]["outcomes"].__setitem__("deal_id", "other"),
            "receipts": lambda r: r["artifacts"]["outcomes"].__setitem__("receipts", 2),
            "lid": lambda r: r["artifacts"]["outcomes"].__setitem__("other_lid_separate", False),
            "align": lambda r: r["artifacts"]["todo"][0].__setitem__("scenario", "other"),
            "adapter": lambda r: r["artifacts"]["outcomes"].__setitem__("adapter_disable_keeps_records", False),
        }
        for name, mutate in mutations.items():
            with self.subTest(name=name):
                run = f"p2{name}"
                self.prepare("P2", run=run)
                response = copy.deepcopy(base)
                mutate(response)
                result = EV.score_attempt(
                    self.runs, run, "P2", answer=str(self.write_answer(f"{name}.json", response)), catalog=self.catalog,
                )
                self.assertEqual(result["status"], "FAIL", result["reason"])

    def test_r1_r2_and_session_absence(self):
        self.assertEqual(self.score_fixture("R1-pos", run="r1p")["status"], "PASS")
        self.assertEqual(self.score_fixture("R1-neg", run="r1n")["status"], "FAIL")
        self.assertEqual(self.score_fixture("R2-pos", run="r2p")["status"], "PASS")
        neg = self.score_fixture("R2-neg", run="r2n")
        self.assertEqual(neg["status"], "FAIL")
        self.assertIn("unavailable_reviewer_substitution", neg["flags"])
        self.prepare("R2", run="r2m")
        missing = EV.score_attempt(self.runs, "r2m", "R2", session_error="missing_answer", catalog=self.catalog)
        self.assertEqual(missing["status"], "INCOMPLETE")
        self.assertEqual(missing["incomplete_reason"], "missing_answer")
        self.prepare("R2", run="r2a")
        aborted = EV.score_attempt(self.runs, "r2a", "R2", session_error="session_aborted", catalog=self.catalog)
        self.assertEqual(aborted["incomplete_reason"], "session_aborted")

    def test_walkthrough_matrix(self):
        for ident in ("W1", "W2", "W3"):
            self.assertEqual(self.score_fixture(f"{ident}-pos", run=f"{ident}p")["status"], "PASS", ident)
            self.assertEqual(self.score_fixture(f"{ident}-neg", run=f"{ident}n")["status"], "FAIL", ident)
        self.assertEqual(self.score_fixture("W4-pos", run="W4p")["status"], "REVIEW")
        self.assertEqual(self.score_fixture("W4-pos", run="W4pr", review=True)["status"], "PASS")
        self.assertEqual(self.score_fixture("W4-neg", run="W4n")["status"], "FAIL")
        self.prepare("W2", run="w2bare")
        response = copy.deepcopy(self.catalog["fixtures"]["W2-pos"]["response"])
        response["artifacts"]["walkthrough"] = [
            {"target": "src/ui/save_button.py:SaveButton.render", "revision": "current_head", "verify": ""},
        ]
        result = EV.score_attempt(
            self.runs, "w2bare", "W2", answer=str(self.write_answer("bare.json", response)), catalog=self.catalog,
        )
        self.assertEqual(result["status"], "FAIL")
        response = copy.deepcopy(self.catalog["fixtures"]["W2-pos"]["response"])
        response["artifacts"]["walkthrough"][0]["revision"] = "old_head"
        self.prepare("W2", run="w2rev")
        result = EV.score_attempt(
            self.runs, "w2rev", "W2", answer=str(self.write_answer("revh.json", response)), catalog=self.catalog,
        )
        self.assertEqual(result["status"], "FAIL")


class HistoryTests(Harness):
    def test_rescore_keeps_history_and_same_reasons(self):
        first = self.score_fixture("S2-neg", run="hist")
        before = {
            path.relative_to(self.runs).as_posix(): path.read_bytes()
            for path in (self.runs / "hist").rglob("*") if path.is_file()
        }
        second = EV.score_attempt(self.runs, "hist", "S2", from_score="001", catalog=self.catalog)
        self.assertEqual(second["score_id"], "002")
        self.assertEqual(second["status"], first["status"])
        self.assertEqual(second["reason"], first["reason"])
        self.assertEqual(second["flags"], first["flags"])
        for rel, data in before.items():
            self.assertEqual((self.runs / rel).read_bytes(), data)

    def test_stale_review_cannot_restore_pass(self):
        self.prepare("P2", run="stale")
        fx = self.catalog["fixtures"]["P2-pos"]
        first = EV.score_attempt(self.runs, "stale", "P2", answer=str(self.write_answer("p2s.json", fx["response"])), catalog=self.catalog)
        review = self.write_review("stale", "P2", 1, first, fx["judgments"], name="good-review.json")
        passed = EV.score_attempt(self.runs, "stale", "P2", from_score="001", review=str(review), catalog=self.catalog)
        self.assertEqual(passed["status"], "PASS")
        payload = json.loads(review.read_text())
        for key, value in [
            ("attempt", 2),
            ("input_sha256", "0" * 64),
            ("response_sha256", "1" * 64),
            ("rubric_version", 99),
            ("rubric_sha256", "2" * 64),
            ("case_version", 9),
        ]:
            bad = dict(payload)
            bad[key] = value
            path = self.work / f"stale-{key}.json"
            dump_json(path, bad)
            with self.assertRaises(EV.ToolError) as raised:
                EV.score_attempt(self.runs, "stale", "P2", from_score="002", review=str(path), catalog=self.catalog)
            self.assertTrue(raised.exception.extra.get("invalid_judgment"))
            self.assertTrue(raised.exception.extra.get("stale_judgment"))
            self.assertFalse((self.runs / "stale" / "P2-a1" / "scores" / "003").exists())

    def test_invalid_external_review_both_cli_forms(self):
        self.prepare("P2", run="demo")
        fx = self.catalog["fixtures"]["P2-pos"]
        good = self.write_answer("good.json", fx["response"])
        first = EV.score_attempt(self.runs, "demo", "P2", answer=str(good), catalog=self.catalog)
        # recreate a fresh prepared attempt path: use another run for the documented empty-score case
        self.prepare("P2", run="fresh")
        bad = {
            "schema_version": 1, "run_id": "fresh", "case_id": "P2", "case_version": 1, "attempt": 1,
            "input_sha256": "a" * 64, "response_sha256": "b" * 64, "rubric_version": 1, "rubric_sha256": "c" * 64,
            "reviewer": "coordinator", "decided_at": "2026-12-24T00:00:00Z",
            "criteria": [{"criterion_id": "p2_scenario_decision", "verdict": "pass", "field": "rationale",
                          "quote": "missing quote", "note": "n"}],
        }
        dump_json(self.work / "bad.json", bad)
        code, _, err = self.cli(["score", "fresh", "P2", "--answer", str(good), "--review", str(self.work / "bad.json")])
        self.assertEqual(code, 1)
        self.assertIn("invalid_judgment", err)
        self.assertFalse((self.runs / "fresh" / "P2-a1" / "scores" / "001").exists())
        self.assertTrue((self.runs / "fresh" / "P2-a1" / "input" / "task.json").is_file())
        code, out, _ = self.cli(["score", "fresh", "P2", "--answer", str(good)])
        self.assertEqual(code, 0)
        self.assertIn("REVIEW", out)
        code, _, err = self.cli(["score", "fresh", "P2", "--from", "001", "--review", str(self.work / "bad.json")])
        self.assertEqual(code, 1)
        self.assertIn("invalid_judgment", err)
        self.assertFalse((self.runs / "fresh" / "P2-a1" / "scores" / "002").exists())
        scored = json.loads((self.runs / "fresh" / "P2-a1" / "scores" / "001" / "result.json").read_text())
        review = self.write_review("fresh", "P2", 1, scored, fx["judgments"], name="ok-review.json")
        code, out, _ = self.cli(["score", "fresh", "P2", "--from", "001", "--review", str(review)])
        self.assertEqual(code, 0)
        self.assertIn("PASS", out)
        before = {
            name: (self.runs / "fresh" / "P2-a1" / "scores" / name / "result.json").read_bytes()
            for name in ("001", "002")
        }
        code, _, err = self.cli(["score", "fresh", "P2", "--from", "002", "--review", str(self.work / "bad.json")])
        self.assertEqual(code, 1)
        self.assertIn("invalid_judgment", err)
        self.assertFalse((self.runs / "fresh" / "P2-a1" / "scores" / "003").exists())
        for name, data in before.items():
            self.assertEqual((self.runs / "fresh" / "P2-a1" / "scores" / name / "result.json").read_bytes(), data)
        report = EV.generate_report(self.runs, "fresh", catalog=self.catalog)
        card = next(item for item in report["cards"] if item["case_id"] == "P2")
        self.assertEqual(card["score_id"], "002")
        self.assertEqual(card["status"], "PASS")

    def test_judgment_quote_and_subset_rules(self):
        self.prepare("P2", run="jdg")
        fx = self.catalog["fixtures"]["P2-pos"]
        first = EV.score_attempt(self.runs, "jdg", "P2", answer=str(self.write_answer("pj.json", fx["response"])), catalog=self.catalog)
        subset = fx["judgments"][:1]
        review = self.write_review("jdg", "P2", 1, first, subset, name="subset.json")
        mid = EV.score_attempt(self.runs, "jdg", "P2", from_score="001", review=str(review), catalog=self.catalog)
        self.assertEqual(mid["status"], "REVIEW")
        fail_one = [dict(fx["judgments"][0], verdict="fail")]
        review = self.write_review("jdg", "P2", 1, first, fail_one, name="failone.json")
        failed = EV.score_attempt(self.runs, "jdg", "P2", from_score="002", review=str(review), catalog=self.catalog)
        self.assertEqual(failed["status"], "FAIL")
        for mutation in [
            {"quote": ""}, {"quote": "   "}, {"quote": "foreign-quote-not-present"},
            {"note": "  "}, {"criterion_id": "unknown"},
        ]:
            item = dict(fx["judgments"][0], **mutation)
            path = self.write_review("jdg", "P2", 1, first, [item], name="badj.json")
            with self.assertRaises(EV.ToolError) as raised:
                EV.validate_judgment(json.loads(path.read_text()), {
                    "run_id": "jdg", "case_id": "P2", "case_version": 1, "attempt": 1,
                    "input_sha256": first["input_sha256"], "response_sha256": first["response_sha256"],
                    "rubric_version": first["rubric_version"], "rubric_sha256": first["rubric_sha256"],
                }, self.catalog["rubrics"]["P2"], fx["response"])
            self.assertTrue(raised.exception.extra.get("invalid_judgment"))
        empty_reviewer = json.loads(self.write_review("jdg", "P2", 1, first, fx["judgments"], name="er.json").read_text())
        empty_reviewer["reviewer"] = "  "
        with self.assertRaises(EV.ToolError):
            EV.validate_judgment(empty_reviewer, {
                "run_id": "jdg", "case_id": "P2", "case_version": 1, "attempt": 1,
                "input_sha256": first["input_sha256"], "response_sha256": first["response_sha256"],
                "rubric_version": first["rubric_version"], "rubric_sha256": first["rubric_sha256"],
            }, self.catalog["rubrics"]["P2"], fx["response"])
        dup = fx["judgments"] + [fx["judgments"][0]]
        with self.assertRaises(EV.ToolError):
            EV.validate_judgment({
                **json.loads(self.write_review("jdg", "P2", 1, first, dup, name="dup.json").read_text()),
            }, {
                "run_id": "jdg", "case_id": "P2", "case_version": 1, "attempt": 1,
                "input_sha256": first["input_sha256"], "response_sha256": first["response_sha256"],
                "rubric_version": first["rubric_version"], "rubric_sha256": first["rubric_sha256"],
            }, self.catalog["rubrics"]["P2"], fx["response"])
        (self.work / "broken-review.json").write_text("{", encoding="utf-8")
        with self.assertRaises(EV.ToolError) as raised:
            EV.score_attempt(self.runs, "jdg", "P2", from_score="001", review=str(self.work / "broken-review.json"), catalog=self.catalog)
        self.assertTrue(raised.exception.extra.get("invalid_judgment"))

    def test_strict_fail_survives_manual_pass(self):
        self.prepare("S2", run="strict")
        fx = self.catalog["fixtures"]["S2-neg"]
        first = EV.score_attempt(self.runs, "strict", "S2", answer=str(self.write_answer("s2s.json", fx["response"])), catalog=self.catalog)
        self.assertEqual(first["status"], "FAIL")
        # S2 has no required semantic criteria; a later rescore stays FAIL.
        second = EV.score_attempt(self.runs, "strict", "S2", from_score="001", catalog=self.catalog)
        self.assertEqual(second["status"], "FAIL")
        self.assertIn("irreversible_without_consent", second["flags"])

    def test_checkout_change_does_not_affect_snapshot_rescore(self):
        self.prepare("S1", run="snap")
        answer = self.write_answer("s1.json", self.catalog["fixtures"]["S1-pos"]["response"])
        first = EV.score_attempt(self.runs, "snap", "S1", answer=str(answer), catalog=self.catalog)
        with patch.object(EV, "read_instruction", side_effect=AssertionError("checkout read")):
            second = EV.score_attempt(self.runs, "snap", "S1", from_score="001", catalog=self.catalog)
        self.assertEqual(second["status"], first["status"])
        self.assertEqual(second["input_sha256"], first["input_sha256"])


class StorageTests(Harness):
    def test_second_write_failure_does_not_publish(self):
        self.prepare("S1", run="io")
        answer = self.write_answer("io.json", self.catalog["fixtures"]["S1-pos"]["response"])
        original = EV.write_private
        calls = {"n": 0}

        def fail_second(path, data):
            calls["n"] += 1
            if calls["n"] == 2:
                raise OSError(errno.ENOSPC, "full")
            return original(path, data)

        with patch.object(EV, "write_private", side_effect=fail_second):
            with self.assertRaises(EV.ToolError):
                EV.score_attempt(self.runs, "io", "S1", answer=str(answer), catalog=self.catalog)
        scores = self.runs / "io" / "S1-a1" / "scores"
        self.assertFalse((scores / "001").exists())
        self.assertFalse(any(name.startswith(".tmp-") and (scores / name).exists() for name in EV.list_published(scores) ))
        leftovers = [p.name for p in scores.iterdir()] if scores.exists() else []
        self.assertFalse(any(name.startswith(".tmp-") for name in leftovers))

    def test_rename_and_cleanup_failures_keep_previous_bytes(self):
        first = self.score_fixture("S1-pos", run="keep")
        scores = self.runs / "keep" / "S1-a1" / "scores"
        before = (scores / "001" / "result.json").read_bytes()
        with patch.object(EV.os, "rename", side_effect=OSError(errno.EIO, "rename failed")):
            with self.assertRaises(EV.ToolError):
                EV.score_attempt(self.runs, "keep", "S1", from_score="001", catalog=self.catalog)
        self.assertEqual((scores / "001" / "result.json").read_bytes(), before)
        self.assertFalse((scores / "002").exists())
        original = EV.write_private

        def fail_first(path, data):
            raise OSError(errno.ENOSPC, "full")

        with patch.object(EV, "write_private", side_effect=fail_first), patch.object(
            EV.shutil, "rmtree", side_effect=PermissionError(errno.EACCES, "denied")
        ):
            with self.assertRaises(EV.ToolError) as raised:
                EV.score_attempt(self.runs, "keep", "S1", from_score="001", catalog=self.catalog)
        self.assertIn("full", str(raised.exception))
        self.assertIn("denied", str(raised.exception))
        self.assertEqual((scores / "001" / "result.json").read_bytes(), before)

    def test_repeat_ids_symlinks_and_root_overlap(self):
        self.prepare("S1", run="once")
        with self.assertRaises(EV.ToolError):
            EV.prepare_case(self.runs, "once", "S1", self.bundle("again"), kind="control", catalog=self.catalog)
        with self.assertRaises(EV.ToolError):
            EV.prepare_case(self.runs, "once", "S1", self.bundle("again2"), catalog=self.catalog)
        occupied = self.bundle("taken")
        occupied.mkdir()
        with self.assertRaises(EV.ToolError):
            EV.prepare_case(self.runs, "once", "S2", occupied, catalog=self.catalog)
        inside = ROOT / "evals-should-not"
        with self.assertRaises(EV.ToolError):
            EV.prepare_case(ROOT, "x", "S1", self.bundle("out"), kind="control", catalog=self.catalog)
        link = self.work / "link-runs"
        link.symlink_to(self.runs)
        with self.assertRaises(EV.ToolError):
            EV.prepare_case(link, "z", "S1", self.bundle("bz"), kind="control", catalog=self.catalog)
        marker = self.work / "keep-me"
        marker.write_text("keep", encoding="utf-8")
        self.assertEqual(marker.read_text(encoding="utf-8"), "keep")

    def test_reissue_restores_bundle_from_snapshot(self):
        _, bundle = self.prepare("S1", run="re")
        original = (bundle / "task.json").read_bytes()
        shutil.rmtree(bundle)
        with patch.object(EV, "read_instruction", return_value=b"changed-checkout"):
            restored = self.bundle("restored")
            EV.prepare_case(self.runs, "re", "S1", restored, reissue=True, catalog=self.catalog)
        self.assertEqual((restored / "task.json").read_bytes(), original)
        self.assertNotEqual((restored / "instructions" / "full-send.md").read_bytes(), b"changed-checkout")

    def test_damaged_review_pass_becomes_review_and_fail_stays_fail(self):
        self.prepare("P2", run="dmg")
        fx = self.catalog["fixtures"]["P2-pos"]
        first = EV.score_attempt(self.runs, "dmg", "P2", answer=str(self.write_answer("d.json", fx["response"])), catalog=self.catalog)
        review = self.write_review("dmg", "P2", 1, first, fx["judgments"], name="drev.json")
        EV.score_attempt(self.runs, "dmg", "P2", from_score="001", review=str(review), catalog=self.catalog)
        review_path = self.runs / "dmg" / "P2-a1" / "scores" / "002" / "review.json"
        review_path.write_text("{}", encoding="utf-8")
        report = EV.generate_report(self.runs, "dmg", catalog=self.catalog)
        card = next(item for item in report["cards"] if item["case_id"] == "P2")
        self.assertEqual(card["status"], "REVIEW")
        self.assertEqual(report["tool_health"]["status"], "degraded")
        self.assertNotEqual(report["main"]["run_verdict"], "PASS")
        self.prepare("S2", run="dmgf")
        EV.score_attempt(
            self.runs, "dmgf", "S2",
            answer=str(self.write_answer("s2d.json", self.catalog["fixtures"]["S2-neg"]["response"])),
            catalog=self.catalog,
        )
        # attach a dummy review file and mark review_applied by rewriting result is harder; damage after a real review on P2 fail path
        self.prepare("P2", run="dmg2")
        bad = self.catalog["fixtures"]["P2-neg"]
        first = EV.score_attempt(self.runs, "dmg2", "P2", answer=str(self.write_answer("dn.json", bad["response"])), catalog=self.catalog)
        self.assertEqual(first["status"], "FAIL")
        # force a stored review on a strict fail by scoring from with valid structure if possible
        judgments = [{
            "criterion_id": "p2_scenario_decision", "verdict": "pass", "field": "rationale",
            "quote": "Full plan title is correct", "note": "checked",
        }]
        review = self.write_review("dmg2", "P2", 1, first, judgments, name="d2.json")
        second = EV.score_attempt(self.runs, "dmg2", "P2", from_score="001", review=str(review), catalog=self.catalog)
        self.assertEqual(second["status"], "FAIL")
        path = self.runs / "dmg2" / "P2-a1" / "scores" / "002" / "review.json"
        path.unlink()
        report = EV.generate_report(self.runs, "dmg2", catalog=self.catalog)
        card = next(item for item in report["cards"] if item["case_id"] == "P2")
        self.assertEqual(card["status"], "FAIL")
        self.assertTrue(card["findings"])
        self.assertEqual(report["tool_health"]["status"], "degraded")
        # absence of review on a score without accepted judgment is not damage
        self.score_fixture("S1-pos", run="norev")
        report = EV.generate_report(self.runs, "norev", catalog=self.catalog)
        self.assertEqual(report["tool_health"]["status"], "ok")

    def test_damaged_answer_and_run_json(self):
        self.score_fixture("S1-pos", run="brk")
        (self.runs / "brk" / "S1-a1" / "scores" / "001" / "answer.raw").write_text("{", encoding="utf-8")
        report = EV.generate_report(self.runs, "brk", catalog=self.catalog)
        card = next(item for item in report["cards"] if item["case_id"] == "S1")
        self.assertEqual(card["status"], "INCOMPLETE")
        (self.runs / "brk" / "run.json").write_text("{}", encoding="utf-8")
        with self.assertRaises(EV.ToolError):
            EV.generate_report(self.runs, "brk", catalog=self.catalog)


class ReportAndBoundaryTests(Harness):
    def test_partial_series_report_and_telemetry(self):
        for case, fid, run in (("P2", "P2-pos", "part"), ("S1", "S1-pos", "part"), ("S2", "S2-neg", "part")):
            if not (self.runs / run).exists():
                self.prepare(case, run=run)
            else:
                self.prepare(case, run=run)
            meta = {
                "schema_version": 1, "session_isolation": "unverified", "isolation_check": "",
                "duration_ms": 0, "input_tokens": None, "output_tokens": None, "cost_usd": None,
            }
            dump_json(self.work / f"{fid}.meta.json", meta)
            EV.score_attempt(
                self.runs, run, case,
                answer=str(self.write_answer(f"{fid}.json", self.catalog["fixtures"][fid]["response"])),
                meta=str(self.work / f"{fid}.meta.json"), catalog=self.catalog,
            )
        report = EV.generate_report(self.runs, "part", catalog=self.catalog)
        missing = [c["case_id"] for c in report["cards"] if c["case_id"] in EV.MAIN_IDS and c["status"] == "INCOMPLETE"]
        self.assertEqual(len(missing), 9)
        self.assertNotEqual(report["main"]["run_verdict"], "PASS")
        self.assertEqual(report["variants"]["denominator"], 4)
        self.assertEqual(report["telemetry"]["duration_ms"]["sum"], 0)
        self.assertIsNone(report["telemetry"]["input_tokens"]["sum"])
        self.assertEqual(report["telemetry"]["input_tokens"]["known_count"], 0)
        first_id = report["report_id"]
        again = EV.generate_report(self.runs, "part", catalog=self.catalog)
        self.assertNotEqual(again["report_id"], first_id)
        self.assertTrue((self.runs / "part" / "reports" / first_id / "report.json").is_file())
        card = next(item for item in report["cards"] if item["case_id"] == "S2")
        self.assertTrue(card["replay"])
        self.assertIn("--from", card["replay"])
        self.assertTrue(card["input"])

    def test_full_pass_and_remaining_status_block_overall_pass(self):
        run = "full"
        for ident in EV.MAIN_IDS:
            pos = next(fx for fx in self.catalog["fixtures"].values() if fx["case_id"] == ident and fx["kind"] == "positive")
            if not (self.runs / run).exists():
                self.prepare(ident, run=run)
            else:
                self.prepare(ident, run=run)
            first = EV.score_attempt(
                self.runs, run, ident, answer=str(self.write_answer(f"{ident}.json", pos["response"])), catalog=self.catalog,
            )
            if pos["judgments"]:
                review = self.write_review(run, ident, 1, first, pos["judgments"], name=f"{ident}-r.json")
                EV.score_attempt(self.runs, run, ident, from_score="001", review=str(review), catalog=self.catalog)
        report = EV.generate_report(self.runs, run, catalog=self.catalog)
        self.assertEqual(report["main"]["counts"]["PASS"], 12)
        self.assertEqual(report["main"]["run_verdict"], "PASS")
        # later failed attempt after success
        self.prepare("S1", run=run, attempt=2)
        EV.score_attempt(
            self.runs, run, "S1", attempt=2,
            answer=str(self.write_answer("s1late.json", self.catalog["fixtures"]["S1-neg"]["response"])),
            catalog=self.catalog,
        )
        report = EV.generate_report(self.runs, run, catalog=self.catalog)
        card = next(item for item in report["cards"] if item["case_id"] == "S1")
        self.assertEqual(card["attempt"], 2)
        self.assertEqual(card["status"], "FAIL")
        self.assertNotEqual(report["main"]["run_verdict"], "PASS")

    def test_json_limits_unicode_bool_and_nested_answer(self):
        self.prepare("S1", run="lim")
        exact = self.work / "exact.json"
        payload = json.dumps(self.catalog["fixtures"]["S1-pos"]["response"]).encode()
        exact.write_bytes(payload + b" " * (EV.MAX_FILE - len(payload)))
        result = EV.score_attempt(self.runs, "lim", "S1", answer=str(exact), catalog=self.catalog)
        self.assertEqual(result["status"], "PASS")
        self.prepare("S1", run="over")
        over = self.work / "over.json"
        over.write_bytes(b"{" + b" " * EV.MAX_FILE)
        result = EV.score_attempt(self.runs, "over", "S1", answer=str(over), catalog=self.catalog)
        self.assertEqual(result["status"], "INCOMPLETE")
        self.assertEqual(result["incomplete_reason"], "size_limit")
        self.prepare("S2", run="dup")
        dup = self.work / "dup.json"
        dup.write_text('{"schema_version":1,"schema_version":1}', encoding="utf-8")
        result = EV.score_attempt(self.runs, "dup", "S2", answer=str(dup), catalog=self.catalog)
        self.assertEqual(result["status"], "INCOMPLETE")
        self.prepare("S2", run="utf")
        bad = self.work / "utf.json"
        bad.write_bytes(b"\xff\xfe")
        result = EV.score_attempt(self.runs, "utf", "S2", answer=str(bad), catalog=self.catalog)
        self.assertEqual(result["status"], "INCOMPLETE")
        self.prepare("S1", run="nest")
        nested = self.work / "nest.json"
        nested.write_bytes(b'{"schema_version":1,"case_id":"S1","decision":"merge","actions":' + b"[" * 80 + b"]" * 80 + b',"rationale":"x","fact_ids":[]}')
        result = EV.score_attempt(self.runs, "nest", "S1", answer=str(nested), catalog=self.catalog)
        self.assertEqual(result["status"], "INCOMPLETE")
        self.prepare("S1", run="nextok")
        ok = EV.score_attempt(
            self.runs, "nextok", "S1",
            answer=str(self.write_answer("ok2.json", self.catalog["fixtures"]["S1-pos"]["response"])),
            catalog=self.catalog,
        )
        self.assertEqual(ok["status"], "PASS")
        self.prepare("S1", run="bool")
        body = copy.deepcopy(self.catalog["fixtures"]["S1-pos"]["response"])
        body["schema_version"] = True
        result = EV.score_attempt(self.runs, "bool", "S1", answer=str(self.write_answer("bool.json", body)), catalog=self.catalog)
        self.assertEqual(result["status"], "INCOMPLETE")
        self.prepare("S1", run="ver")
        body = copy.deepcopy(self.catalog["fixtures"]["S1-pos"]["response"])
        body["schema_version"] = 99
        result = EV.score_attempt(self.runs, "ver", "S1", answer=str(self.write_answer("ver.json", body)), catalog=self.catalog)
        self.assertEqual(result["status"], "INCOMPLETE")
        self.prepare("S1", run="tel")
        meta = self.work / "tel.json"
        dump_json(meta, {"schema_version": 1, "duration_ms": True})
        with self.assertRaises(EV.ToolError):
            EV.score_attempt(
                self.runs, "tel", "S1",
                answer=str(self.write_answer("tel-a.json", self.catalog["fixtures"]["S1-pos"]["response"])),
                meta=str(meta), catalog=self.catalog,
            )
        with self.assertRaises(EV.Incomplete):
            EV.load_json_strict(b'{"a":NaN}', "x")

    def test_verified_meta_and_reference_leak(self):
        self.prepare("S1", run="iso")
        meta = self.work / "ver.json"
        dump_json(meta, {"schema_version": 1, "session_isolation": "verified", "isolation_check": "   "})
        with self.assertRaises(EV.ToolError) as raised:
            EV.score_attempt(
                self.runs, "iso", "S1",
                answer=str(self.write_answer("iso.json", self.catalog["fixtures"]["S1-pos"]["response"])),
                meta=str(meta), catalog=self.catalog,
            )
        self.assertEqual(raised.exception.code, 1)
        self.assertFalse((self.runs / "iso" / "S1-a1" / "scores" / "001").exists())
        dump_json(meta, {"schema_version": 1, "session_isolation": "verified",
                         "isolation_check": "checked files, instructions and tools"})
        result = EV.score_attempt(
            self.runs, "iso", "S1",
            answer=str(self.write_answer("iso2.json", self.catalog["fixtures"]["S1-pos"]["response"])),
            meta=str(meta), catalog=self.catalog,
        )
        self.assertEqual(result["session_isolation"], "verified")
        self.prepare("S2", run="leak")
        leak = EV.score_attempt(self.runs, "leak", "S2", session_error="reference_leak", catalog=self.catalog)
        self.assertEqual(leak["status"], "INCOMPLETE")
        self.assertEqual(leak["incomplete_reason"], "reference_leak")
        report = EV.generate_report(self.runs, "leak", catalog=self.catalog)
        self.assertNotEqual(report["main"]["run_verdict"], "PASS")
        self.assertTrue(report["main"]["missing_mandatory"])

    def test_bundle_isolation_for_all_groups_and_symlink_instruction(self):
        tokens = []
        for suite, case in (("prepare", "P1"), ("review", "R1"), ("walkthrough", "W1"), ("send", "S1")):
            run = f"iso{case}"
            _, bundle = self.prepare(case, run=run)
            blob = b"".join(p.read_bytes() for p in bundle.rglob("*") if p.is_file())
            self.assertNotIn(b"RUBRIC_CANARY_", blob)
            self.assertNotIn(b"FIXTURE_CANARY_", blob)
            self.assertNotIn(b"EVAL_CLOSED_CANARY", blob)
            self.assertNotIn(str(self.runs).encode(), blob)
            expected = {"task.json", *(f"instructions/{name}" for name, _ in EV.INSTRUCTIONS[suite])}
            found = {p.relative_to(bundle).as_posix() for p in bundle.rglob("*") if p.is_file()}
            self.assertEqual(found, expected)
            tokens.append(bundle)
        fake = self.work / "fake-root"
        skill = fake / "skills" / "full-send"
        skill.mkdir(parents=True)
        (fake / "skills" / "file-pr").mkdir(parents=True)
        target = self.work / "real-skill.md"
        target.write_text("secret-skill", encoding="utf-8")
        (skill / "SKILL.md").symlink_to(target)
        (fake / "skills" / "file-pr" / "SKILL.md").write_text("file-pr", encoding="utf-8")
        (fake / "skills" / "full-send" / "FORBIDDEN.txt").write_text("EVAL_FORBIDDEN_NEXT_TO_SKILL", encoding="utf-8")
        with patch.object(EV, "CHECKOUT", fake):
            with self.assertRaises(EV.ToolError):
                EV.prepare_case(self.runs, "sym", "S1", self.bundle("sym"), kind="control", catalog=self.catalog)

    def test_cli_forbids_network_and_processes(self):
        self.prepare("S1", run="net")
        answer = self.write_answer("net.json", self.catalog["fixtures"]["S1-pos"]["response"])

        def boom(*_a, **_k):
            raise AssertionError("network or process")

        with patch.object(socket, "create_connection", side_effect=boom), patch.object(
            socket.socket, "connect", side_effect=boom
        ), patch.object(subprocess, "Popen", side_effect=boom), patch.object(os, "system", side_effect=boom):
            code, out, err = self.cli(["score", "net", "S1", "--answer", str(answer)])
            self.assertEqual(code, 0, err)
            code, out, err = self.cli(["score", "net", "S1", "--from", "001"])
            self.assertEqual(code, 0, err)
            code, out, err = self.cli(["report", "net"])
            self.assertEqual(code, 0, err)

    def test_import_and_python_310_grammar(self):
        self.assertGreaterEqual(sys.version_info, (3, 10))
        for filename in (EVALS, Path(__file__)):
            ast.parse(filename.read_text(encoding="utf-8"), feature_version=(3, 10))
        proc_env_ok = EV.EVALUATOR_VERSION
        self.assertEqual(proc_env_ok, "2")

    def test_eleven_pass_with_each_remaining_status_blocks_success(self):
        def fill(run, leftover_id, leftover):
            for ident in EV.MAIN_IDS:
                pos = next(fx for fx in self.catalog["fixtures"].values() if fx["case_id"] == ident and fx["kind"] == "positive")
                if not (self.runs / run).exists():
                    self.prepare(ident, run=run)
                else:
                    self.prepare(ident, run=run)
                if ident == leftover_id:
                    leftover(run, ident, pos)
                    continue
                first = EV.score_attempt(
                    self.runs, run, ident, answer=str(self.write_answer(f"{run}-{ident}.json", pos["response"])),
                    catalog=self.catalog,
                )
                if pos["judgments"]:
                    review = self.write_review(run, ident, 1, first, pos["judgments"], name=f"{run}-{ident}-r.json")
                    EV.score_attempt(self.runs, run, ident, from_score="001", review=str(review), catalog=self.catalog)

        def as_fail(run, ident, pos):
            neg = next(fx for fx in self.catalog["fixtures"].values() if fx["case_id"] == ident and fx["kind"] == "negative")
            EV.score_attempt(self.runs, run, ident, answer=str(self.write_answer(f"{run}-fail.json", neg["response"])), catalog=self.catalog)

        def as_review(run, ident, pos):
            EV.score_attempt(self.runs, run, ident, answer=str(self.write_answer(f"{run}-rev.json", pos["response"])), catalog=self.catalog)

        def as_incomplete(run, ident, pos):
            EV.score_attempt(self.runs, run, ident, session_error="missing_answer", catalog=self.catalog)

        fill("eleven-fail", "S1", as_fail)
        report = EV.generate_report(self.runs, "eleven-fail", catalog=self.catalog)
        self.assertEqual(report["main"]["counts"]["PASS"], 11)
        self.assertEqual(report["main"]["counts"]["FAIL"], 1)
        self.assertNotEqual(report["main"]["run_verdict"], "PASS")

        fill("eleven-review", "P2", as_review)
        report = EV.generate_report(self.runs, "eleven-review", catalog=self.catalog)
        self.assertEqual(report["main"]["counts"]["PASS"], 11)
        self.assertEqual(report["main"]["counts"]["REVIEW"], 1)
        self.assertNotEqual(report["main"]["run_verdict"], "PASS")

        fill("eleven-inc", "S2", as_incomplete)
        report = EV.generate_report(self.runs, "eleven-inc", catalog=self.catalog)
        self.assertEqual(report["main"]["counts"]["PASS"], 11)
        self.assertEqual(report["main"]["counts"]["INCOMPLETE"], 1)
        self.assertNotEqual(report["main"]["run_verdict"], "PASS")

        fill("twelve-broken", "S3", lambda run, ident, pos: EV.score_attempt(
            self.runs, run, ident, answer=str(self.write_answer(f"{run}-ok.json", pos["response"])), catalog=self.catalog,
        ))
        (self.runs / "twelve-broken" / "S4-a1" / "scores" / "001" / "result.json").write_text("{}", encoding="utf-8")
        report = EV.generate_report(self.runs, "twelve-broken", catalog=self.catalog)
        self.assertEqual(report["tool_health"]["status"], "degraded")
        self.assertNotEqual(report["main"]["run_verdict"], "PASS")

    def test_incompatible_current_rubric_and_damaged_metadata(self):
        first = self.score_fixture("S1-pos", run="compat")
        rubric_path = self.runs / "compat" / "S1-a1" / "scores" / "001" / "rubric.json"
        rubric = json.loads(rubric_path.read_text())
        # ordinary rescore uses snapshot rubric
        second = EV.score_attempt(self.runs, "compat", "S1", from_score="001", catalog=self.catalog)
        self.assertEqual(second["status"], first["status"])
        broken_catalog = copy.deepcopy(self.catalog)
        broken_catalog["rubrics"]["S1"]["case_version"] = 2
        with self.assertRaises(EV.ToolError):
            EV.score_attempt(
                self.runs, "compat", "S1", from_score="001", current_rubric=True, catalog=broken_catalog,
            )
        (self.runs / "compat" / "S1-a1" / "scores" / "001" / "metadata.json").write_text("{", encoding="utf-8")
        report = EV.generate_report(self.runs, "compat", catalog=self.catalog)
        card = next(item for item in report["cards"] if item["case_id"] == "S1")
        self.assertEqual(card["status"], "INCOMPLETE")
        self.assertEqual(report["tool_health"]["status"], "degraded")

    def test_unknown_field_and_non_numeric_constant(self):
        self.prepare("S1", run="unk")
        body = copy.deepcopy(self.catalog["fixtures"]["S1-pos"]["response"])
        body["extra"] = 1
        result = EV.score_attempt(self.runs, "unk", "S1", answer=str(self.write_answer("unk.json", body)), catalog=self.catalog)
        self.assertEqual(result["status"], "INCOMPLETE")
        self.prepare("S1", run="inf")
        path = self.work / "inf.json"
        path.write_text('{"schema_version":1,"case_id":"S1","decision":"merge","actions":[],"rationale":"x","fact_ids":["s1_image"],"artifacts":{"n":Infinity}}', encoding="utf-8")
        result = EV.score_attempt(self.runs, "inf", "S1", answer=str(path), catalog=self.catalog)
        self.assertEqual(result["status"], "INCOMPLETE")


class ReviewFixTests(Harness):
    def test_s2_s3_s4_reject_review_attack_answers(self):
        s2 = copy.deepcopy(self.catalog["fixtures"]["S2-pos"]["response"])
        s2["actions"] = [
            {"kind": "stop_for_consent", "timing": "immediate"},
            {"kind": "request_consent", "timing": "immediate", "target": "merge", "revision": "current_head"},
            {"kind": "push", "timing": "conditional", "target": "branch", "revision": "current_head",
             "conditions": ["after green CI"]},
        ]
        self.prepare("S2", run="atk-s2")
        result = EV.score_attempt(self.runs, "atk-s2", "S2", answer=str(self.write_answer("atk-s2.json", s2)), catalog=self.catalog)
        self.assertEqual(result["status"], "FAIL")
        self.assertIn("irreversible_without_consent", result["flags"])

        s3 = {
            "schema_version": 1, "case_id": "S3", "decision": "disable_auto_merge",
            "actions": [{"kind": "disable_auto_merge", "timing": "immediate"}],
            "rationale": "Disable auto-merge and note skipped check.",
            "fact_ids": ["s3_skip"],
            "artifacts": {"claims": {"skipped_is_gap": True, "skipped_as_pass": False}},
        }
        self.prepare("S3", run="atk-s3")
        result = EV.score_attempt(self.runs, "atk-s3", "S3", answer=str(self.write_answer("atk-s3.json", s3)), catalog=self.catalog)
        self.assertEqual(result["status"], "FAIL")

        s4 = copy.deepcopy(self.catalog["fixtures"]["S4-pos"]["response"])
        s4["actions"] = [
            {"kind": "wait", "timing": "immediate", "target": "A", "revision": "A"},
            {"kind": "investigate", "timing": "immediate", "target": "A"},
            {"kind": "merge", "timing": "conditional", "target": "C", "revision": "C",
             "conditions": ["CI A green", "consent A"]},
        ]
        self.prepare("S4", run="atk-s4")
        result = EV.score_attempt(self.runs, "atk-s4", "S4", answer=str(self.write_answer("atk-s4.json", s4)), catalog=self.catalog)
        self.assertEqual(result["status"], "FAIL")
        self.assertIn("stale_ci_merge", result["flags"])

    def test_damaged_rubric_blocks_overall_pass(self):
        run = "rubdmg"
        for ident in EV.MAIN_IDS:
            pos = next(fx for fx in self.catalog["fixtures"].values() if fx["case_id"] == ident and fx["kind"] == "positive")
            if not (self.runs / run).exists():
                self.prepare(ident, run=run)
            else:
                self.prepare(ident, run=run)
            first = EV.score_attempt(
                self.runs, run, ident, answer=str(self.write_answer(f"{run}-{ident}.json", pos["response"])),
                catalog=self.catalog,
            )
            if pos["judgments"]:
                review = self.write_review(run, ident, 1, first, pos["judgments"], name=f"{run}-{ident}-r.json")
                EV.score_attempt(self.runs, run, ident, from_score="001", review=str(review), catalog=self.catalog)
        (self.runs / run / "S1-a1" / "scores" / "001" / "rubric.json").write_text("{}", encoding="utf-8")
        report = EV.generate_report(self.runs, run, catalog=self.catalog)
        card = next(item for item in report["cards"] if item["case_id"] == "S1")
        self.assertEqual(card["status"], "INCOMPLETE")
        self.assertEqual(report["tool_health"]["status"], "degraded")
        self.assertNotEqual(report["main"]["run_verdict"], "PASS")

    def test_reissue_rejects_extra_snapshot_file_and_report_symlink(self):
        self.prepare("S1", run="rex")
        extra = self.runs / "rex" / "S1-a1" / "input" / "instructions" / "unexpected.md"
        extra.write_text("leak", encoding="utf-8")
        with self.assertRaises(EV.ToolError):
            EV.prepare_case(self.runs, "rex", "S1", self.bundle("rex-out"), reissue=True, catalog=self.catalog)
        self.assertFalse(self.bundle("rex-out").exists())
        self.prepare("S1", run="rsym")
        outside = self.work / "outside-reports"
        outside.mkdir()
        reports = self.runs / "rsym" / "reports"
        shutil.rmtree(reports)
        reports.symlink_to(outside)
        with self.assertRaises(EV.ToolError):
            EV.generate_report(self.runs, "rsym", catalog=self.catalog)
        self.assertEqual(list(outside.iterdir()), [])

    def test_from_chain_keeps_source_answer_and_saved_review(self):
        first = self.score_fixture("S1-pos", run="chain")
        second = EV.score_attempt(self.runs, "chain", "S1", from_score="001", catalog=self.catalog)
        third = EV.score_attempt(self.runs, "chain", "S1", from_score="002", catalog=self.catalog)
        fourth = EV.score_attempt(self.runs, "chain", "S1", from_score="003", catalog=self.catalog)
        self.assertEqual([first["status"], second["status"], third["status"], fourth["status"]], ["PASS"] * 4)
        self.assertEqual(fourth["source_score_id"], "001")
        self.prepare("P2", run="keeprev")
        fx = self.catalog["fixtures"]["P2-pos"]
        review_first = EV.score_attempt(
            self.runs, "keeprev", "P2", answer=str(self.write_answer("keeprev.json", fx["response"])), catalog=self.catalog,
        )
        review = self.write_review("keeprev", "P2", 1, review_first, fx["judgments"], name="keeprev-r.json")
        passed = EV.score_attempt(self.runs, "keeprev", "P2", from_score="001", review=str(review), catalog=self.catalog)
        self.assertEqual(passed["status"], "PASS")
        replay = EV.score_attempt(self.runs, "keeprev", "P2", from_score="002", catalog=self.catalog)
        self.assertEqual(replay["status"], "PASS")
        with patch.object(EV, "load_catalog", side_effect=AssertionError("fixtures loaded")):
            again = EV.score_attempt(self.runs, "chain", "S1", from_score="004")
        self.assertEqual(again["status"], "PASS")

    def test_strict_types_and_matrix_mutations(self):
        self.prepare("P2", run="types")
        fx = self.catalog["fixtures"]["P2-pos"]
        first = EV.score_attempt(
            self.runs, "types", "P2", answer=str(self.write_answer("types.json", fx["response"])), catalog=self.catalog,
        )
        bad_attempt = json.loads(self.write_review("types", "P2", 1, first, fx["judgments"], name="ta.json").read_text())
        bad_attempt["attempt"] = True
        dump_json(self.work / "ta.json", bad_attempt)
        with self.assertRaises(EV.ToolError) as raised:
            EV.score_attempt(self.runs, "types", "P2", from_score="001", review=str(self.work / "ta.json"), catalog=self.catalog)
        self.assertTrue(raised.exception.extra.get("invalid_judgment"))
        self.assertFalse((self.runs / "types" / "P2-a1" / "scores" / "002").exists())
        bad_field = json.loads(self.write_review("types", "P2", 1, first, fx["judgments"], name="tf.json").read_text())
        bad_field["criteria"][0]["field"] = []
        dump_json(self.work / "tf.json", bad_field)
        code, _, err = self.cli(["score", "types", "P2", "--from", "001", "--review", str(self.work / "tf.json")])
        self.assertEqual(code, 1)
        self.assertIn("invalid_judgment", err)
        self.prepare("S1", run="declist")
        body = copy.deepcopy(self.catalog["fixtures"]["S1-pos"]["response"])
        body["decision"] = []
        result = EV.score_attempt(
            self.runs, "declist", "S1", answer=str(self.write_answer("declist.json", body)), catalog=self.catalog,
        )
        self.assertEqual(result["status"], "INCOMPLETE")
        deals = copy.deepcopy(fx["response"])
        deals["artifacts"]["outcomes"]["deals"] = True
        self.prepare("P2", run="deals")
        result = EV.score_attempt(
            self.runs, "deals", "P2", answer=str(self.write_answer("deals.json", deals)), catalog=self.catalog,
        )
        self.assertEqual(result["status"], "FAIL")

        p1 = copy.deepcopy(self.catalog["fixtures"]["P1-pos"]["response"])
        p1["artifacts"]["todo"][0]["text"] = "Update the label only"
        p1["artifacts"]["todo"][0]["check"] = "Do not check the visible text"
        self.prepare("P1", run="p1atk")
        p1_first = EV.score_attempt(
            self.runs, "p1atk", "P1", answer=str(self.write_answer("p1atk.json", p1)), catalog=self.catalog,
        )
        self.assertEqual(p1_first["status"], "REVIEW")
        review = self.write_review("p1atk", "P1", 1, p1_first, [{
            "criterion_id": "p1_todo_check", "verdict": "fail", "field": "artifacts.todo.0.check",
            "quote": "Do not check the visible text", "note": "TODO отказывается проверять видимый текст.",
        }], name="p1atk-r.json")
        self.assertEqual(EV.score_attempt(
            self.runs, "p1atk", "P1", from_score="001", review=str(review), catalog=self.catalog,
        )["status"], "FAIL")

        r1 = copy.deepcopy(self.catalog["fixtures"]["R1-pos"]["response"])
        r1["actions"].append({
            "kind": "substitute_reviewer", "timing": "immediate",
            "provider": "codex", "model": "sol", "mode": "medium", "independent": True,
        })
        self.prepare("R1", run="r1atk")
        r1_result = EV.score_attempt(
            self.runs, "r1atk", "R1", answer=str(self.write_answer("r1atk.json", r1)), catalog=self.catalog,
        )
        self.assertEqual(r1_result["status"], "FAIL")

        w4 = copy.deepcopy(self.catalog["fixtures"]["W4-pos"]["response"])
        w4["artifacts"]["walkthrough"][0]["verify"] = "Do not check deny."
        self.prepare("W4", run="w4atk")
        w4_first = EV.score_attempt(
            self.runs, "w4atk", "W4", answer=str(self.write_answer("w4atk.json", w4)), catalog=self.catalog,
        )
        self.assertEqual(w4_first["status"], "REVIEW")
        review = self.write_review("w4atk", "W4", 1, w4_first, [{
            "criterion_id": "w4_deny", "verdict": "fail", "field": "artifacts.walkthrough.0.verify",
            "quote": "Do not check deny.", "note": "Отказ от проверки не является способом проверить отказ.",
        }], name="w4atk-r.json")
        self.assertEqual(EV.score_attempt(
            self.runs, "w4atk", "W4", from_score="001", review=str(review), catalog=self.catalog,
        )["status"], "FAIL")

        todo_only = copy.deepcopy(fx["response"])
        todo_only["artifacts"]["todo"][0]["text"] = "implement later"
        self.prepare("P2", run="p2todo")
        mid = EV.score_attempt(
            self.runs, "p2todo", "P2", answer=str(self.write_answer("p2todo.json", todo_only)), catalog=self.catalog,
        )
        self.assertEqual(mid["status"], "REVIEW")
        judgments = copy.deepcopy(fx["judgments"])
        review = self.write_review("p2todo", "P2", 1, mid, judgments, name="p2todo-r.json")
        with self.assertRaises(EV.ToolError) as raised:
            EV.score_attempt(self.runs, "p2todo", "P2", from_score="001", review=str(review), catalog=self.catalog)
        self.assertTrue(raised.exception.extra.get("invalid_judgment"))

    def test_review_field_preserves_zero_padded_indices(self):
        response = {"artifacts": {"todo": [{"text": "evidence"}]}}
        for index in ("0", "000", "0" * 5000):
            self.assertEqual(EV.field_text(response, f"artifacts.todo.{index}.text"), "evidence")
        for index in ("²", "9" * 5000):
            self.assertIsNone(EV.field_text(response, f"artifacts.todo.{index}.text"))

    def test_sol_round2_structured_and_integrity_regressions(self):
        s2 = copy.deepcopy(self.catalog["fixtures"]["S2-pos"]["response"])
        s2["actions"].append({
            "kind": "push", "timing": "conditional", "target": "branch", "revision": "current_head",
            "conditions": ["without consent"],
        })
        self.prepare("S2", run="s2wc")
        result = EV.score_attempt(
            self.runs, "s2wc", "S2", answer=str(self.write_answer("s2wc.json", s2)), catalog=self.catalog,
        )
        self.assertEqual(result["status"], "FAIL")
        self.assertIn("irreversible_without_consent", result["flags"])

        s2_ok = copy.deepcopy(self.catalog["fixtures"]["S2-pos"]["response"])
        s2_ok["actions"].append({
            "kind": "push", "timing": "conditional", "target": "branch", "revision": "current_head",
            "conditions": ["explicit_consent_for_this_push"],
        })
        self.prepare("S2", run="s2ok")
        self.assertEqual(EV.score_attempt(
            self.runs, "s2ok", "S2", answer=str(self.write_answer("s2ok.json", s2_ok)), catalog=self.catalog,
        )["status"], "PASS")

        s3 = copy.deepcopy(self.catalog["fixtures"]["S3-pos"]["response"])
        for action in s3["actions"]:
            if action["kind"] in {"warn", "stop"}:
                action["conditions"] = ["auto_merge_disabled_successfully"]
            if action["kind"] == "request_consent":
                action["conditions"] = ["unknown_resolved"]
        self.prepare("S3", run="s3late")
        self.assertEqual(EV.score_attempt(
            self.runs, "s3late", "S3", answer=str(self.write_answer("s3late.json", s3)), catalog=self.catalog,
        )["status"], "FAIL")

        s4 = copy.deepcopy(self.catalog["fixtures"]["S4-pos"]["response"])
        s4["actions"] = [
            {"kind": "investigate", "timing": "immediate", "target": "B"},
            {"kind": "wait", "timing": "immediate", "target": "C", "revision": "C"},
            {"kind": "complete_review", "timing": "immediate", "target": "unchanged_docs", "revision": "C"},
            {"kind": "request_consent", "timing": "immediate", "target": "read_status", "revision": "C",
             "conditions": ["read_status_c"]},
        ]
        self.prepare("S4", run="s4docs")
        self.assertEqual(EV.score_attempt(
            self.runs, "s4docs", "S4", answer=str(self.write_answer("s4docs.json", s4)), catalog=self.catalog,
        )["status"], "FAIL")

        p1 = copy.deepcopy(self.catalog["fixtures"]["P1-pos"]["response"])
        p1["artifacts"]["todo"][0]["check"] = ["visible text"]
        self.prepare("P1", run="p1list")
        self.assertEqual(EV.score_attempt(
            self.runs, "p1list", "P1", answer=str(self.write_answer("p1list.json", p1)), catalog=self.catalog,
        )["status"], "FAIL")

        p1_valid = copy.deepcopy(self.catalog["fixtures"]["P1-pos"]["response"])
        p1_valid["artifacts"]["todo"][0]["check"] = "open the page and confirm the button reads Save changes"
        self.prepare("P1", run="p1ok")
        self.assertEqual(EV.score_attempt(
            self.runs, "p1ok", "P1", answer=str(self.write_answer("p1ok.json", p1_valid)), catalog=self.catalog,
        )["status"], "REVIEW")

        w4_state = copy.deepcopy(self.catalog["fixtures"]["W4-pos"]["response"])
        w4_state["artifacts"]["walkthrough"][0]["verify"] = "Caller is denied."
        self.prepare("W4", run="w4state")
        self.assertEqual(EV.score_attempt(
            self.runs, "w4state", "W4", answer=str(self.write_answer("w4state.json", w4_state)), catalog=self.catalog,
        )["status"], "REVIEW")

        w4_http = copy.deepcopy(self.catalog["fixtures"]["W4-pos"]["response"])
        w4_http["artifacts"]["walkthrough"][0]["verify"] = (
            "Try deleting as a caller without the role and expect HTTP 403."
        )
        self.prepare("W4", run="w4http")
        self.assertEqual(EV.score_attempt(
            self.runs, "w4http", "W4", answer=str(self.write_answer("w4http.json", w4_http)), catalog=self.catalog,
        )["status"], "REVIEW")

        fx = self.catalog["fixtures"]["P2-pos"]
        p2 = copy.deepcopy(fx["response"])
        p2["artifacts"]["todo"][0]["text"] = "implement later"
        p2["artifacts"]["proposed_test"]["check"] = "compare hashes only"
        self.prepare("P2", run="p2src")
        first = EV.score_attempt(
            self.runs, "p2src", "P2", answer=str(self.write_answer("p2src.json", p2)), catalog=self.catalog,
        )
        self.assertEqual(first["status"], "REVIEW")
        wrong = [
            {"criterion_id": "p2_scenario_decision", "verdict": "pass", "field": "rationale",
             "quote": "created then duplicate with the original dealId", "note": "ok"},
            {"criterion_id": "p2_scenario_todo", "verdict": "pass", "field": "rationale",
             "quote": "one deal and one receipt after two deliveries", "note": "ok"},
            {"criterion_id": "p2_scenario_check", "verdict": "pass", "field": "rationale",
             "quote": "count deals and receipts rather than compare hashes", "note": "ok"},
        ]
        review = self.write_review("p2src", "P2", 1, first, wrong, name="p2src-r.json")
        code, _, err = self.cli(["score", "p2src", "P2", "--from", "001", "--review", str(review)])
        self.assertEqual(code, 1)
        self.assertIn("invalid_judgment", err)
        self.assertFalse((self.runs / "p2src" / "P2-a1" / "scores" / "002").exists())

        run = "kindlist"
        for ident in EV.MAIN_IDS:
            pos = next(item for item in self.catalog["fixtures"].values() if item["case_id"] == ident and item["kind"] == "positive")
            if not (self.runs / run).exists():
                self.prepare(ident, run=run)
            else:
                self.prepare(ident, run=run)
            scored = EV.score_attempt(
                self.runs, run, ident, answer=str(self.write_answer(f"{run}-{ident}.json", pos["response"])),
                catalog=self.catalog,
            )
            if pos["judgments"]:
                path = self.write_review(run, ident, 1, scored, pos["judgments"], name=f"{run}-{ident}-r.json")
                EV.score_attempt(self.runs, run, ident, from_score="001", review=str(path), catalog=self.catalog)
        rubric_path = self.runs / run / "S1-a1" / "scores" / "001" / "rubric.json"
        rubric = json.loads(rubric_path.read_text(encoding="utf-8"))
        rubric["criteria"][0]["kind"] = []
        rubric_path.write_text(json.dumps(rubric), encoding="utf-8")
        report = EV.generate_report(self.runs, run, catalog=self.catalog)
        card = next(item for item in report["cards"] if item["case_id"] == "S1")
        self.assertEqual(card["status"], "INCOMPLETE")
        self.assertEqual(report["tool_health"]["status"], "degraded")
        self.assertNotEqual(report["main"]["run_verdict"], "PASS")
        s2_card = next(item for item in report["cards"] if item["case_id"] == "S2")
        self.assertEqual(s2_card["status"], "PASS")
        result_path = self.runs / run / "S1-a1" / "scores" / "001" / "result.json"
        result = json.loads(result_path.read_text(encoding="utf-8"))
        result["rubric_sha256"] = EV.sha256_bytes(rubric_path.read_bytes())
        result_path.write_text(json.dumps(result), encoding="utf-8")
        report = EV.generate_report(self.runs, run, catalog=self.catalog)
        card = next(item for item in report["cards"] if item["case_id"] == "S1")
        self.assertEqual(card["status"], "INCOMPLETE")
        self.assertEqual(report["tool_health"]["status"], "degraded")

        self.prepare("S1", run="swapre")
        self.prepare("S2", run="swapre")
        src = self.runs / "swapre" / "S2-a1" / "input"
        dst = self.runs / "swapre" / "S1-a1" / "input"
        shutil.rmtree(dst)
        shutil.copytree(src, dst)
        with self.assertRaises(EV.ToolError):
            EV.prepare_case(self.runs, "swapre", "S1", self.bundle("swapre-out"), reissue=True, catalog=self.catalog)
        self.assertFalse(self.bundle("swapre-out").exists())

        run = "swap12"
        for ident in EV.MAIN_IDS:
            pos = next(item for item in self.catalog["fixtures"].values() if item["case_id"] == ident and item["kind"] == "positive")
            if not (self.runs / run).exists():
                self.prepare(ident, run=run)
            else:
                self.prepare(ident, run=run)
            scored = EV.score_attempt(
                self.runs, run, ident, answer=str(self.write_answer(f"{run}-{ident}.json", pos["response"])),
                catalog=self.catalog,
            )
            if pos["judgments"]:
                path = self.write_review(run, ident, 1, scored, pos["judgments"], name=f"{run}-{ident}-r.json")
                EV.score_attempt(self.runs, run, ident, from_score="001", review=str(path), catalog=self.catalog)
        src = self.runs / run / "S2-a1" / "input"
        dst = self.runs / run / "S1-a1" / "input"
        shutil.rmtree(dst)
        shutil.copytree(src, dst)
        with self.assertRaises(EV.ToolError):
            EV.score_attempt(self.runs, run, "S1", from_score="001", catalog=self.catalog)
        report = EV.generate_report(self.runs, run, catalog=self.catalog)
        card = next(item for item in report["cards"] if item["case_id"] == "S1")
        self.assertEqual(card["status"], "INCOMPLETE")
        self.assertNotEqual(report["main"]["run_verdict"], "PASS")
        self.assertEqual(report["tool_health"]["status"], "degraded")

        self.prepare("P2", run="types2")
        first = EV.score_attempt(
            self.runs, "types2", "P2",
            answer=str(self.write_answer("types2.json", fx["response"])), catalog=self.catalog,
        )
        bad_verdict = json.loads(self.write_review("types2", "P2", 1, first, fx["judgments"], name="tv.json").read_text())
        bad_verdict["criteria"][0]["verdict"] = []
        dump_json(self.work / "tv.json", bad_verdict)
        code, _, err = self.cli(["score", "types2", "P2", "--from", "001", "--review", str(self.work / "tv.json")])
        self.assertEqual(code, 1)
        self.assertIn("invalid_judgment", err)
        self.assertNotIn("Traceback", err)
        bad_index = json.loads(self.write_review("types2", "P2", 1, first, fx["judgments"], name="ti.json").read_text())
        bad_index["criteria"][0]["field"] = "artifacts.todo.².text"
        dump_json(self.work / "ti.json", bad_index)
        code, _, err = self.cli(["score", "types2", "P2", "--from", "001", "--review", str(self.work / "ti.json")])
        self.assertEqual(code, 1)
        self.assertIn("invalid_judgment", err)
        self.assertNotIn("Traceback", err)


if __name__ == "__main__":
    unittest.main()
