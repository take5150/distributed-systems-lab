import pytest
from pydantic import ValidationError

from app.catalog import ProductData
from app.main import app
from infra.client import endpoint


@pytest.mark.parametrize(
    "changes",
    [
        {"stock": -1},
        {"stock": True},
        {"stock": 2**31},
        {"name": "  "},
        {"sku": "a/b"},
        {"unused": 1},
    ],
)
def test_invalid_product(changes):
    with pytest.raises(ValidationError):
        ProductData.model_validate({"sku": "TEST", "name": "商品", "stock": 1} | changes)


@pytest.mark.parametrize(
    "url",
    [
        "https://sqs.amazonaws.com",
        "http://localstack.example.org",
        "http://localhost@external.com",
        "http://localhost:4566/redirect",
    ],
)
def test_sdk_requires_local_endpoint(monkeypatch, url):
    monkeypatch.setenv("AWS_ENDPOINT_URL", url)
    with pytest.raises(ValueError):
        endpoint()


def test_rest_contract():
    paths = app.openapi()["paths"]
    assert set(paths["/api/products"]) == {"get", "post"}
    assert set(paths["/api/products/{sku}"]) == {"get", "put", "patch", "delete"}
    assert "201" in paths["/api/products"]["post"]["responses"]
    assert "204" in paths["/api/products/{sku}"]["delete"]["responses"]


def test_event_version_and_retry_identity():
    from shared.events import event, validate_event

    message = event("order.created", "contract-order", {"quantity": 1})
    validate_event(message)
    assert message["correlation_id"] == message["headers"]["x-correlation-id"]
    for change in [{"schema_version": 2}, {"event_id": ""}, {"headers": []}]:
        with pytest.raises(ValueError):
            validate_event(message | change)
