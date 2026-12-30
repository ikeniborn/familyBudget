"""Shared mutation and validation helpers for user and admin import staging endpoints."""

from __future__ import annotations

from collections.abc import Sequence
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from backend.app.schemas.import_multibank_schema import BulkUpdateRequest, StagingUpdateRequest

VALID_RECORD_TYPES: tuple[str, ...] = ("fact", "plan")
PATCH_NULLABLE_FIELDS: tuple[str, ...] = (
    "article_id",
    "financial_center_id",
    "cost_center_id",
    "budget_description",
    "user_comment",
)
BULK_NULLABLE_FIELDS: tuple[str, ...] = (
    "article_id",
    "financial_center_id",
    "cost_center_id",
)


class StagingMutationError(Exception):
    """Domain validation error mapped to HTTPException by staging routers."""

    def __init__(self, status_code: int, detail: str) -> None:
        super().__init__(detail)
        self.status_code = status_code
        self.detail = detail


def _validated_record_type(raw_value: str | None) -> str:
    if raw_value not in VALID_RECORD_TYPES or raw_value is None:
        raise StagingMutationError(400, "record_type must be 'fact' or 'plan'")
    return raw_value


def apply_staging_patch(record: Any, update_data: StagingUpdateRequest) -> None:
    """Apply explicit PATCH fields (including explicit null) to a staging record."""
    fields_set = update_data.model_fields_set
    validated_type: str | None = None
    if "record_type" in fields_set:
        validated_type = _validated_record_type(update_data.record_type)

    for field in PATCH_NULLABLE_FIELDS:
        if field in fields_set:
            setattr(record, field, getattr(update_data, field))

    if validated_type is not None:
        record.record_type = validated_type


def validate_bulk_update_request(request: BulkUpdateRequest) -> None:
    """Validate bulk-update request payload before querying or mutating records."""
    if not request.staging_ids:
        raise StagingMutationError(400, "staging_ids cannot be empty")
    if len(request.staging_ids) != len(set(request.staging_ids)):
        raise StagingMutationError(400, "staging_ids must contain distinct IDs")
    if "record_type" in request.model_fields_set:
        _validated_record_type(request.record_type)


def apply_bulk_staging_update(records: Sequence[Any], request: BulkUpdateRequest) -> int:
    """Validate strict all-or-nothing ID match and apply explicit fields (including null)."""
    validate_bulk_update_request(request)

    if not records:
        raise StagingMutationError(404, "No staging records found")

    requested_set = set(request.staging_ids)
    found_ids = {record.id for record in records}
    if len(records) != len(request.staging_ids) or found_ids != requested_set:
        raise StagingMutationError(
            404,
            f"Some staging records not found. Requested: {len(request.staging_ids)}, Found: {len(records)}",
        )

    fields_set = request.model_fields_set
    validated_type: str | None = None
    if "record_type" in fields_set:
        validated_type = _validated_record_type(request.record_type)

    for record in records:
        for field in BULK_NULLABLE_FIELDS:
            if field in fields_set:
                setattr(record, field, getattr(request, field))
        if validated_type is not None:
            record.record_type = validated_type

    return len(records)
