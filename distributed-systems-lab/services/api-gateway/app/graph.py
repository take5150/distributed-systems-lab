import asyncio
import strawberry
from strawberry.dataloader import DataLoader
from strawberry.fastapi import GraphQLRouter
from strawberry.types import Info
import lab_pb2 as p
from shared.rpc import invoke, record
from .business import OrderInput, create_order


@strawberry.type
class Product:
    sku: str
    name: str
    stock: int


@strawberry.type
class Order:
    id: str
    sku: str
    quantity: int
    status: str
    version: int
    saga: str

    @strawberry.field
    async def product(self, info: Info, batched: bool = True) -> Product | None:
        if batched:
            return await info.context["loader"].load(self.sku)
        obj = await asyncio.to_thread(invoke, "inventory", "Batch", p.Keys(ids=[self.sku]))
        return Product(**record(obj.items[0])) if obj.items else None


async def context():
    async def load(keys: list[str]):
        rows = await asyncio.to_thread(invoke, "inventory", "Batch", p.Keys(ids=keys))
        by_sku = {i.sku: Product(**record(i)) for i in rows.items}
        return [by_sku.get(key) for key in keys]

    return {"loader": DataLoader(load_fn=load)}


@strawberry.type
class Query:
    @strawberry.field
    async def orders(self, info: Info) -> list[Order]:
        items = await asyncio.to_thread(invoke, "order", "List", p.Empty())
        return [Order(**record(i)) for i in items.items]

    @strawberry.field
    async def order(self, info: Info, id: str) -> Order:
        return Order(**record(await asyncio.to_thread(invoke, "order", "Get", p.Key(id=id))))


@strawberry.type
class Mutation:
    @strawberry.mutation
    async def register_order(self, sku: str, quantity: int, id: str | None = None) -> Order:
        result = await asyncio.to_thread(
            create_order, OrderInput(sku=sku, quantity=quantity, id=id)
        )
        return Order(**result)


graphql = GraphQLRouter(
    strawberry.Schema(query=Query, mutation=Mutation), context_getter=context, graphql_ide=None
)
