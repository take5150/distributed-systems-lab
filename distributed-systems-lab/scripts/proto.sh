#!/bin/sh
set -eu
python -m grpc_tools.protoc -I proto --python_out=proto/generated --grpc_python_out=proto/generated proto/lab.proto
