---
name: principle-migrate-callers-then-delete-legacy-apis
description: 迁移调用方后删旧 API 原则：引入新内部 API 且旧调用方仍存在时应用，在同一波里迁移调用方、更新测试并删除旧 API，不留兼容层。
whenToUse: 内部重构引入替代旧 API 的新接口、代码库仍存在旧调用方且无需对外向后兼容时加载。
license: MIT
---

# Migrate Callers Then Delete Legacy APIs

引入新内部 API 时，在同一波改动里迁移所有调用方并删除旧 API，不留兼容包装或双轨并存。

- 适用前提：没有外部用户依赖向后兼容，项目能承受有协调的内部破坏性变更，且新 API 属于简化或重构的一部分。
- 把所有调用点改到新 API，随后直接删除旧接口、旧分支与转发层。
- 更新测试去断言新契约；只保护重构前实现细节的测试直接删掉，不为旧实现保留测试。
