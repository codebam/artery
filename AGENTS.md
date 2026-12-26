# Artery — Blood Coding Rules & Executor Guide

Artery is a zero-Rust Wayland compositor written in **Blood** (`0.0.21`) with thin C11 FFI shims (`vein_*`, `artery_*`) and a web shell (`data/shell/`).
Read this guide **before editing any `.blood` file**. Blood looks superficially like Rust, **but it is NOT Rust** — do not guess Rust syntax.

---

## 1. Rust-to-Blood Trap Table (READ FIRST)

Every row below is a compile error if written in Rust syntax. Always use the **Blood** column:

| Concept | WRONG (Rust) | RIGHT (Blood) |
|---|---|---|
| Path separator | `Option::Some(x)`, `Vec::new()` | `Option.Some(x)` or `.Some(x)`, `Vec.new()` |
| Imports | `use std::collections::HashMap;` | **No imports.** Use full dot paths (`std.text.join(...)`) or bare `@prelude` types (`Vec`, `Map`, `Set`, `Option`, `Result`). |
| Mutable local | `let mut x = 0;` | `let x = 0u64` (`let` is ALWAYS mutable; `let mut` is a syntax error) |
| Block comments | `/* comment */` | **Forbidden** (`syntax_error`). Use `//` or `///` only. |
| Semicolons | Required everywhere | Omit `;` at end of statements (newlines terminate). |
| Type casts | `x as u64`, `n as f64` | **No `as` operator.** Use `x.to_u64()`, `x.to_i64()`, `x.to_u32()`, `x.to_i32()`, `x.to_u8()`, `x.to_f64()`, `x.to_f32()`. |
| Attributes / derives | `#[derive(Clone, Copy)]`, `#[repr(C)]` | `@derive(Copy)`, `@repr(C)` — **NEVER** derive `Clone` (`.clone()` is built in). |
| Mut/move params | `fn f(&mut self, x: &mut T)` | `fn f(mut self, mut x: T)` and **repeat at call site**: `f(mut x)` (receiver `self` dot-call auto-muts: `s.f(mut x)`). |
| Move into sink | `v.push(item)`, `m.insert(k, v)` | `v.push(move item)`, `m.insert(move k, move v)` (unless `Copy`). |
| Length | `v.len`, `s.len` | `v.len()`, `s.len()` (method call, returns `u64`). |
| Pattern `if let` | `if let Some(v) = opt { ... }` | `if opt is .Some(v) { ... }` or `let .Some(v) = opt else { return }` |
| Match guard / arm | `Some(x) =>` | `.Some(x) =>` (leading dot on enum variants; never bare `Some(x)` or `Ok(x)`). |
| String / collections | `String`, `HashMap`, `HashSet`, `usize` | `str` / `std.bytes.Bytes`, `Map<K, V>`, `Set<T>`, `u64` / `i64`. |
| Iteration | `v.iter()`, `m.iter()`, `v.iter_mut()` | **No `.iter()`.** Use `for x in v`, `for x in mut v`, `for x in move v`, `m.for_each { (k, v) => ... }`, `m.keys_view()`. |
| Indexing mutation | `for x in xs { x.a = 1 }` | `for x in mut xs { x.a = 1 }` or `xs[i].a = 1` |
| Return + effects order | `fn f() fails { E } -> T` | `fn f() -> T needs { S } fails { E }` (**`-> T` ALWAYS precedes `needs`/`fails`**). |
| Assertions / panics | `assert_eq!(a, b)`, `panic!("msg")` | `assert a == b` (in `test` blocks), `fail ErrType { ... }` (typed failures). |
| Reserved keywords | `let region = ...`, `let recur = ...` | `region` and `recur` are keywords -> rename (`rect`, `box_`) or escape (`r#region`). |
| Untyped literals | `let x = 0` (when type ambiguous) | Suffix or annotate: `0u64`, `0u32`, `0i32`, `1.0f64`, or `let x: i32 = 0`. |
| String interpolation | `format!("{} {}", a, b)` | `"$a $b"` or `"a=${expr}"`. |

---

## 2. Core Language Patterns

