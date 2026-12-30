# 主诉

用户要求对 Khyaihub 审计后按建议收口。审计发现迁移期守卫口径失真：SSOT 扫描范围遗漏 `core/runtime/`，构建产物根常量误写为 `entries`，layout 不读取未跟踪 manifest，旧 `delivery/` 与迁移真源并存。
