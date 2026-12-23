# MEditor Linux 免安装包组装镜像（在 Windows 宿主上交叉打包用）
#
# 用法：
#   docker build -t meditor-linux-builder:1 -f packaging/linux/Dockerfile packaging/linux
#   MSYS_NO_PATHCONV=1 docker run --rm \
#     -v "<client 绝对路径>:/work/src" \
#     -v "<client>/release-artifacts/linux:/work/out" \
#     meditor-linux-builder:1 \
#     sh /work/src/packaging/linux/build-electron-portable.sh
#
# 组装只需 python3（Electron zip 解压）+ tar/sed（busybox 级工具，基座自带）；
# 前端 dist 在 Windows 侧先行 `npm run build` 产出（vite 产物跨平台一致）。
FROM ubuntu:20.04

RUN sed -i 's|archive.ubuntu.com|mirrors.aliyun.com|g; s|security.ubuntu.com|mirrors.aliyun.com|g' /etc/apt/sources.list \
    && apt-get update && apt-get install -y --no-install-recommends python3 \
    && rm -rf /var/lib/apt/lists/*
