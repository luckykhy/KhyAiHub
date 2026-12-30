# Backend operator entry points

This directory contains executable Node entry points. They delegate to runtime services and must resolve state through `utils/dataHome`.

- `collaboration-ledger.js`: verify, rebuild, inspect, import and revoke collaboration ledger records. Destructive operations require `--confirm`.