### Modules & Visibility
- Every `.blood` file starts with `namespace <pkg>.<submod>;` (e.g. `namespace artery.state;`).
- `pub` exports items/fields; `priv` hides them.
- New files in a **new directory** must be matched by a `Batch` glob in that package's `package.blood` (`apps/artery/package.blood` or `pkg/vein/package.blood`).

### Structs, Enums & Defaults
```blood
namespace example;

@derive(Copy)
pub struct Rect {
    pub x: i32 = 0
    pub y: i32 = 0
    pub w: i32 = 0
    pub h: i32 = 0
}

@derive(Copy, Eq)
pub enum VrrMode {
    Off,
    Always,
    Fullscreen,
    GameOrVideo,
}

pub fn is_active(m: VrrMode) -> bool {
    match m {
        .Off => false,
        .Always | .Fullscreen | .GameOrVideo => true,
    }
}
```
- Enum construction: `.Variant`, `.Variant(v)`, `.Variant { a: 1, b: 2 }` when type is known; otherwise `EnumName.Variant(...)`.
- Struct update: `Rect { w: 100, ..old }` (moves non-`Copy` fields from `old`).
- Never `impl` structural traits (`std.Clone`, `std.Copy`, `Discard`). `==`/`!=` use `@derive(Eq)` (`std.Eq`); `< <= > >=` use `std.Ord`.

### Ownership, Views & Cloning (No Lifetime Annotations)
Blood has **no `'a` lifetime syntax** and **no hidden reference counting**:
- Function params default to **read borrows** (`x: T`).
- Mutable borrow: `mut x: T` in signature AND `f(mut x)` at call site.
- Ownership transfer: `move x: T` in signature AND `f(move x)` at call site.
- **Cannot move out of a borrowed param** (`moved_read_param`) or out of `v[i]` (`move_from_index`):
  - Read without cloning: `v[i]`, `v.get_view(i)` -> `Option<view T>`, `m.get_view(k)` -> `Option<view V>`.
  - Take/replace from a `Vec`: `std.Vec.take(mut v, i)` / `std.Vec.replace(mut v, i, move x)`.
  - Take/replace from a variable/field: `std.mem.take(mut x)` / `std.mem.replace(mut x, move v)`.
  - Duplicate when ownership is needed: `.clone()` (on owned) or `.to_owned()` (on `view str`/`view T`).
- **Live view rule (`live_view`)**: while a local holds a view of `v[i]` or `m.get_view(k)`, you cannot mutate `v` or `m`. Copy a `Copy` field (e.g. `let id = v[i].id`) or finish using the view before mutating.
- **No implicit `usize`**: all `.len()` and `Vec` indices are `u64` (`let i: u64 = 0`).

### Loops & Closures
```blood
for i in 0..xs.len() {
    let item = xs[i]
}
for x in mut xs {
    x.count = x.count + 1
}
while i < xs.len() {
    i = i + 1
}
// Stateful loop: every branch must end in continue(...) or break
let total = loop (i: u64 = 0, acc: u64 = 0) {
    if i >= n { break acc }
    continue(i + 1, acc + i)
}
```
- Closures are **second-class** (pass inline literals only; do not store in variables/structs):
  - `xs.filter { x => x.ok }`
  - `m.for_each { (k, v) => ... }`
  - `xs.sort_by { (a, b) => a.id.cmp(b.id) }`
- Parenthesize trailing-brace closures inside `if`/`while`/`for`/`match` headers.

### Errors, `Option`, `Result`, `needs`, `fails`, `defer`
- Signature order: `pub fn parse(s: str) -> Config needs { std.sys.Fs } fails { std.Malformed }`.
- Propagate failures with `?`; provide fallback with `??` (`opt ?? default_val` or `may_fail() ?? fallback`).
- Handle failures with `try { ... } catch { ErrType { .. } => fallback }`:
  - Cover all failure types or rethrow remaining with `_ => ?`.
  - `catch` guards must be pure (no mutation/moves/effects).
- `Option<T>`: `.Some(v)` / `.None`, `if x is .Some(v) { ... }`, `let .Some(v) = x else { return }`, `x ?? fallback`.
- `defer cleanup(move fd)` runs on every structured exit; `errdefer ...` runs only on failure.
- Checked arithmetic traps on overflow; integer `.to_u64()`/`.to_i32()`/`.to_u8()` **wrap silently** — clamp negative signed values first (`if n < 0 { 0u64 } else { n.to_u64() }` or `std.num.clamp(...)`).

