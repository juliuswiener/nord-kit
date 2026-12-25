---
name: organize-modules
description: "Organize modules vertically by feature domain, not horizontally by language construct. Use when creating a new package or module, or when asked how to split or regroup modules."
---

# Module Organization Guidelines

## Organize Vertically, Not Horizontally

In a new package, create no `Types`, `Constants`, or `Lib` module. Where a repository already
has them, follow its style; regroup only when that is the task.

**Vertical** (by feature domain):
- `Syntax` -- syntax tree type + traversal utilities
- `Parsing` -- parser type + parsers + parse error messages
- `Infer` -- type inference logic + inference error types
- `Evaluation` -- evaluator + evaluated AST
- `Pretty` -- pretty-printing

**Horizontal** (by language construct -- avoid this):
- `Types` -- all types dumped together
- `Lib` -- all functions dumped together
- `Constants` -- all constants dumped together

### Why Vertical Wins

1. **Separability**: Vertical modules can be extracted into standalone packages. Horizontal modules are too coupled.
2. **Build granularity**: Changing type inference only rebuilds modules that depend on inference. A `Types` module change rebuilds everything.
3. **Related changes stay together**: In vertical organization, a feature change touches one module. In horizontal, every change touches every module.
