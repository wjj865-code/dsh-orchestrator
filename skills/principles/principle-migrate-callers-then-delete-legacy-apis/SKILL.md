---
name: principle-migrate-callers-then-delete-legacy-apis
description: poteto Migrate Callers Then Delete Legacy APIs：换 API 同波迁移删旧
license: MIT
---

# Migrate Callers Then Delete Legacy APIs

- Update tests to assert the new contract, and delete tests that only protect pre-refactor implementation details

**When this applies:**
- No external users depend on backward compatibility
- The project can absorb coordinated breaking changes
- The new API is part of a simplification or refactor initiative
