import os
from pathlib import Path
from alembic import command
from alembic.config import Config

if __name__ == "__main__":
    config = Config()
    config.set_main_option(
        "script_location",
        str(Path("services") / (os.environ["SERVICE"] + "-service") / "migrations"),
    )
    command.upgrade(config, "head")
