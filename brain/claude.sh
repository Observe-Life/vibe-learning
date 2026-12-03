#!/bin/sh
# 垫片入口：serve.mjs 会按名字找 claude 命令，这个壳把它指到垫片本体。
# 容器里 /usr/local/bin/claude 是指向本文件的符号链接，$0 是链接路径，
# 必须先解析出真身位置再取目录，否则 node 会去链接所在目录找 claude.mjs。
exec node "$(dirname "$(readlink -f "$0")")/claude.mjs" "$@"
