"""boto3 clients for the jobs (SQS in, EventBridge out), pointed at LocalStack when
AWS_ENDPOINT_URL is set."""

from typing import Any

import boto3

from app.config import Settings


def aws_client(service: str, settings: Settings) -> Any:
    options: dict[str, Any] = {"region_name": settings.aws_region}
    if settings.aws_endpoint_url is not None:
        options["endpoint_url"] = str(settings.aws_endpoint_url).rstrip("/")
    if settings.aws_access_key_id and settings.aws_secret_access_key:
        options["aws_access_key_id"] = settings.aws_access_key_id
        options["aws_secret_access_key"] = settings.aws_secret_access_key.get_secret_value()
    return boto3.client(service, **options)  # type: ignore[call-overload]
