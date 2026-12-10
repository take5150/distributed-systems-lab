from shared.store import engine, sql

with engine().connect() as db:
    user, own = sql(db, "SELECT current_user,current_database()").one()
    assert not sql(
        db, "SELECT rolsuper OR rolcreatedb FROM pg_roles WHERE rolname=current_user"
    ).scalar()
    for name in ["catalog", "orders", "billing", "files", "notifications", "postgres"]:
        assert sql(
            db, "SELECT has_database_privilege(current_user,:name,'CONNECT')", name=name
        ).scalar() == (name == own)
    print(user, own, "専用 DB のみ接続可")
