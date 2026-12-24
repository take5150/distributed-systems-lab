import asyncio
import strawberry
from strawberry.dataloader import DataLoader
from strawberry.fastapi import GraphQLRouter
from strawberry.types import Info
import lab_pb2 as p
from shared.rpc import invoke, record
from .business import OrderInput, create_order


# Strawberry は Python の型から GraphQL スキーマを作る。Product と Order は API が公開するフィールドの型。
# Django のビューが URL ごとに応答を組み立てるのに対し、GraphQL は要求されたフィールドを resolver で解決する。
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

    # 注文に product が要求されたときだけ、注文の SKU を使って Inventory へ問い合わせる。
    # 個別に呼ぶと注文の件数だけ RPC が増えるため、既定では DataLoader でまとめる。
    @strawberry.field
    async def product(self, info: Info, batched: bool = True) -> Product | None:
        if batched:
            return await info.context["loader"].load(self.sku)
        obj = await asyncio.to_thread(invoke, "inventory", "Batch", p.Keys(ids=[self.sku]))
        return Product(**record(obj.items[0])) if obj.items else None


# リクエストごとに DataLoader を作り、同じ GraphQL リクエスト内の SKU を Inventory.Batch にまとめる。
# 同期 gRPC は to_thread で実行し、応答待ちで GraphQL のイベントループを塞がないようにする。
# Batch 応答は SKU で引き直し、DataLoader が要求した順番に揃えて返す。
async def context():
    async def load(keys: list[str]):
        rows = await asyncio.to_thread(invoke, "inventory", "Batch", p.Keys(ids=keys))
        by_sku = {i.sku: Product(**record(i)) for i in rows.items}
        return [by_sku.get(key) for key in keys]

    return {"loader": DataLoader(load_fn=load)}


# Query は読み取りの入口。Order の一覧・個別取得は REST と同じ Order サービスの gRPC を通る。
@strawberry.type
class Query:
    @strawberry.field
    async def orders(self, info: Info) -> list[Order]:
        items = await asyncio.to_thread(invoke, "order", "List", p.Empty())
        return [Order(**record(i)) for i in items.items]

    @strawberry.field
    async def order(self, info: Info, id: str) -> Order:
        return Order(**record(await asyncio.to_thread(invoke, "order", "Get", p.Key(id=id))))


# Mutation は状態を変更する入口。注文登録は REST と同じ入力モデルと関数を再利用するので、
# GraphQL 経由でも Order → Inventory の引当と Outbox への保存につながる。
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