---

## 3. Everyday Stdlib Cheat Sheet

Verify exact signatures anytime with `blood guide std`, `blood show <sym> --sig`, or `blood map --sig 'std.*'`.

- **`str` / `std.text`**:
  - `.len() -> u64`, `.is_empty() -> bool`, `.byte(u64) -> u8`
  - `.starts_with(str)`, `.ends_with(str)`, `.contains(str)`, `.trim() -> str`, `.split(str) -> Vec<str>`, `.lines() -> Vec<str>`, `.replace(str, str) -> str`
  - `.find(str) -> u64 fails { NotFound }`
  - `std.text.join(Vec<str>, str) -> str`, `std.text.show<T: Show>(T) -> str`
  - Slicing `s[a..b]` returns `view str` (traps if not UTF-8 char boundary); call `.clone()`/`.to_owned()` to store.
- **`std.bytes.Bytes`**:
  - `std.bytes.Bytes.new()`, `.len()`, `.view_of() -> [u8]`, `.clear()`
  - `mut`: `.push_byte(u8)`, `.push_str(str)`, `.push_bytes([u8])`, `.push_u64(u64)`, `.push_i64(i64)`, `.push_u32_le(u32)`
  - `.to_str() -> str fails { Malformed }` (returns owned `str` — no `.clone()` needed).
- **`Vec<T>`** (prelude):
  - `[]` or `Vec.new<T>()` / `Vec.with_capacity<T>(u64)`
  - `.len() -> u64`, `.is_empty() -> bool`, `.contains(T) -> bool`, `.view_of() -> [T]`
  - `mut`: `.push(move x)`, `.pop() -> T fails { NotFound }`, `.clear()`, `.truncate(u64)`
  - `.get(u64) -> T fails { NotFound }` (clones), `.get_view(u64) -> Option<view T>` (borrows), `v[i]` (borrows, traps OOB).
- **`Map<K, V>` & `Set<T>`** (prelude):
  - `Map.new<K, V>()`, `mut .insert(move k, move v)`, `mut .remove(k) -> Option<V>`, `.contains(k) -> bool`, `.len() -> u64`
  - `.get(k) -> V fails { NotFound }` (clones), `.lookup(k) -> Option<V>` (clones), `.get_view(k) -> Option<view V>` (borrows), `.keys_view() -> [K]`, `.for_each { (k, v) => ... }`
  - `Set.new<T>()`, `mut .insert(move x) -> bool`, `mut .remove(x) -> bool`, `.contains(x) -> bool`, `.items_view() -> [T]`.
- **`std.num`**: `parse_u64(str)`, `parse_i64(str)`, `parse_f64(str)`, `min(move a, move b)`, `max(move a, move b)`, `clamp(move x, move lo, move hi)`.

---

## 4. C FFI Rules (Critical in `vein` & `artery`)

Artery uses thin C11 shims in `pkg/vein/c/*.c` (`vein_*`) and `apps/artery/c/*.c` (`artery_*`).

1. **Symbol allowlist**: Every C function called via `extern service` must match `ffi.symbols` in `package.blood` (`"vein_*"` in `pkg/vein/package.blood`, `"artery_*"` in `apps/artery/package.blood`). Any new `.c` file must be listed in `linux.c_sources`.
2. **ABI struct parity**: Every `@repr(C)` struct in Blood (`pkg/vein/backend/ffi.blood`, etc.) must match the C header (`pkg/vein/c/*.h`) **field-for-field, type-for-type, and byte-for-byte** (keep explicit `_pad` fields aligned; never silently change struct size without updating both sides).
3. **Parameter passing**:
   - `[T]` / `mut [T]` passes as `(const T *ptr, size_t len)` / `(T *ptr, size_t len)`!
   - `@ptr [T]` or `Option<[T]>` passes as flat `T *` (`None` -> `NULL`).
   - `@repr(C)` struct: `s: S` passes `const S *`, `mut s: S` passes `S *`, `move s: S` passes `S` by value.
   - `std.ffi.CStr` is `const char *` (NUL-terminated; `c"literal"` is static). Passing `NULL` traps unless typed `Option<std.ffi.CStr>`.
