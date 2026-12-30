"""Unit tests for staging PATCH and bulk-update mutation helpers (R-01).

Uses importlib fallback so tests run cleanly under both standalone Pydantic/uv
`python -m unittest` (without full `email_validator` / `backend.app.schemas.__init__`)
and full `pytest`.
"""

from __future__ import annotations

import importlib.util
import sys
import unittest
from dataclasses import dataclass
from pathlib import Path
from typing import Any

_REPO_ROOT = Path(__file__).resolve().parents[3]


def _load_module(name: str, rel_path: str) -> Any:
    spec = importlib.util.spec_from_file_location(name, _REPO_ROOT / rel_path)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


try:
    from backend.app.schemas.import_multibank_schema import BulkUpdateRequest, StagingUpdateRequest
    from backend.app.services.staging_mutations import (
        StagingMutationError,
        apply_bulk_staging_update,
        apply_staging_patch,
        validate_bulk_update_request,
    )
except ImportError:
    _schemas = _load_module(
        "_import_multibank_schema",
        "backend/app/schemas/import_multibank_schema.py",
    )
    _mutations = _load_module(
        "_staging_mutations",
        "backend/app/services/staging_mutations.py",
    )
    BulkUpdateRequest = _schemas.BulkUpdateRequest
    StagingUpdateRequest = _schemas.StagingUpdateRequest
    StagingMutationError = _mutations.StagingMutationError
    apply_bulk_staging_update = _mutations.apply_bulk_staging_update
    apply_staging_patch = _mutations.apply_staging_patch
    validate_bulk_update_request = _mutations.validate_bulk_update_request


@dataclass
class _DummyStagingRecord:
    id: int
    article_id: int | None = 10
    financial_center_id: int | None = 20
    cost_center_id: int | None = 30
    budget_description: str | None = "Initial budget description"
    user_comment: str | None = "Initial comment"
    record_type: str = "fact"


class TestStagingMutations(unittest.TestCase):
    """Verify explicit null clearing, omitted field preservation, and all-or-nothing bulk IDs."""

    def test_patch_explicit_null_clears_nullable_fields_while_preserving_omitted(self) -> None:
        record = _DummyStagingRecord(id=1)
        payload = StagingUpdateRequest.model_validate(
            {
                "article_id": None,
                "cost_center_id": None,
                "user_comment": None,
            }
        )

        apply_staging_patch(record, payload)

        self.assertIsNone(record.article_id)
        self.assertEqual(record.financial_center_id, 20)
        self.assertIsNone(record.cost_center_id)
        self.assertEqual(record.budget_description, "Initial budget description")
        self.assertIsNone(record.user_comment)
        self.assertEqual(record.record_type, "fact")

    def test_patch_updates_non_null_values_and_valid_record_type(self) -> None:
        record = _DummyStagingRecord(id=2)
        payload = StagingUpdateRequest.model_validate(
            {
                "article_id": 99,
                "financial_center_id": None,
                "budget_description": None,
                "record_type": "plan",
            }
        )

        apply_staging_patch(record, payload)

        self.assertEqual(record.article_id, 99)
        self.assertIsNone(record.financial_center_id)
        self.assertIsNone(record.budget_description)
        self.assertEqual(record.record_type, "plan")

    def test_patch_rejects_null_or_invalid_record_type_without_mutating_row(self) -> None:
        for bad_type in (None, "", "invalid"):
            record = _DummyStagingRecord(id=3, article_id=10, record_type="fact")
            payload = StagingUpdateRequest.model_validate(
                {
                    "article_id": None,
                    "record_type": bad_type,
                }
            )
            with self.assertRaises(StagingMutationError) as ctx:
                apply_staging_patch(record, payload)

            self.assertEqual(ctx.exception.status_code, 400)
            self.assertIn("record_type", ctx.exception.detail)
            self.assertEqual(record.article_id, 10)
            self.assertEqual(record.record_type, "fact")

    def test_bulk_update_clears_explicit_null_and_returns_updated_count(self) -> None:
        rows = [_DummyStagingRecord(id=1), _DummyStagingRecord(id=2)]
        request = BulkUpdateRequest.model_validate(
            {
                "staging_ids": [1, 2],
                "article_id": None,
                "cost_center_id": None,
            }
        )

        updated_count = apply_bulk_staging_update(rows, request)

        self.assertEqual(updated_count, 2)
        for row in rows:
            self.assertIsNone(row.article_id)
            self.assertEqual(row.financial_center_id, 20)
            self.assertIsNone(row.cost_center_id)
            self.assertEqual(row.record_type, "fact")

    def test_bulk_update_rejects_partial_id_match_all_or_nothing(self) -> None:
        row_one = _DummyStagingRecord(id=1, article_id=10, financial_center_id=20)
        request = BulkUpdateRequest.model_validate(
            {
                "staging_ids": [1, 999],
                "article_id": None,
                "financial_center_id": 77,
            }
        )

        with self.assertRaises(StagingMutationError) as ctx:
            apply_bulk_staging_update([row_one], request)

        self.assertEqual(ctx.exception.status_code, 404)
        self.assertIn("Requested: 2, Found: 1", ctx.exception.detail)
        self.assertEqual(row_one.article_id, 10)
        self.assertEqual(row_one.financial_center_id, 20)

    def test_bulk_update_rejects_empty_duplicate_zero_found_and_bad_record_type(self) -> None:
        empty_req = BulkUpdateRequest.model_validate({"staging_ids": [], "article_id": 5})
        with self.assertRaises(StagingMutationError) as empty_ctx:
            validate_bulk_update_request(empty_req)
        self.assertEqual(empty_ctx.exception.status_code, 400)

        dup_req = BulkUpdateRequest.model_validate({"staging_ids": [1, 1], "article_id": 5})
        with self.assertRaises(StagingMutationError) as dup_ctx:
            validate_bulk_update_request(dup_req)
        self.assertEqual(dup_ctx.exception.status_code, 400)

        bad_rt_req = BulkUpdateRequest.model_validate({"staging_ids": [1], "record_type": None})
        with self.assertRaises(StagingMutationError) as rt_ctx:
            validate_bulk_update_request(bad_rt_req)
        self.assertEqual(rt_ctx.exception.status_code, 400)

        missing_req = BulkUpdateRequest.model_validate({"staging_ids": [42], "article_id": 5})
        with self.assertRaises(StagingMutationError) as missing_ctx:
            apply_bulk_staging_update([], missing_req)
        self.assertEqual(missing_ctx.exception.status_code, 404)
        self.assertEqual(missing_ctx.exception.detail, "No staging records found")


if __name__ == "__main__":
    unittest.main()
