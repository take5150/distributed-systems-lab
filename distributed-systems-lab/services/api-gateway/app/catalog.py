from typing import Annotated

from fastapi import APIRouter, Response
from pydantic import BaseModel, ConfigDict, Field, StringConstraints
import lab_pb2 as p
from shared.rpc import invoke, record

Sku = Annotated[str, StringConstraints(pattern=r"^[A-Z0-9][A-Z0-9_-]{0,31}$")]
Name = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=100)]
Stock = Annotated[int, Field(strict=True, ge=0, le=2_147_483_647)]
router = APIRouter(prefix="/api/products", tags=["商品台帳"])


class ProductFields(BaseModel):
    model_config = ConfigDict(extra="forbid", from_attributes=True)
    name: Name
    stock: Stock


class ProductData(ProductFields):
    sku: Sku


class StockUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    stock: Stock


@router.get("", response_model=list[ProductData])
def list_products():
    return [record(item) for item in invoke("inventory", "List", p.Empty()).items]


@router.post("", response_model=ProductData, status_code=201)
def create_product(data: ProductData, response: Response):
    result = invoke("inventory", "Create", p.Product(**data.model_dump()))
    response.headers["Location"] = f"/api/products/{data.sku}"
    return record(result)


@router.get("/{sku}", response_model=ProductData)
def get_product(sku: Sku):
    return record(invoke("inventory", "Get", p.Key(id=sku)))


@router.put("/{sku}", response_model=ProductData)
def replace_product(sku: Sku, data: ProductFields):
    return record(invoke("inventory", "Replace", p.Product(sku=sku, **data.model_dump())))


@router.patch("/{sku}", response_model=ProductData)
def update_stock(sku: Sku, data: StockUpdate):
    return record(invoke("inventory", "SetStock", p.Stock(sku=sku, stock=data.stock)))


@router.delete("/{sku}", status_code=204)
def remove_product(sku: Sku):
    invoke("inventory", "Delete", p.Key(id=sku))
    return Response(status_code=204)