4. **Effect propagation**: Calling an `extern service` requires `needs { ServiceName }` up the call chain until provided at `main` / test root (`provide { ... }`).

---

## 5. Artery Codebase Map & Invariants

- `workspace.blood`: workspace root (`toolchain: "0.0.21"`).
- `pkg/vein/`: Wayland server core (`wl/`, `compositor/`, `desktop/`, `dmabuf/`, `handlers/`, `seat/`, `xwayland/`), DRM/GBM/Vulkan/GLES/nested backends (`backend/`, `render/`), C shims (`c/vein_*.c`).
- `pkg/artery_ipc/`, `pkg/artery_dbus/`, `pkg/artery_web/`, `pkg/artery_shell_bridge/`: IPC schema, shared D-Bus shim/typed wrapper, web/CDP bridge, shell helpers.
- `apps/artery/`:
  - `main.blood`: CLI entry & main event loop.
  - `runtime.blood` & `runtime_drm_ext.blood`: live DRM/Vulkan/GLES/Wayland/XWayland runtime loop, input routing, hardware apply (`apply_pending_hardware`).
  - `config/config.blood`: JSON config parser (`parse_config_json`).
  - `state/`: pure compositor state (`mod.blood`, `outputs.blood`, `views.blood`, `lock_power.blood`, etc.).
  - `input/`: input state and bindings (`mod.blood`, `idle.blood`, `cursor.blood`, etc.).
  - `apply/`: IPC/config mutation handlers (`config.blood`, `output.blood`, `view.blood`, etc.).
  - `msg/table.blood`: **Every `artery msg -t <type>` command must be registered here** (even `--raw` validates against this table).
  - `c/artery_sys.c`, `artery_pipewire.c`: PAM, PipeWire ScreenCast, D-Bus portals, SHM blitters; the D-Bus shim lives at `pkg/artery_dbus/c/artery_dbus.c`.
  - `tests/*.blood`: Blood unit tests.
- `apps/artery_mcp/`: standalone MCP stdio JSON-RPC 2.0 server exposing live compositor control.
- `data/shell/`: HTML/JS/CSS Chromium desktop shell + `tests/shell.test.js`.

### Repo-Specific Hardware Invariants
- `vein_drm_set_gamma_lut` expects **interleaved** `[R0, G0, B0, R1, G1, B1, ...]` (`u16` per channel), **not** planar; passing `lut_size = 0` clears `GAMMA_LUT` to hardware bypass.
- DRM `VRR_ENABLED`, `HDR_OUTPUT_METADATA`, and `GAMMA_LUT` must be guarded by `dpms_on` and re-applied after DPMS wake and VT switch (`EnableSeat`).
- `SessionLockState`: external `ext_session_lock_v1` (`is_external_locked()`) is distinct from built-in shell lockscreen (`is_builtin_locked()`); never conflate them with raw `session_lock.locked`.

---

## 6. Required Commands & Verification Workflow

Always run Blood commands inside `nix develop` (the Blood toolchain is provided by the flake devshell):

```bash
# 1. Inspect unfamiliar symbols or stdlib APIs BEFORE writing code
nix develop --command blood show artery.state.ArteryState --sig
nix develop --command blood map --sig 'apps/artery/state/*.blood'
nix develop --command blood guide traps      # also: std, language, ownership, effects, ffi

# 2. Fast type & ownership check (always pass --all-errors)
nix develop --command blood check --all-errors

# 3. Fast targeted test iteration
nix develop --command blood test -k "vrr"

# 4. Full verification before finishing any change
nix develop --command bash -c 'blood check --all-errors && blood test'

# 5. If data/shell/ changed, run JS shell tests
npm test

# 6. Full Nix package build check
nix build --no-link --print-out-paths
```

### Debugging Compiler Errors Fast
- If `blood check --all-errors` reports an unfamiliar diagnostic code, run `nix develop --command blood guide traps` or `blood guide effects` / `blood guide ownership` instead of guessing.
- Write unit tests in `apps/artery/tests/*.blood` using `test "descriptive name" { ... assert ... }` (tests automatically infer `fails` and do not need a `fails { ... }` clause).
- Never silence errors with empty `catch { _ => () }` (`SilentCatch`/`EmptyCatchSwallow` lints).
